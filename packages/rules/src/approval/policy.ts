import type {
  AnswerPath,
  ApprovalRoute,
  AssuranceLevel,
} from '@opennest/lang-core'
import { ASSURANCE_LEVELS } from '@opennest/lang-core'
import type { ApprovalNeed, PlannedAction } from '@opennest/vm'
import { RulesConfigError } from '../errors.js'
import type { Clock } from '../clock.js'
import type { Condition } from '../condition/ast.js'
import { evaluateCondition } from '../condition/evaluate.js'
import { factsFor } from '../condition/facts.js'

/** A configured approval channel, as the application knows it at startup. */
export interface ApprovalChannelInfo {
  /** Key under `approval.channels` (or `elicitation`). */
  name: string
  level: AssuranceLevel
  answerPath: AnswerPath
  /** Approvers this channel can reach. */
  approvers: string[]
}

/** The level of an `approve` entry: an assurance level, or `none` (exempt). */
export type ApproveLevel = AssuranceLevel | 'none'

export const APPROVE_LEVELS: readonly ApproveLevel[] = [
  ...ASSURANCE_LEVELS,
  'none',
]

/** One `use: approve` entry, checked. */
export interface ApproveRule {
  /** `rule:<id>`, or `rule:<index>:approve`. */
  name: string
  when?: Condition
  level: ApproveLevel
  route?: ApprovalRoute
}

/**
 * The need of an action: the first approve rule (YAML order) whose `when`
 * matches decides, its level as written (`none` → no approval). No matching
 * rule → no approval. Reads never need approval.
 */
export function approvalNeedFor(
  rules: readonly ApproveRule[],
  clock: Clock,
): (action: PlannedAction) => ApprovalNeed | false {
  return action => {
    if (action.kind === 'read_property') return false
    let facts
    for (const rule of rules) {
      if (rule.when !== undefined) {
        facts ??= factsFor(action, clock)
        if (!evaluateCondition(rule.when, facts)) continue
      }
      if (rule.level === 'none') return false
      return {
        level: rule.level,
        ...(rule.route === undefined ? {} : { route: rule.route }),
        rule: rule.name,
      }
    }
    return false
  }
}

function weaker(a: AssuranceLevel, b: AssuranceLevel): boolean {
  return ASSURANCE_LEVELS.indexOf(a) < ASSURANCE_LEVELS.indexOf(b)
}

function names(channels: readonly ApprovalChannelInfo[]): string {
  return channels.length === 0 ? 'none' : channels.map(c => c.name).join(', ')
}

/** What a routing check needs to know about one rule. */
export interface RouteCheck {
  /** The rule path, e.g. `middlewares[2]`. */
  path: string
  level: ApproveLevel
  /** Path of the `secret` key when the rule asks for a secret answer. */
  secretPath?: string
  route?: ApprovalRoute
}

/**
 * Startup routing checks against the configured channels: `via` names known
 * channels, at least one of them strong enough; every `to` approver is
 * reachable by an eligible channel; a secret needs a `direct` eligible
 * channel. `via` and `to` are not allowed with level `none`.
 */
export function checkRoute(
  check: RouteCheck,
  channels: readonly ApprovalChannelInfo[],
): void {
  const { path, level, route } = check
  const via = route?.channels
  const to = route?.approvers
  if (level === 'none') {
    if (via !== undefined) {
      throw new RulesConfigError(`${path}.via`, 'not allowed with level none')
    }
    if (to !== undefined) {
      throw new RulesConfigError(`${path}.to`, 'not allowed with level none')
    }
    return
  }

  let candidates: readonly ApprovalChannelInfo[] = channels
  if (via !== undefined) {
    candidates = via.map(name => {
      const channel = channels.find(c => c.name === name)
      if (channel === undefined) {
        throw new RulesConfigError(
          `${path}.via`,
          `unknown approval channel "${name}"; configured: ${names(channels)}`,
        )
      }
      return channel
    })
    const first = candidates[0]
    if (first !== undefined && candidates.every(c => weaker(c.level, level))) {
      throw new RulesConfigError(
        `${path}.via`,
        `channel "${first.name}" gives ${first.level}, the rule requires ${level}`,
      )
    }
  }
  const eligible = candidates.filter(c => !weaker(c.level, level))

  for (const approver of to ?? []) {
    if (!eligible.some(c => c.approvers.includes(approver))) {
      throw new RulesConfigError(
        `${path}.to`,
        `approver "${approver}" is not reachable by any channel able to carry this approval (eligible: ${names(eligible)})`,
      )
    }
  }

  if (
    check.secretPath !== undefined &&
    !eligible.some(c => c.answerPath === 'direct')
  ) {
    throw new RulesConfigError(
      check.secretPath,
      'needs a direct approval channel (one the agent never sees), none is configured',
    )
  }
}

/** The message of every question routing error. */
const QUESTIONS_ONLY = 'questions can only be answered through elicitation'

/**
 * A question needs a value, which only elicitation carries: plugin channels
 * only approve actions. So `to` (elicitation has no approvers) and any `via`
 * other than `elicitation` are refused, and so is a level elicitation cannot
 * give, except for a secret question (checked by `checkRoute`).
 */
export function checkQuestionRoute(
  path: string,
  level: AssuranceLevel,
  secret: boolean,
  route: ApprovalRoute | undefined,
): void {
  if (route?.approvers !== undefined) {
    throw new RulesConfigError(
      `${path}.to`,
      `${QUESTIONS_ONLY}, which has no approvers`,
    )
  }
  const via = route?.channels
  if (via !== undefined && (via.length !== 1 || via[0] !== 'elicitation')) {
    throw new RulesConfigError(`${path}.via`, QUESTIONS_ONLY)
  }
  if (!secret && level !== 'client_elicitation') {
    throw new RulesConfigError(
      `${path}.approval.level`,
      `${QUESTIONS_ONLY} (client_elicitation)`,
    )
  }
}
