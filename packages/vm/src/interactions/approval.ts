import type { PlannedAction } from '../middleware/types.js'
import { describeValue } from '../middleware/describe.js'

// ──── Assurance levels ────

/** How strongly an approval proves that a human gave it, weakest to strongest. */
export const ASSURANCE_LEVELS = [
  'client_elicitation',
  'out_of_band_code',
  'device_signature',
] as const

export type AssuranceLevel = (typeof ASSURANCE_LEVELS)[number]

export function isAssuranceLevel(value: unknown): value is AssuranceLevel {
  return (ASSURANCE_LEVELS as readonly unknown[]).includes(value)
}

/** Negative when `a` is weaker than `b`, positive when stronger, 0 when equal. */
export function compareAssurance(a: AssuranceLevel, b: AssuranceLevel): number {
  return ASSURANCE_LEVELS.indexOf(a) - ASSURANCE_LEVELS.indexOf(b)
}

/** The strongest of the given levels; throws on an empty list. */
export function strongestLevel(
  levels: readonly AssuranceLevel[],
): AssuranceLevel {
  if (levels.length === 0) {
    throw new Error('strongestLevel requires at least one assurance level')
  }
  return levels.reduce((strongest, level) =>
    compareAssurance(level, strongest) > 0 ? level : strongest,
  )
}

// ──── Approval requirement ────

/** One planned action, in the plain form shown to the person who approves. */
export interface ApprovalSubjectAction {
  deviceId: string
  deviceName: string
  deviceType: string
  room: string
  owners: string[]
  operation: PlannedAction['kind']
  /** The property or the method. */
  name: string
  value?: string
  args?: Record<string, string>
}

/** What is being approved: a batch of actions, or the answer to a question. */
export type ApprovalSubject =
  | { kind: 'actions'; actions: ApprovalSubjectAction[] }
  | {
      kind: 'question'
      key: string
      type: 'text_input' | 'number_input' | 'choice'
      message: string
      min?: number
      max?: number
      options?: { value: string; label: string }[]
    }

/** Attached to an interaction that only a human may answer. */
export interface ApprovalRequirement {
  level: AssuranceLevel
  secret?: boolean
  subject: ApprovalSubject
}

export function toSubjectAction(action: PlannedAction): ApprovalSubjectAction {
  const { device } = action
  return {
    deviceId: device.id,
    deviceName: device.name,
    deviceType: device.type,
    room: device.room,
    owners: [...(device.owners ?? [])],
    operation: action.kind,
    ...describeOperation(action),
  }
}

function describeOperation(
  action: PlannedAction,
): Pick<ApprovalSubjectAction, 'name' | 'value' | 'args'> {
  switch (action.kind) {
    case 'set_property':
    case 'increment_property':
      return { name: action.property, value: describeValue(action.value) }
    case 'read_property':
      return { name: action.property }
    case 'invoke_action':
      return {
        name: action.method,
        ...(action.args
          ? {
              args: Object.fromEntries(
                Object.entries(action.args).map(([name, value]) => [
                  name,
                  describeValue(value),
                ]),
              ),
            }
          : {}),
      }
  }
}
