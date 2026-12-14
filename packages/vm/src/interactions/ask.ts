import type { MiddlewareContext } from '../middleware/types.js'
import { PauseSignal } from '../middleware/types.js'
import type {
  ChoiceInteraction,
  NumberInputInteraction,
  TextInputInteraction,
} from './types.js'
import { isAssuranceLevel, normalizeRoute, routeKey } from './approval.js'
import type { ApprovalRequirement, ApprovalSubject } from '@opennest/lang-core'

export type AskScope = 'device' | 'statement'

/** Marks a question that only a human may answer, optionally routed and named after a rule. */
type AskApproval = Pick<
  ApprovalRequirement,
  'level' | 'secret' | 'route' | 'rule'
>

export type AskQuestion =
  | {
      key: string
      type: 'text_input'
      message: string
      placeholder?: string
      scope?: AskScope
      approval?: AskApproval
    }
  | {
      key: string
      type: 'number_input'
      message: string
      min?: number
      max?: number
      scope?: AskScope
      approval?: AskApproval
    }
  | {
      key: string
      type: 'choice'
      message: string
      options: { value: string; label: string }[]
      scope?: AskScope
      approval?: AskApproval
    }

/** `number_input` → `number`; `text_input` and `choice` (the option value) → `string`. */
export type AskAnswer<Q extends AskQuestion> = Q extends {
  type: 'number_input'
}
  ? number
  : string

export type AskFn = <Q extends AskQuestion>(
  ctx: MiddlewareContext,
  question: Q,
) => AskAnswer<Q>

const MAX_PARTITIONS = 64

/**
 * In-memory answers, partitioned by `programId` so a later run never sees
 * them and one `ask` can be shared by several sessions. Keeps the
 * {@link MAX_PARTITIONS} most recently used partitions; `get` and `set` touch
 * the partition, so a paused run (replayed on each resume) stays recent.
 *
 * The bound is approximate: a paused run is not touched while it waits for a
 * user, so with one ask shared by more than {@link MAX_PARTITIONS} concurrently
 * active runs, its earlier answers can be evicted. That causes a re-ask, never
 * a wrong value.
 */
export class AskStore {
  private readonly partitions = new Map<string, Map<string, string | number>>()

  get(programId: string, answerKey: string): string | number | undefined {
    const partition = this.touch(programId)
    return partition?.get(answerKey)
  }

  set(programId: string, answerKey: string, value: string | number): void {
    let partition = this.touch(programId)
    if (!partition) {
      partition = new Map()
      this.partitions.set(programId, partition)
      this.evict()
    }
    partition.set(answerKey, value)
  }

  private touch(programId: string): Map<string, string | number> | undefined {
    const partition = this.partitions.get(programId)
    if (partition) {
      // Map keeps insertion order: re-inserting moves it to the most recent end.
      this.partitions.delete(programId)
      this.partitions.set(programId, partition)
    }
    return partition
  }

  private evict(): void {
    while (this.partitions.size > MAX_PARTITIONS) {
      const oldest = this.partitions.keys().next()
      if (oldest.done) return
      this.partitions.delete(oldest.value)
    }
  }
}

/** Context stored in `session.pendingInteraction` for a question raised by `ask()`. */
export interface AskContext {
  kind: 'ask'
  store: AskStore
  programId: string
  answerKey: string
  question: AskQuestion
}

export function isAskContext(value: unknown): value is AskContext {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<AskContext>
  return (
    v.kind === 'ask' &&
    v.store instanceof AskStore &&
    typeof v.programId === 'string' &&
    typeof v.answerKey === 'string' &&
    typeof v.question === 'object' &&
    v.question !== null
  )
}

let nextId = 0

function generateId(): string {
  return `interaction_${++nextId}_${Date.now().toString(36)}`
}

/**
 * Returns an `ask` function bound to its own answer store (one per middleware
 * instance). `ask(ctx, question)` returns the answer already given in this
 * program run, or throws a `PauseSignal` with the question; the pipeline is
 * replayed on resume and `ask` then returns the answer.
 *
 * Answers are keyed by statement index (`session.cursor`), device id (unless
 * `scope: 'statement'`), question type, `question.key` and, when set,
 * `approval.level`. Known limitation: statements nested in one `@if` share a
 * statement index, so two nested actions on the same device asking the same key
 * share one answer.
 *
 * `approval` marks the interaction as one that only a human may answer; the
 * answer is replayed like any other, but only to questions of the same level,
 * route (an empty route is no route; lists compare as sets) and rule.
 *
 * Invalid questions (empty key, `choice` without options or with duplicate
 * option values, `min > max`, unknown `approval.level`, non-boolean
 * `approval.secret`, `approval.route` not made of string lists, non-string
 * `approval.rule`) throw a plain `Error`.
 */
export function createAsk(): AskFn {
  const store = new AskStore()

  return <Q extends AskQuestion>(
    ctx: MiddlewareContext,
    question: Q,
  ): AskAnswer<Q> => {
    validateQuestion(question)

    const programId = ctx.session.programId
    const deviceId =
      (question.scope ?? 'device') === 'device' ? ctx.action.device.id : '*'
    const answerKey = `${ctx.session.cursor}::${deviceId}::${question.type}::${question.key}${approvalKey(question.approval)}`

    const answer = store.get(programId, answerKey)
    if (answer !== undefined) return answer as AskAnswer<Q>

    throw new PauseSignal(toInteraction(question), {
      kind: 'ask',
      store,
      programId,
      answerKey,
      question,
    } satisfies AskContext)
  }
}

/** An answer never satisfies the same question under another approval. */
function approvalKey(approval: AskApproval | undefined): string {
  if (!approval) return ''
  const route = routeKey(approval.route)
  return (
    `::approval:${approval.level}` +
    (route !== '' ? `::route:${route}` : '') +
    (approval.rule !== undefined ? `::rule:${approval.rule}` : '')
  )
}

/** `caller` prefixes error messages: `ask` or `suggest`. */
export function validateQuestion(question: AskQuestion, caller = 'ask'): void {
  if (question.key.trim() === '') {
    throw new Error(`${caller}(): question key must be a non-empty string`)
  }
  if (
    question.approval !== undefined &&
    !isAssuranceLevel(question.approval?.level)
  ) {
    throw new Error(
      `${caller}(): question "${question.key}" has an unknown approval.level (${question.approval?.level})`,
    )
  }
  const secret: unknown = question.approval?.secret
  if (secret !== undefined && typeof secret !== 'boolean') {
    throw new Error(
      `${caller}(): question "${question.key}" has a non-boolean approval.secret`,
    )
  }
  const route: unknown = question.approval?.route
  if (route !== undefined && !isRoute(route)) {
    throw new Error(
      `${caller}(): question "${question.key}" has an approval.route whose channels and approvers are not lists of strings`,
    )
  }
  const rule: unknown = question.approval?.rule
  if (rule !== undefined && typeof rule !== 'string') {
    throw new Error(
      `${caller}(): question "${question.key}" has a non-string approval.rule`,
    )
  }
  switch (question.type) {
    case 'choice': {
      if (question.options.length === 0) {
        throw new Error(
          `${caller}(): choice question "${question.key}" needs at least one option`,
        )
      }
      const values = new Set(question.options.map(o => o.value))
      if (values.size !== question.options.length) {
        throw new Error(
          `${caller}(): choice question "${question.key}" has duplicate option values`,
        )
      }
      return
    }
    case 'number_input':
      for (const [name, bound] of [
        ['min', question.min],
        ['max', question.max],
      ] as const) {
        if (bound !== undefined && !Number.isFinite(bound)) {
          throw new Error(
            `${caller}(): number question "${question.key}" has a non-finite ${name} (${bound}); bounds must be finite numbers`,
          )
        }
      }
      if (
        question.min !== undefined &&
        question.max !== undefined &&
        question.min > question.max
      ) {
        throw new Error(
          `${caller}(): number question "${question.key}" has min (${question.min}) > max (${question.max})`,
        )
      }
      return
    case 'text_input':
      return
  }
}

function isRoute(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const { channels, approvers } = value as Record<string, unknown>
  const isStringList = (list: unknown) =>
    list === undefined ||
    (Array.isArray(list) && list.every(item => typeof item === 'string'))
  return isStringList(channels) && isStringList(approvers)
}

type InputInteraction =
  TextInputInteraction | NumberInputInteraction | ChoiceInteraction

function toInteraction(question: AskQuestion): InputInteraction {
  const interaction = toInputInteraction(question)
  const { approval } = question
  if (approval) {
    const route = normalizeRoute(approval.route)
    interaction.approval = {
      level: approval.level,
      ...(approval.secret !== undefined ? { secret: approval.secret } : {}),
      subject: toQuestionSubject(question),
      ...(route ? { route } : {}),
      ...(approval.rule !== undefined ? { rule: approval.rule } : {}),
    }
  }
  return interaction
}

/** The question as shown to the person who approves. */
function toQuestionSubject(question: AskQuestion): ApprovalSubject {
  return {
    kind: 'question',
    key: question.key,
    type: question.type,
    message: question.message,
    ...(question.type === 'number_input' && question.min !== undefined
      ? { min: question.min }
      : {}),
    ...(question.type === 'number_input' && question.max !== undefined
      ? { max: question.max }
      : {}),
    ...(question.type === 'choice'
      ? { options: copyOptions(question.options) }
      : {}),
  }
}

function copyOptions(
  options: { value: string; label: string }[],
): { value: string; label: string }[] {
  return options.map(o => ({ value: o.value, label: o.label }))
}

function toInputInteraction(question: AskQuestion): InputInteraction {
  const id = generateId()
  switch (question.type) {
    case 'text_input': {
      const interaction: TextInputInteraction = {
        id,
        type: 'text_input',
        message: question.message,
      }
      if (question.placeholder !== undefined) {
        interaction.placeholder = question.placeholder
      }
      return interaction
    }
    case 'number_input': {
      const interaction: NumberInputInteraction = {
        id,
        type: 'number_input',
        message: question.message,
      }
      if (question.min !== undefined) interaction.min = question.min
      if (question.max !== undefined) interaction.max = question.max
      return interaction
    }
    case 'choice':
      return {
        id,
        type: 'choice',
        message: question.message,
        options: copyOptions(question.options),
      }
  }
}
