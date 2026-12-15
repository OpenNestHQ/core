import type { PlannedAction } from '../middleware/types.js'
import type {
  ApprovalRoute,
  ApprovalSubjectAction,
  AssuranceLevel,
} from '@opennest/lang-core'
import { ASSURANCE_LEVELS } from '@opennest/lang-core'
import { describeValue } from '../middleware/describe.js'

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

/**
 * A copy of the route without its empty lists; `undefined` when nothing is
 * left, so an empty route and no route are the same.
 */
export function normalizeRoute(
  route: ApprovalRoute | undefined,
): ApprovalRoute | undefined {
  const channels = route?.channels ?? []
  const approvers = route?.approvers ?? []
  if (channels.length === 0 && approvers.length === 0) return undefined
  return {
    ...(channels.length > 0 ? { channels: [...channels] } : {}),
    ...(approvers.length > 0 ? { approvers: [...approvers] } : {}),
  }
}

/**
 * Identifies a route: lists compared as sets, an empty route equal to none
 * (empty string).
 */
export function routeKey(route: ApprovalRoute | undefined): string {
  const normalized = normalizeRoute(route)
  if (!normalized) return ''
  const sorted = (list: string[] | undefined) => [...new Set(list ?? [])].sort()
  return JSON.stringify({
    channels: sorted(normalized.channels),
    approvers: sorted(normalized.approvers),
  })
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
