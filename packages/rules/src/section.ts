import type { ApprovalRoute } from '@opennest/lang-core'
import { ASSURANCE_LEVELS } from '@opennest/lang-core'
import type { ApprovalNeed, Middleware, PlannedAction } from '@opennest/vm'
import { createApprovalMiddleware } from '@opennest/vm'
import { RulesConfigError } from './errors.js'
import { RuleSyntaxError, parseCondition } from './condition/parser.js'
import type { Condition } from './condition/ast.js'
import { createClock } from './clock.js'
import { AdjustmentLog } from './adjustments.js'
import type { Adjustment } from './adjustments.js'
import { compileTemplate } from './template.js'
import type { Template } from './template.js'
import type { Literal, Outcome, RuleBase } from './catalog/outcome.js'
import { blockRule } from './catalog/block.js'
import { clampRule } from './catalog/clamp.js'
import type { ClampConfig } from './catalog/clamp.js'
import { setRule } from './catalog/set.js'
import { confirmRule } from './catalog/confirm.js'
import { askRule } from './catalog/ask.js'
import type {
  AskRuleApproval,
  AskRuleConfig,
  AskRuleScope,
} from './catalog/ask.js'
import {
  APPROVE_LEVELS,
  approvalNeedFor,
  checkQuestionRoute,
  checkRoute,
} from './approval/policy.js'
import type {
  ApprovalChannelInfo,
  ApproveLevel,
  ApproveRule,
} from './approval/policy.js'

export interface RulesOptions {
  /** IANA time zone for `time`, `weekday` and `date`. Default: the machine's. */
  timezone?: string | undefined
  /** Injectable current instant (tests). */
  now?: (() => Date) | undefined
  /** Where `{ env: NAME }` secrets are read. Default: `process.env`. */
  env?: Record<string, string | undefined> | undefined
  /**
   * The approval runtime of the application: the configured channels (list
   * `elicitation` when the application offers it). Without it, `approve`
   * entries and `ask` `approval` are startup errors.
   */
  approval?: { channels: ApprovalChannelInfo[] } | undefined
}

export interface RuleSummary {
  name: string
  use: string
  /** Source text of the condition. */
  when?: string
}

export interface Rules {
  middleware: Middleware[]
  summaries: RuleSummary[]
  /** Returns the rewrites made during `programId` not taken yet. */
  takeAdjustments(programId: string): Adjustment[]
  /**
   * What an action needs according to the `approve` entries, or `false`.
   * Present only when `options.approval` was given.
   */
  approvalNeed?: (action: PlannedAction) => ApprovalNeed | false
}

const USES = ['block', 'clamp', 'set', 'confirm', 'ask', 'approve'] as const
type Use = (typeof USES)[number]

const ID_PATTERN = /^[A-Za-z0-9_-]+$/
const DEFAULT_MISMATCH: Outcome = { block: 'wrong answer' }
const NEEDS_RUNTIME =
  'needs the approval runtime (no approval channels in this application)'

type Obj = Record<string, unknown>

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return 'a list'
  if (value === null) return 'null'
  return typeof value === 'object' ? 'a mapping' : typeof value
}

/** Reads and checks the `middlewares:` section of the inventory. */
export function parseRules(
  section: unknown,
  options: RulesOptions = {},
): Rules {
  const adjustments = new AdjustmentLog()
  const rules: Rules = {
    middleware: [],
    summaries: [],
    takeAdjustments: programId => adjustments.take(programId),
  }

  let clock
  try {
    clock = createClock({ timezone: options.timezone, now: options.now })
  } catch (error) {
    if (error instanceof RangeError) {
      throw new RulesConfigError('timezone', error.message)
    }
    throw error
  }
  const approveRules: ApproveRule[] = []
  if (options.approval !== undefined) {
    rules.approvalNeed = approvalNeedFor(approveRules, clock)
  }
  if (section === undefined || section === null) return rules
  if (!Array.isArray(section)) {
    throw new RulesConfigError(
      'middlewares',
      `must be a list, got ${describe(section)}`,
    )
  }

  const env = options.env ?? process.env
  const ids = new Set<string>()
  section.forEach((entry: unknown, index) => {
    const path = `middlewares[${index}]`
    if (!isObject(entry)) {
      throw new RulesConfigError(
        path,
        `must be a mapping, got ${describe(entry)}`,
      )
    }
    const use = readUse(entry, path)
    const id = readId(entry, path, ids)
    const name = id === undefined ? `rule:${index}:${use}` : `rule:${id}`
    const whenText = readWhenText(entry, path)
    const base: RuleBase = {
      name,
      clock,
      adjustments,
      ...(whenText === undefined
        ? {}
        : { when: compileWhen(whenText, `${path}.when`) }),
    }
    if (use === 'approve') {
      approveRules.push(readApprove(base, entry, path, options.approval))
    } else {
      rules.middleware.push(build(use, base, entry, path, env, options))
    }
    rules.summaries.push({
      name,
      use,
      ...(whenText === undefined ? {} : { when: whenText }),
    })
  })
  if (
    rules.approvalNeed !== undefined &&
    approveRules.some(rule => rule.level !== 'none')
  ) {
    rules.middleware.push(
      createApprovalMiddleware({
        requireApproval: rules.approvalNeed,
        name: 'rule:approval',
      }),
    )
  }
  return rules
}

function readUse(entry: Obj, path: string): Use {
  const use = entry['use']
  if (use === undefined) {
    throw new RulesConfigError(`${path}.use`, 'is required')
  }
  if (typeof use !== 'string' || !(USES as readonly string[]).includes(use)) {
    throw new RulesConfigError(
      `${path}.use`,
      `unknown rule kind ${JSON.stringify(use)}; allowed: ${USES.join(', ')}`,
    )
  }
  return use as Use
}

function readId(
  entry: Obj,
  path: string,
  ids: Set<string>,
): string | undefined {
  const id = entry['id']
  if (id === undefined) return undefined
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw new RulesConfigError(
      `${path}.id`,
      'must contain only letters, digits, "-" and "_"',
    )
  }
  if (ids.has(id)) {
    throw new RulesConfigError(`${path}.id`, `duplicate id "${id}"`)
  }
  ids.add(id)
  return id
}

function readWhenText(entry: Obj, path: string): string | undefined {
  const when = entry['when']
  if (when === undefined) return undefined
  if (typeof when !== 'string') {
    throw new RulesConfigError(
      `${path}.when`,
      `must be a string, got ${describe(when)}`,
    )
  }
  return when
}

function compileWhen(source: string, path: string): Condition {
  try {
    return parseCondition(source)
  } catch (error) {
    if (error instanceof RuleSyntaxError) {
      // The message already ends with "(column N)".
      throw new RulesConfigError(path, error.message, error.column)
    }
    throw error
  }
}

/** Rejects any key of `value` not in `allowed`. */
function checkKeys(value: Obj, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new RulesConfigError(
        `${path}.${key}`,
        `unknown key; allowed: ${allowed.join(', ')}`,
      )
    }
  }
}

function build(
  use: Exclude<Use, 'approve'>,
  base: RuleBase,
  entry: Obj,
  path: string,
  env: Record<string, string | undefined>,
  options: RulesOptions,
): Middleware {
  const common = ['use', 'id', 'when']
  switch (use) {
    case 'block': {
      checkKeys(entry, [...common, 'config'], path)
      const config = requireConfig(entry, path, ['reason'])
      return blockRule(base, {
        reason: requireString(config['reason'], `${path}.config.reason`),
      })
    }
    case 'clamp': {
      checkKeys(entry, [...common, 'config'], path)
      const config = requireConfig(entry, path, ['min', 'max'])
      const clamp: ClampConfig = {}
      if (config['min'] !== undefined) {
        clamp.min = requireNumber(config['min'], `${path}.config.min`)
      }
      if (config['max'] !== undefined) {
        clamp.max = requireNumber(config['max'], `${path}.config.max`)
      }
      if (clamp.min === undefined && clamp.max === undefined) {
        throw new RulesConfigError(
          `${path}.config`,
          'needs at least one of "min" and "max"',
        )
      }
      if (
        clamp.min !== undefined &&
        clamp.max !== undefined &&
        clamp.min > clamp.max
      ) {
        throw new RulesConfigError(
          `${path}.config`,
          `"min" (${clamp.min}) must not be greater than "max" (${clamp.max})`,
        )
      }
      return clampRule(base, clamp)
    }
    case 'set': {
      checkKeys(entry, [...common, 'config'], path)
      const config = requireConfig(entry, path, ['value'])
      return setRule(base, {
        value: readLiteral(config['value'], `${path}.config.value`),
      })
    }
    case 'confirm': {
      checkKeys(entry, [...common, 'config'], path)
      const raw = entry['config']
      if (raw === undefined) return confirmRule(base, {})
      const config = requireObject(raw, `${path}.config`)
      checkKeys(config, ['message'], `${path}.config`)
      if (config['message'] === undefined) return confirmRule(base, {})
      return confirmRule(base, {
        message: readTemplate(config['message'], `${path}.config.message`),
      })
    }
    case 'ask': {
      const config = readAsk(base, entry, path, env)
      const approval = readAskApproval(entry, path, options.approval)
      return askRule(
        base,
        approval === undefined ? config : { ...config, approval },
      )
    }
  }
}

/** `use: approve`: `level` (required), `via`, `to`; routing checked against the channels. */
function readApprove(
  base: RuleBase,
  entry: Obj,
  path: string,
  runtime: RulesOptions['approval'],
): ApproveRule {
  checkKeys(entry, ['use', 'id', 'when', 'level', 'via', 'to'], path)
  const level = readLevel(entry['level'], `${path}.level`, APPROVE_LEVELS)
  const route = readRoute(entry, path)
  if (runtime === undefined) throw new RulesConfigError(path, NEEDS_RUNTIME)
  checkRoute(
    { path, level, ...(route === undefined ? {} : { route }) },
    runtime.channels,
  )
  return {
    name: base.name,
    level,
    ...(base.when === undefined ? {} : { when: base.when }),
    ...(route === undefined ? {} : { route }),
  }
}

/** `approval: { level, secret? }` on an `ask`, with `via` / `to` only alongside it. */
function readAskApproval(
  entry: Obj,
  path: string,
  runtime: RulesOptions['approval'],
): AskRuleApproval | undefined {
  if (entry['approval'] === undefined) {
    rejectKeys(entry, ['via', 'to'], path, 'only together with "approval"')
    return undefined
  }
  const aPath = `${path}.approval`
  const raw = requireObject(entry['approval'], aPath)
  checkKeys(raw, ['level', 'secret'], aPath)
  if (raw['level'] === 'none') {
    throw new RulesConfigError(
      `${aPath}.level`,
      'none is not allowed here (omit "approval" instead)',
    )
  }
  const level = readLevel(raw['level'], `${aPath}.level`, ASSURANCE_LEVELS)
  const secret = raw['secret']
  if (secret !== undefined && typeof secret !== 'boolean') {
    throw new RulesConfigError(
      `${aPath}.secret`,
      `must be true or false, got ${describe(secret)}`,
    )
  }
  const route = readRoute(entry, path)
  if (runtime === undefined) throw new RulesConfigError(aPath, NEEDS_RUNTIME)
  checkQuestionRoute(path, level, secret === true, route)
  checkRoute(
    {
      path,
      level,
      ...(secret === true ? { secretPath: `${aPath}.secret` } : {}),
      ...(route === undefined ? {} : { route }),
    },
    runtime.channels,
  )
  return {
    level,
    ...(secret === undefined ? {} : { secret }),
    ...(route === undefined ? {} : { route }),
  }
}

function readLevel<L extends ApproveLevel>(
  value: unknown,
  path: string,
  allowed: readonly L[],
): L {
  if (value === undefined) throw new RulesConfigError(path, 'is required')
  if (!(allowed as readonly unknown[]).includes(value)) {
    throw new RulesConfigError(path, `must be one of ${allowed.join(', ')}`)
  }
  return value as L
}

/** `via` (channel names) and `to` (approvers): a string or a non-empty list of non-empty strings. */
function readRoute(entry: Obj, path: string): ApprovalRoute | undefined {
  const via = readNames(entry['via'], `${path}.via`)
  const to = readNames(entry['to'], `${path}.to`)
  if (via === undefined && to === undefined) return undefined
  return {
    ...(via === undefined ? {} : { channels: via }),
    ...(to === undefined ? {} : { approvers: to }),
  }
}

function readNames(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined
  const list: unknown[] = Array.isArray(value) ? value : [value]
  if (list.length === 0) throw new RulesConfigError(path, 'must not be empty')
  return list.map((name, index) => {
    if (typeof name !== 'string' || name === '') {
      throw new RulesConfigError(
        Array.isArray(value) ? `${path}[${index}]` : path,
        'must be a non-empty string',
      )
    }
    return name
  })
}

function requireConfig(entry: Obj, path: string, keys: string[]): Obj {
  if (entry['config'] === undefined) {
    throw new RulesConfigError(`${path}.config`, 'is required')
  }
  const config = requireObject(entry['config'], `${path}.config`)
  checkKeys(config, keys, `${path}.config`)
  return config
}

function requireObject(value: unknown, path: string): Obj {
  if (!isObject(value)) {
    throw new RulesConfigError(
      path,
      `must be a mapping, got ${describe(value)}`,
    )
  }
  return value
}

function requireString(value: unknown, path: string): string {
  if (value === undefined) throw new RulesConfigError(path, 'is required')
  if (typeof value !== 'string') {
    throw new RulesConfigError(path, `must be a string, got ${describe(value)}`)
  }
  return value
}

function requireNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RulesConfigError(path, `must be a number, got ${describe(value)}`)
  }
  return value
}

function readLiteral(value: unknown, path: string): Literal {
  if (value === undefined) throw new RulesConfigError(path, 'is required')
  if (value === '$answer') {
    throw new RulesConfigError(
      path,
      '"$answer" is only available in an ask rule',
    )
  }
  if (typeof value === 'number') return requireNumber(value, path)
  if (typeof value === 'string') return value
  throw new RulesConfigError(
    path,
    `must be a number or a string, got ${describe(value)}`,
  )
}

function readTemplate(value: unknown, path: string): Template {
  const text = requireString(value, path)
  try {
    return compileTemplate(text)
  } catch (error) {
    throw new RulesConfigError(
      path,
      error instanceof Error ? error.message : String(error),
    )
  }
}

/** `continue`, `skip`, `block`, `{ block: reason }`, `{ set: literal }` (`$answer` when allowed). */
function readOutcome(
  value: unknown,
  path: string,
  base: RuleBase,
  allowAnswer: boolean,
): Outcome {
  if (value === 'continue' || value === 'skip') return value
  if (value === 'block') return { block: `Blocked by rule "${base.name}"` }
  if (isObject(value)) {
    const keys = Object.keys(value)
    if (keys.length === 1 && keys[0] === 'block') {
      return { block: requireString(value['block'], `${path}.block`) }
    }
    if (keys.length === 1 && keys[0] === 'set') {
      const set = value['set']
      if (set === '$answer') {
        if (!allowAnswer) {
          throw new RulesConfigError(
            `${path}.set`,
            '"$answer" is not available here',
          )
        }
        return { set: '$answer' }
      }
      return { set: readLiteral(set, `${path}.set`) }
    }
  }
  throw new RulesConfigError(
    path,
    'must be continue, skip, block, { block: <reason> } or { set: <value> }',
  )
}

function readAsk(
  base: RuleBase,
  entry: Obj,
  path: string,
  env: Record<string, string | undefined>,
): AskRuleConfig {
  checkKeys(
    entry,
    [
      'use',
      'id',
      'when',
      'question',
      'then',
      'expect',
      'onMismatch',
      'approval',
      'via',
      'to',
    ],
    path,
  )
  if (entry['question'] === undefined) {
    throw new RulesConfigError(`${path}.question`, 'is required')
  }
  const q = requireObject(entry['question'], `${path}.question`)
  const qPath = `${path}.question`
  const type = q['type']
  if (type === 'choice') {
    checkKeys(q, ['type', 'message', 'options', 'scope'], qPath)
    for (const key of ['then', 'expect', 'onMismatch']) {
      if (entry[key] !== undefined) {
        throw new RulesConfigError(
          `${path}.${key}`,
          'not allowed on a choice question (set "then" on each option)',
        )
      }
    }
    const optionsPath = `${qPath}.options`
    const rawOptions = q['options']
    if (!isObject(rawOptions) || Object.keys(rawOptions).length === 0) {
      throw new RulesConfigError(
        optionsPath,
        'must be a mapping with at least one option',
      )
    }
    const options = Object.entries(rawOptions).map(([value, raw]) => {
      if (value === '') {
        throw new RulesConfigError(optionsPath, 'option keys must not be empty')
      }
      const optionPath = `${optionsPath}.${value}`
      const option = requireObject(raw, optionPath)
      checkKeys(option, ['label', 'then'], optionPath)
      return {
        value,
        label: readTemplate(option['label'], `${optionPath}.label`),
        then:
          option['then'] === undefined
            ? ('continue' as const)
            : readOutcome(option['then'], `${optionPath}.then`, base, false),
      }
    })
    return {
      question: {
        type: 'choice',
        message: readTemplate(q['message'], `${qPath}.message`),
        options,
        ...readScope(q, qPath),
      },
    }
  }
  if (type === 'number_input') {
    checkKeys(q, ['type', 'message', 'min', 'max', 'scope'], qPath)
    rejectKeys(
      entry,
      ['expect', 'onMismatch'],
      path,
      'only on a text_input question',
    )
    const min =
      q['min'] === undefined
        ? undefined
        : requireNumber(q['min'], `${qPath}.min`)
    const max =
      q['max'] === undefined
        ? undefined
        : requireNumber(q['max'], `${qPath}.max`)
    if (min !== undefined && max !== undefined && min > max) {
      throw new RulesConfigError(
        qPath,
        `"min" (${min}) must not be greater than "max" (${max})`,
      )
    }
    return {
      question: {
        type: 'number_input',
        message: readTemplate(q['message'], `${qPath}.message`),
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
        ...readScope(q, qPath),
      },
      then: readThen(entry, path, base),
    }
  }
  if (type === 'text_input') {
    checkKeys(q, ['type', 'message', 'placeholder', 'scope'], qPath)
    const question = {
      type: 'text_input' as const,
      message: readTemplate(q['message'], `${qPath}.message`),
      ...(q['placeholder'] === undefined
        ? {}
        : {
            placeholder: requireString(
              q['placeholder'],
              `${qPath}.placeholder`,
            ),
          }),
      ...readScope(q, qPath),
    }
    if (entry['expect'] === undefined) {
      rejectKeys(entry, ['onMismatch'], path, 'only together with "expect"')
      return { question, then: readThen(entry, path, base) }
    }
    rejectKeys(
      entry,
      ['then'],
      path,
      'not allowed together with "expect" (use "onMismatch")',
    )
    const expect = requireObject(entry['expect'], `${path}.expect`)
    checkKeys(expect, ['equals'], `${path}.expect`)
    return {
      question,
      expect: {
        equals: readEquals(expect['equals'], `${path}.expect.equals`, env),
      },
      onMismatch:
        entry['onMismatch'] === undefined
          ? DEFAULT_MISMATCH
          : readOutcome(entry['onMismatch'], `${path}.onMismatch`, base, false),
    }
  }
  throw new RulesConfigError(
    `${qPath}.type`,
    'must be one of text_input, number_input, choice',
  )
}

function rejectKeys(
  entry: Obj,
  keys: string[],
  path: string,
  why: string,
): void {
  for (const key of keys) {
    if (entry[key] !== undefined) {
      throw new RulesConfigError(`${path}.${key}`, why)
    }
  }
}

function readThen(entry: Obj, path: string, base: RuleBase): Outcome {
  return entry['then'] === undefined
    ? 'continue'
    : readOutcome(entry['then'], `${path}.then`, base, true)
}

function readScope(q: Obj, qPath: string): { scope?: AskRuleScope } {
  const scope = q['scope']
  if (scope === undefined) return {}
  if (scope !== 'device' && scope !== 'statement') {
    throw new RulesConfigError(
      `${qPath}.scope`,
      'must be "device" or "statement"',
    )
  }
  return { scope }
}

/** A literal text or `{ env: NAME }`; the secret value never appears in an error. */
function readEquals(
  value: unknown,
  path: string,
  env: Record<string, string | undefined>,
): string {
  if (value === undefined) throw new RulesConfigError(path, 'is required')
  if (typeof value === 'string') {
    if (value === '$answer') {
      throw new RulesConfigError(path, '"$answer" is not available here')
    }
    return value
  }
  if (typeof value === 'number') return String(value)
  if (isObject(value)) {
    checkKeys(value, ['env'], path)
    const name = value['env']
    if (typeof name !== 'string' || name === '') {
      throw new RulesConfigError(`${path}.env`, 'must be a variable name')
    }
    const secret = Object.hasOwn(env, name) ? env[name] : undefined
    if (typeof secret !== 'string' || secret === '') {
      throw new RulesConfigError(
        path,
        `environment variable ${name} is not set`,
      )
    }
    return secret
  }
  throw new RulesConfigError(path, 'must be a string or { env: NAME }')
}
