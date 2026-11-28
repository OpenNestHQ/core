import type { Middleware, PlannedAction } from './types.js'
import { PauseSignal, BlockSignal } from './types.js'
import { defaultMessage, fingerprint } from './confirmation.js'
import type { ConfirmationResumeContext } from './confirmation.js'
import { strongestLevel, toSubjectAction } from '../interactions/approval.js'
import type { AssuranceLevel } from '../interactions/approval.js'

const MAX_DECISIONS = 256

let nextId = 0

function generateId(): string {
  return `approval_${++nextId}`
}

export interface ApprovalMiddlewareConfig {
  /** The assurance level an action needs, or `false` when it needs no approval. */
  requireApproval: (action: PlannedAction) => AssuranceLevel | false
  message?: (actions: readonly PlannedAction[]) => string
}

/**
 * Asks for one approval covering all the sensitive actions of a statement. The
 * answer is reused only within the same program run, under the same top-level
 * statement, for the same actions with the same values and levels: identical
 * statements in the body of one `@if` share it.
 */
export function createApprovalMiddleware(
  config: ApprovalMiddlewareConfig,
): Middleware {
  const decisions: Map<string, boolean> = new DecisionMap()
  const formatMessage = config.message ?? batchMessage

  const mw: Middleware = async (ctx, next) => {
    const level = config.requireApproval(ctx.action)
    if (level === false) {
      return next()
    }

    const sensitive: SensitiveAction[] = []
    for (const planned of ctx.batch ?? [ctx.action]) {
      const plannedLevel = config.requireApproval(planned)
      if (plannedLevel === false) continue
      sensitive.push(toSensitive(planned, plannedLevel))
    }
    // An upstream middleware may have replaced or produced the current action.
    const own = toSensitive(ctx.action, level)
    if (!sensitive.some(s => s.fingerprint === own.fingerprint)) {
      sensitive.push(own)
    }

    const { programId, cursor } = ctx.session
    const fingerprints = sensitive.map(s => s.fingerprint).join('|')
    const key = `${programId}::${cursor}::${fingerprints}`
    const prior = decisions.get(key)

    if (prior !== undefined) {
      if (prior) {
        return next()
      }
      throw new BlockSignal('Action denied by user')
    }

    const actions = sensitive.map(s => s.action)
    throw new PauseSignal(
      {
        id: generateId(),
        type: 'confirmation',
        message: formatMessage(actions),
        approval: {
          level: strongestLevel(sensitive.map(s => s.level)),
          subject: { kind: 'actions', actions: actions.map(toSubjectAction) },
        },
      },
      { fingerprint: key, decisions } satisfies ConfirmationResumeContext,
    )
  }

  Object.defineProperty(mw, 'name', { value: 'approval' })
  return mw
}

interface SensitiveAction {
  action: PlannedAction
  level: AssuranceLevel
  fingerprint: string
}

/** The fingerprint covers all that is approved: the value and the level too. */
function toSensitive(
  action: PlannedAction,
  level: AssuranceLevel,
): SensitiveAction {
  // The arguments of an invoked action are already in `fingerprint`.
  const value =
    action.kind === 'set_property' || action.kind === 'increment_property'
      ? `::${JSON.stringify(action.value)}`
      : ''
  return {
    action,
    level,
    fingerprint: `${fingerprint(action)}${value}::${level}`,
  }
}

/** Keeps the latest {@link MAX_DECISIONS} keys, dropping the oldest first. */
class DecisionMap extends Map<string, boolean> {
  override set(key: string, value: boolean): this {
    super.set(key, value)
    if (this.size > MAX_DECISIONS) {
      this.delete(this.keys().next().value!)
    }
    return this
  }
}

function batchMessage(actions: readonly PlannedAction[]): string {
  const questions = actions.map(a => defaultMessage(a).replace(/\?$/, ''))
  return `${questions.join('; ')}?`
}
