export type PushDecision = 'approved' | 'denied'

export type PushCheck = PushDecision | 'invalid' | 'expired' | 'pending'

/** The ids of the two buttons of a request. */
export interface PushActions {
  approve: string
  deny: string
}

const APPROVE_PREFIX = 'OPENNEST_APPROVE_'
const DENY_PREFIX = 'OPENNEST_DENY_'

interface Entry {
  expiresAt: number
  decision?: PushDecision
  /** One per `check` in progress; calling it ends the wait. */
  waiters: Set<() => void>
}

/**
 * Requests waiting for a button tap. A tap is kept until it is read, and only
 * counts for a request that is neither released nor expired.
 */
export class PushBook {
  private readonly entries = new Map<string, Entry>()
  private readonly now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now
  }

  open(requestId: string, expiresAt: number): PushActions {
    this.entries.set(requestId, { expiresAt, waiters: new Set() })
    return {
      approve: `${APPROVE_PREFIX}${requestId}`,
      deny: `${DENY_PREFIX}${requestId}`,
    }
  }

  /** Records a tapped button. The first tap wins; unknown ids are ignored. */
  tap(action: string): void {
    for (const [prefix, decision] of [
      [APPROVE_PREFIX, 'approved'],
      [DENY_PREFIX, 'denied'],
    ] as const) {
      if (!action.startsWith(prefix)) continue
      const entry = this.entries.get(action.slice(prefix.length))
      if (!entry || entry.decision !== undefined) return
      if (this.now() >= entry.expiresAt) return
      entry.decision = decision
      wake(entry)
      return
    }
  }

  /**
   * The decision on a request, waiting up to `waitMs` for one. A decision is
   * consumed: it cannot be read a second time.
   */
  async check(requestId: string, waitMs = 0): Promise<PushCheck> {
    const entry = this.entries.get(requestId)
    if (entry && entry.decision === undefined) {
      const delay = Math.min(waitMs, entry.expiresAt - this.now())
      if (delay > 0) await waitFor(entry, delay)
    }
    return this.read(requestId)
  }

  release(requestId: string): void {
    const entry = this.entries.get(requestId)
    if (!entry) return
    this.entries.delete(requestId)
    wake(entry)
  }

  private read(requestId: string): PushCheck {
    const entry = this.entries.get(requestId)
    if (!entry) return 'invalid'
    if (this.now() >= entry.expiresAt) return 'expired'
    if (entry.decision === undefined) return 'pending'
    this.entries.delete(requestId)
    return entry.decision
  }
}

/** Resolves when the entry is woken, or after `delayMs`. */
function waitFor(entry: Entry, delayMs: number): Promise<void> {
  return new Promise(resolve => {
    const done = (): void => {
      clearTimeout(timer)
      entry.waiters.delete(done)
      resolve()
    }
    const timer = setTimeout(done, delayMs)
    entry.waiters.add(done)
  })
}

function wake(entry: Entry): void {
  for (const waiter of [...entry.waiters]) waiter()
}
