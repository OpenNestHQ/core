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
 * answer holds for that statement of that program run only.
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

    const actions: PlannedAction[] = []
    const levels: AssuranceLevel[] = [level]
    for (const planned of ctx.batch ?? [ctx.action]) {
      const plannedLevel = config.requireApproval(planned)
      if (plannedLevel === false) continue
      actions.push(planned)
      levels.push(plannedLevel)
    }
    // An upstream middleware may have replaced or produced the current action.
    const own = fingerprint(ctx.action)
    if (!actions.some(action => fingerprint(action) === own)) {
      actions.push(ctx.action)
    }

    const { programId, cursor } = ctx.session
    const key = `${programId}::${cursor}::${actions.map(fingerprint).join('|')}`
    const prior = decisions.get(key)

    if (prior !== undefined) {
      if (prior) {
        return next()
      }
      throw new BlockSignal('Action denied by user')
    }

    throw new PauseSignal(
      {
        id: generateId(),
        type: 'confirmation',
        message: formatMessage(actions),
        approval: {
          level: strongestLevel(levels),
          subject: { kind: 'actions', actions: actions.map(toSubjectAction) },
        },
      },
      { fingerprint: key, decisions } satisfies ConfirmationResumeContext,
    )
  }

  Object.defineProperty(mw, 'name', { value: 'approval' })
  return mw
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
