import type { Middleware, PlannedAction } from './types.js'
import { PauseSignal, BlockSignal } from './types.js'
import {
  defaultMessage,
  fingerprint,
  propertyOrMethod,
} from './confirmation.js'
import type { ConfirmationResumeContext } from './confirmation.js'
import {
  compareAssurance,
  normalizeRoute,
  routeKey,
  toSubjectAction,
} from '../interactions/approval.js'
import type {
  ApprovalRequirement,
  ApprovalRoute,
  AssuranceLevel,
} from '@opennest/lang-core'

const MAX_DECISIONS = 256

let nextId = 0

function generateId(): string {
  return `approval_${++nextId}`
}

/** What an action needs: a level, and optionally where to ask and which rule decided. */
export interface ApprovalNeed {
  level: AssuranceLevel
  route?: ApprovalRoute
  /** Name of the rule that decided the level, reported as `approval.rule`. */
  rule?: string
}

export interface ApprovalMiddlewareConfig {
  /**
   * What an action needs, or `false` when it needs no approval. A plain level
   * means `{ level }`.
   */
  requireApproval: (
    action: PlannedAction,
  ) => AssuranceLevel | ApprovalNeed | false
  message?: (actions: readonly PlannedAction[]) => string
  /** Middleware name; default `'approval'`. */
  name?: string
}

/**
 * Asks for one approval covering the sensitive actions of a statement that
 * share a route (an empty route and no route are the same; lists compare as
 * sets): a batch with several routes is approved once per route, the level of
 * each approval being the strongest of its actions. The answer is reused only
 * within the same program run, under the same top-level statement, for the
 * same route, actions, values and levels: identical statements in the body of
 * one `@if` share it.
 *
 * An action rewritten by an earlier middleware replaces its planned entry
 * (same device, operation and property or method) in what is approved; the
 * other actions of the batch keep their planned values.
 */
export function createApprovalMiddleware(
  config: ApprovalMiddlewareConfig,
): Middleware {
  const decisions: Map<string, boolean> = new DecisionMap()
  const formatMessage = config.message ?? batchMessage
  const needOf = (action: PlannedAction): ApprovalNeed | false => {
    const need = config.requireApproval(action)
    return typeof need === 'string' ? { level: need } : need
  }

  const mw: Middleware = async (ctx, next) => {
    const need = needOf(ctx.action)
    if (need === false) {
      return next()
    }
    const route = routeKey(need.route)

    const group: SensitiveAction[] = []
    for (const planned of withCurrent(ctx.batch ?? [], ctx.action)) {
      const plannedNeed = planned === ctx.action ? need : needOf(planned)
      if (plannedNeed === false || routeKey(plannedNeed.route) !== route) {
        continue
      }
      group.push(toSensitive(planned, plannedNeed))
    }

    const { programId, cursor } = ctx.session
    const fingerprints = group.map(s => s.fingerprint).join('|')
    const key = `${programId}::${cursor}::${route}::${fingerprints}`
    const prior = decisions.get(key)

    if (prior !== undefined) {
      if (prior) {
        return next()
      }
      throw new BlockSignal('Action denied by user')
    }

    const actions = group.map(s => s.action)
    throw new PauseSignal(
      {
        id: generateId(),
        type: 'confirmation',
        message: formatMessage(actions),
        approval: toRequirement(group, need.route),
      },
      { fingerprint: key, decisions } satisfies ConfirmationResumeContext,
    )
  }

  Object.defineProperty(mw, 'name', { value: config.name ?? 'approval' })
  return mw
}

/**
 * The batch with the current action in place of its planned entry, or
 * appended when an upstream middleware produced it.
 */
function withCurrent(
  batch: readonly PlannedAction[],
  current: PlannedAction,
): PlannedAction[] {
  const actions = [...batch]
  if (actions.includes(current)) return actions
  // Replace an entry with the same fingerprint, else one with the same target,
  // so the current action is always judged by its own need.
  const own = fingerprintWithValue(current)
  let index = actions.findIndex(a => fingerprintWithValue(a) === own)
  if (index === -1) index = actions.findIndex(a => sameTarget(a, current))
  if (index === -1) {
    actions.push(current)
  } else {
    actions[index] = current
  }
  return actions
}

function sameTarget(a: PlannedAction, b: PlannedAction): boolean {
  return (
    a.device.id === b.device.id &&
    a.kind === b.kind &&
    propertyOrMethod(a) === propertyOrMethod(b)
  )
}

/** The strongest level of the group; its rule is the first one at that level. */
function toRequirement(
  group: readonly SensitiveAction[],
  route: ApprovalRoute | undefined,
): ApprovalRequirement {
  const strongest = group.reduce((best, s) =>
    compareAssurance(s.need.level, best.need.level) > 0 ? s : best,
  )
  const normalized = normalizeRoute(route)
  return {
    level: strongest.need.level,
    subject: {
      kind: 'actions',
      actions: group.map(s => toSubjectAction(s.action)),
    },
    ...(normalized ? { route: normalized } : {}),
    ...(strongest.need.rule !== undefined ? { rule: strongest.need.rule } : {}),
  }
}

interface SensitiveAction {
  action: PlannedAction
  need: ApprovalNeed
  fingerprint: string
}

/** The fingerprint covers all that is approved: the value and the level too. */
function toSensitive(
  action: PlannedAction,
  need: ApprovalNeed,
): SensitiveAction {
  return {
    action,
    need,
    fingerprint: `${fingerprintWithValue(action)}::${need.level}`,
  }
}

function fingerprintWithValue(action: PlannedAction): string {
  // The arguments of an invoked action are already in `fingerprint`.
  const value =
    action.kind === 'set_property' || action.kind === 'increment_property'
      ? `::${JSON.stringify(action.value)}`
      : ''
  return `${fingerprint(action)}${value}`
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
