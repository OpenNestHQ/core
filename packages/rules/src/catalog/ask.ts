import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import type {
  Middleware,
  MiddlewareContext,
  PipelineOutcome,
} from '@opennest/vm'
import { createAsk } from '@opennest/vm'
import type { ApprovalRoute, AssuranceLevel } from '@opennest/lang-core'
import type { Outcome, RuleBase } from './outcome.js'
import { applies, applyOutcome, named } from './outcome.js'
import type { Template } from '../template.js'
import { renderTemplate } from '../template.js'

export type AskRuleScope = 'device' | 'statement'

export interface AskChoiceQuestion {
  type: 'choice'
  message: Template
  scope?: AskRuleScope
  options: { value: string; label: Template; then: Outcome }[]
}

export interface AskNumberQuestion {
  type: 'number_input'
  message: Template
  min?: number
  max?: number
  scope?: AskRuleScope
}

export interface AskTextQuestion {
  type: 'text_input'
  message: Template
  placeholder?: string
  scope?: AskRuleScope
}

/** Marks the question as one only a human may answer; the rule name is added as `rule`. */
export interface AskRuleApproval {
  level: AssuranceLevel
  secret?: boolean
  route?: ApprovalRoute
}

export type AskRuleConfig = (
  | { question: AskChoiceQuestion }
  | { question: AskNumberQuestion; then: Outcome }
  | { question: AskTextQuestion; then: Outcome }
  | {
      question: AskTextQuestion
      /** `equals` is already resolved (a literal or a secret): never shown anywhere. */
      expect: { equals: string }
      onMismatch: Outcome
    }
) & { approval?: AskRuleApproval }

/**
 * `use: ask` — asks a question once per program run and statement (and
 * device, unless `scope: statement`), then applies the outcome of the
 * answer. The `ask()` key is the rule name, stable across replays.
 */
export function askRule(base: RuleBase, config: AskRuleConfig): Middleware {
  const ask = createAsk()
  const key = `rules:${base.name}`

  return named(base, async (ctx, next) => {
    if (!applies(base, ctx)) return next()
    const { question } = config
    const scope = question.scope === undefined ? {} : { scope: question.scope }
    const approval =
      config.approval === undefined
        ? {}
        : { approval: { ...config.approval, rule: base.name } }
    const message = renderTemplate(question.message, ctx.action)

    switch (question.type) {
      case 'choice': {
        const answer = ask(ctx, {
          key,
          type: 'choice',
          message,
          options: question.options.map(option => ({
            value: option.value,
            label: renderTemplate(option.label, ctx.action),
          })),
          ...scope,
          ...approval,
        })
        const option = question.options.find(o => o.value === answer)
        return applyOutcome(base, ctx, next, option?.then ?? 'continue', answer)
      }
      case 'number_input': {
        const answer = ask(ctx, {
          key,
          type: 'number_input',
          message,
          ...(question.min === undefined ? {} : { min: question.min }),
          ...(question.max === undefined ? {} : { max: question.max }),
          ...scope,
          ...approval,
        })
        return applyOutcome(base, ctx, next, thenOf(config), answer)
      }
      case 'text_input': {
        const answer = ask(ctx, {
          key,
          type: 'text_input',
          message,
          ...(question.placeholder === undefined
            ? {}
            : { placeholder: question.placeholder }),
          ...scope,
          ...approval,
        })
        if ('expect' in config) {
          return checkExpected(base, ctx, next, config, answer)
        }
        return applyOutcome(base, ctx, next, thenOf(config), answer)
      }
    }
  })
}

function thenOf(config: AskRuleConfig): Outcome {
  return 'then' in config ? config.then : 'continue'
}

/** Constant-time comparison; a mismatch applies `onMismatch`, never quoting the expected text. */
function checkExpected(
  base: RuleBase,
  ctx: MiddlewareContext,
  next: () => Promise<PipelineOutcome>,
  config: { expect: { equals: string }; onMismatch: Outcome },
  answer: string,
): Promise<PipelineOutcome> {
  const given = Buffer.from(answer, 'utf8')
  const expected = Buffer.from(config.expect.equals, 'utf8')
  const matches =
    given.length === expected.length && timingSafeEqual(given, expected)
  if (matches) return next()
  return applyOutcome(base, ctx, next, config.onMismatch, answer)
}
