import type {
  Middleware,
  MiddlewareContext,
  PipelineOutcome,
} from '@opennest/vm'
import { block, skip } from '@opennest/vm'
import type { Condition } from '../condition/ast.js'
import { evaluateCondition } from '../condition/evaluate.js'
import { factsFor } from '../condition/facts.js'
import type { Clock } from '../clock.js'
import type { Adjustment, AdjustmentLog } from '../adjustments.js'
import type { Literal } from '../values.js'
import { literalToValue, signedDelta, valueToLiteral } from '../values.js'

export type { Literal }

/** What every rule middleware shares. */
export interface RuleBase {
  /** `rule:<id>`, or `rule:<index>:<use>`. */
  name: string
  /** Absent: the rule applies to every action. */
  when?: Condition
  clock: Clock
  adjustments: AdjustmentLog
}

/** What a rule does with the action once it has its answer. */
export type Outcome =
  'continue' | 'skip' | { block: string } | { set: Literal | '$answer' }

type Next = () => Promise<PipelineOutcome>

/** Whether the rule applies to `ctx.action` (its `when`, evaluated now). */
export function applies(base: RuleBase, ctx: MiddlewareContext): boolean {
  return (
    base.when === undefined ||
    evaluateCondition(base.when, factsFor(ctx.action, base.clock))
  )
}

/** Gives `mw` the rule name, used by the pipeline in traces and blocked outcomes. */
export function named(base: RuleBase, mw: Middleware): Middleware {
  Object.defineProperty(mw, 'name', { value: base.name })
  return mw
}

/**
 * Applies `outcome`. `answer` replaces `$answer` in `{ set: $answer }`
 * (a rule without a question never uses it).
 */
export function applyOutcome(
  base: RuleBase,
  ctx: MiddlewareContext,
  next: Next,
  outcome: Outcome,
  answer?: Literal,
): Promise<PipelineOutcome> {
  if (outcome === 'continue') return next()
  if (outcome === 'skip') {
    return Promise.resolve(skip(`Skipped by rule "${base.name}"`))
  }
  if ('block' in outcome) return Promise.resolve(block(outcome.block))
  const value = outcome.set === '$answer' ? answer : outcome.set
  if (value === undefined) return next()
  return rewriteValue(base, ctx, next, value)
}

/**
 * Rewrites a `set` value to `literal`, or turns an `increment` into a set of
 * `literal`, then calls `next()`. Other actions go on unchanged.
 */
export function rewriteValue(
  base: RuleBase,
  ctx: MiddlewareContext,
  next: Next,
  literal: Literal,
): Promise<PipelineOutcome> {
  const action = ctx.action
  if (action.kind === 'set_property') {
    const requested = valueToLiteral(action.value)
    if (requested === literal) return next()
    ctx.action = { ...action, value: literalToValue(literal) }
    return nextAndRecord(base, ctx, next, {
      deviceId: action.device.id,
      property: action.property,
      requested,
      applied: literal,
      rule: base.name,
    })
  }
  if (action.kind === 'increment_property') {
    ctx.action = {
      kind: 'set_property',
      device: action.device,
      property: action.property,
      value: literalToValue(literal),
    }
    return nextAndRecord(base, ctx, next, {
      deviceId: action.device.id,
      property: action.property,
      requested: signedDelta(action.value),
      applied: literal,
      rule: base.name,
    })
  }
  return next()
}

/**
 * Calls `next()` and records `adjustment` only when the action is really
 * executed (a later rule that blocks, skips or pauses cancels it).
 */
export async function nextAndRecord(
  base: RuleBase,
  ctx: MiddlewareContext,
  next: Next,
  adjustment: Adjustment,
): Promise<PipelineOutcome> {
  const { programId, cursor } = ctx.session
  const outcome = await next()
  if (outcome.kind === 'execute') {
    base.adjustments.record(programId, cursor, adjustment)
  }
  return outcome
}
