/** A value a rule rewrote: reported to the agent so it can tell the user. */
export interface Adjustment {
  deviceId: string
  property: string
  /** The value of the original action; for an increment, the signed delta (`"+5"`). */
  requested: number | string
  /** The value written instead. */
  applied: number | string
  /** The rule name (`rule:<id>` or `rule:<index>:<use>`). */
  rule: string
}

const MAX_PROGRAMS = 32

interface ProgramEntry {
  /** Every dedupe key recorded in this program run, kept after `take`. */
  seen: Set<string>
  pending: Adjustment[]
}

/**
 * Rewrites made by the rule middlewares, keyed by `programId`. The pipeline is
 * replayed on every resume, so a rewrite is recorded once per program run,
 * statement (`cursor`), device, property and rule, even after `take`. Keeps the
 * {@link MAX_PROGRAMS} most recently recorded programs.
 */
export class AdjustmentLog {
  private readonly programs = new Map<string, ProgramEntry>()

  record(programId: string, cursor: number, adjustment: Adjustment): void {
    const entry = this.touch(programId)
    const key = JSON.stringify([
      cursor,
      adjustment.deviceId,
      adjustment.property,
      adjustment.rule,
    ])
    if (entry.seen.has(key)) return
    entry.seen.add(key)
    entry.pending.push({ ...adjustment })
  }

  /** Returns the adjustments of `programId` not taken yet, and forgets them. */
  take(programId: string): Adjustment[] {
    const entry = this.programs.get(programId)
    if (!entry) return []
    const taken = entry.pending
    entry.pending = []
    return taken
  }

  private touch(programId: string): ProgramEntry {
    let entry = this.programs.get(programId)
    if (entry) {
      // Map keeps insertion order: re-inserting moves it to the most recent end.
      this.programs.delete(programId)
    } else {
      entry = { seen: new Set(), pending: [] }
    }
    this.programs.set(programId, entry)
    while (this.programs.size > MAX_PROGRAMS) {
      const oldest = this.programs.keys().next()
      if (oldest.done) break
      this.programs.delete(oldest.value)
    }
    return entry
  }
}
