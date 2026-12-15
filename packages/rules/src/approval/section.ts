import { RulesConfigError } from '../errors.js'

/** The `approval:` section of the inventory: switches and channel settings, no policy. */
export interface ApprovalSection {
  /** How long a tool call waits inline for an answer before returning. */
  inlineWaitSeconds: number
  /** People who approve for a device without owners, and for questions without `to`. */
  defaultApprovers: string[]
  /** `approval.channels.<name>` as written, in YAML order; each plugin checks its own. */
  channels: Record<string, unknown>
}

const KEYS = ['inlineWaitSeconds', 'defaultApprovers', 'channels']
const REMOVED = ['defaults', 'rules', 'homeassistant']

type Obj = Record<string, unknown>

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return 'a list'
  if (value === null) return 'null'
  return typeof value === 'object' ? 'a mapping' : typeof value
}

/** Reads and checks the `approval:` section; an absent section gives the defaults. */
export function parseApprovalSection(raw: unknown): ApprovalSection {
  const section: ApprovalSection = {
    inlineWaitSeconds: 20,
    defaultApprovers: [],
    channels: {},
  }
  if (raw === undefined || raw === null) return section
  if (!isObject(raw)) {
    throw new RulesConfigError(
      'approval',
      `must be a mapping, got ${describe(raw)}`,
    )
  }
  for (const key of Object.keys(raw)) {
    if (REMOVED.includes(key)) {
      throw new RulesConfigError(
        `approval.${key}`,
        'removed: approvals come only from "use: approve" entries in middlewares; channel settings go under approval.channels.<name>',
      )
    }
    if (!KEYS.includes(key)) {
      throw new RulesConfigError(
        `approval.${key}`,
        `unknown key; allowed: ${KEYS.join(', ')}`,
      )
    }
  }

  const wait = raw['inlineWaitSeconds']
  if (wait !== undefined) {
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0) {
      throw new RulesConfigError(
        'approval.inlineWaitSeconds',
        'must be a number of seconds, 0 or more',
      )
    }
    section.inlineWaitSeconds = wait
  }

  const approvers = raw['defaultApprovers']
  if (approvers !== undefined) {
    if (!Array.isArray(approvers)) {
      throw new RulesConfigError(
        'approval.defaultApprovers',
        `must be a list of names, got ${describe(approvers)}`,
      )
    }
    section.defaultApprovers = approvers.map((name: unknown, index) => {
      if (typeof name !== 'string' || name === '') {
        throw new RulesConfigError(
          `approval.defaultApprovers[${index}]`,
          'must be a non-empty string',
        )
      }
      return name
    })
  }

  const channels = raw['channels']
  if (channels !== undefined) {
    if (!isObject(channels)) {
      throw new RulesConfigError(
        'approval.channels',
        `must be a mapping of channel names, got ${describe(channels)}`,
      )
    }
    section.channels = { ...channels }
  }
  return section
}
