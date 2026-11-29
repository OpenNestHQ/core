import {
  ASSURANCE_LEVELS,
  isAssuranceLevel,
  strongestLevel,
} from '@opennest/vm'
import type { AssuranceLevel, PlannedAction } from '@opennest/vm'
import { z } from 'zod'

/** One operator rule; every field of `match` that is set must apply. */
export interface ApprovalRule {
  /** `action` is the property or the method. */
  match: { type?: string; room?: string; device?: string; action?: string }
  /**
   * Absent means `client_elicitation`, raised to the default level of the
   * action when that one is stronger.
   */
  level?: AssuranceLevel | 'none'
}

export interface HomeAssistantApprovalConfig {
  /** Notify services: `default`, and one per device owner. */
  notify: { default?: string; owners: Record<string, string> }
  codeTtlSeconds: number
  mode: 'code' | 'actionable'
}

/** The `approval` section of the inventory. */
export interface ApprovalConfig {
  /** Whether the default sensitive device types need approval. */
  defaults: boolean
  rules: ApprovalRule[]
  inlineWaitSeconds: number
  homeassistant?: HomeAssistantApprovalConfig
}

export class ApprovalConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ApprovalConfigError'
  }
}

const levelSchema = z.custom<AssuranceLevel | 'none'>(
  value => value === 'none' || isAssuranceLevel(value),
  { error: `expected one of ${[...ASSURANCE_LEVELS, 'none'].join(', ')}` },
)

const ruleSchema = z.strictObject({
  match: z.strictObject({
    type: z.exactOptional(z.string()),
    room: z.exactOptional(z.string()),
    device: z.exactOptional(z.string()),
    action: z.exactOptional(z.string()),
  }),
  level: z.exactOptional(levelSchema),
})

const notifyServiceSchema = z.string().regex(/^notify\.[a-z0-9_]+$/, {
  error: 'expected a notify service such as notify.mobile_app_phone',
})

const homeAssistantSchema = z.strictObject({
  notify: z.strictObject({
    default: z.exactOptional(notifyServiceSchema),
    owners: z.record(z.string(), notifyServiceSchema).default(() => ({})),
  }),
  codeTtlSeconds: z.int().positive().default(300),
  mode: z.enum(['code', 'actionable']).default('code'),
})

const configSchema = z.strictObject({
  defaults: z.boolean().default(true),
  rules: z.array(ruleSchema).default(() => []),
  inlineWaitSeconds: z.number().nonnegative().default(20),
  homeassistant: z.exactOptional(homeAssistantSchema),
})

/** Validates the `approval` section; `undefined` (no section) gives the defaults. */
export function parseApprovalConfig(raw: unknown): ApprovalConfig {
  const result = configSchema.safeParse(raw === undefined ? {} : raw)
  if (!result.success) {
    throw new ApprovalConfigError(
      result.error.issues.map(describeIssue).join('; '),
    )
  }
  return result.data
}

function describeIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === 'unrecognized_keys') {
    return issue.keys
      .map(key => `${dottedPath([...issue.path, key])}: unknown key`)
      .join('; ')
  }
  return `${dottedPath(issue.path)}: ${issue.message}`
}

function dottedPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (dotted, part) =>
      typeof part === 'number'
        ? `${dotted}[${part}]`
        : `${dotted}.${String(part)}`,
    'approval',
  )
}

/** Device types whose writes need approval unless a rule says otherwise. */
const SENSITIVE_TYPES: ReadonlySet<string> = new Set([
  'lock',
  'door',
  'garage_door',
  'alarm',
  'alarm_panel',
])

/**
 * The assurance level an action needs, or `false` when it needs no approval.
 * Reads never do; otherwise the first matching rule wins over the defaults. An
 * explicit level applies as written; a rule without one never lowers a default.
 */
export function levelFor(
  config: ApprovalConfig,
  action: PlannedAction,
): AssuranceLevel | false {
  if (action.kind === 'read_property') return false

  const rule = config.rules.find(({ match }) => matches(match, action))
  if (rule?.level !== undefined) {
    return rule.level === 'none' ? false : rule.level
  }

  const byDefault = config.defaults && defaultLevel(action)
  if (!rule) return byDefault
  return byDefault
    ? strongestLevel(['client_elicitation', byDefault])
    : 'client_elicitation'
}

/** The level the sensitive defaults give a write. */
function defaultLevel(action: PlannedAction): AssuranceLevel | false {
  if (!SENSITIVE_TYPES.has(action.device.type)) return false
  return isSecuring(action) ? false : 'out_of_band_code'
}

function matches(match: ApprovalRule['match'], action: PlannedAction): boolean {
  const { device } = action
  const name = action.kind === 'invoke_action' ? action.method : action.property
  return (
    (match.type === undefined || match.type === device.type) &&
    (match.room === undefined || match.room === device.room) &&
    (match.device === undefined || match.device === device.id) &&
    (match.action === undefined || match.action === name)
  )
}

/** Locking, closing and arming make the home safer. */
function isSecuring(action: PlannedAction): boolean {
  if (action.kind !== 'invoke_action') return false
  const { method } = action
  return method === 'lock' || method === 'close' || method.startsWith('arm')
}
