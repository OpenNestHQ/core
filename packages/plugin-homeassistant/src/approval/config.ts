/** The `approval.channels.homeassistant` section, once validated. */
export interface HomeAssistantApprovalConfig {
  /** The notify service of each approver, by name. */
  approvers: Record<string, string>
  codeTtlSeconds: number
  mode: 'code' | 'actionable'
}

const PATH = 'approval.channels.homeassistant'

const NOTIFY_SERVICE = /^notify\.[a-z0-9_]+$/

const MODES = ['code', 'actionable'] as const

const KEYS: ReadonlySet<string> = new Set([
  'approvers',
  'codeTtlSeconds',
  'mode',
])

// JSON Schema of `approval.channels.homeassistant`. Descriptive only: the
// channel validates its config with `parseHomeAssistantApprovalConfig`.
export const HA_APPROVAL_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    approvers: {
      type: 'object',
      description: 'The notify service of each approver, by name',
      additionalProperties: {
        type: 'string',
        pattern: NOTIFY_SERVICE.source,
      },
      default: {},
    },
    codeTtlSeconds: {
      type: 'integer',
      minimum: 1,
      description:
        'How long a code or a notification stays valid, capped at 3600',
      default: 300,
    },
    mode: {
      enum: [...MODES],
      description:
        'code: the approver relays a one-time code; actionable: Approve and Deny buttons',
      default: 'code',
    },
  },
  additionalProperties: false,
} as const satisfies Record<string, unknown>

/**
 * Validates the section; absent (`undefined` or an empty YAML key) gives the
 * defaults. Errors name the path of the faulty key, never its value.
 */
export function parseHomeAssistantApprovalConfig(
  raw: unknown,
): HomeAssistantApprovalConfig {
  const section = raw === undefined || raw === null ? {} : raw
  if (!isRecord(section)) {
    throw new Error(`${PATH}: expected an object`)
  }
  for (const key of Object.keys(section)) {
    if (!KEYS.has(key)) throw new Error(`${PATH}.${key}: unknown key`)
  }
  return {
    approvers: parseApprovers(section['approvers']),
    codeTtlSeconds: parseTtl(section['codeTtlSeconds']),
    mode: parseMode(section['mode']),
  }
}

function parseApprovers(raw: unknown): Record<string, string> {
  if (raw === undefined) return {}
  if (!isRecord(raw)) {
    throw new Error(
      `${PATH}.approvers: expected a map of approver names to notify services`,
    )
  }
  // A null prototype: an approver called "constructor" is an approver like any.
  const approvers: Record<string, string> = Object.create(null)
  for (const [name, service] of Object.entries(raw)) {
    if (typeof service !== 'string' || !NOTIFY_SERVICE.test(service)) {
      throw new Error(
        `${PATH}.approvers.${name}: expected a notify service such as notify.mobile_app_phone`,
      )
    }
    approvers[name] = service
  }
  return approvers
}

function parseTtl(raw: unknown): number {
  if (raw === undefined) return 300
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new Error(`${PATH}.codeTtlSeconds: expected a positive integer`)
  }
  return raw
}

function parseMode(raw: unknown): HomeAssistantApprovalConfig['mode'] {
  if (raw === undefined) return 'code'
  const mode = MODES.find(candidate => candidate === raw)
  if (mode === undefined) {
    throw new Error(`${PATH}.mode: expected one of ${MODES.join(', ')}`)
  }
  return mode
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
