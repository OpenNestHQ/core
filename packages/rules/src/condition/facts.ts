import type { Value } from '@opennest/lang-core'
import type { PlannedAction } from '@opennest/vm'
import type { Clock, Weekday } from '../clock.js'

export type ActionKind = 'set' | 'increment' | 'read' | 'invoke'

/** The values a rule condition can read for one planned action. */
export interface Facts {
  device: {
    id: string
    type: string
    room: string
    name: string
    tags: readonly string[]
    owners: readonly string[]
  }
  action: ActionKind
  /** set / increment / read only. */
  property?: string
  /** invoke only. */
  method?: string
  /** set: the value; increment: the delta. Power values are `on` / `off`. */
  value?: number | string
  /** Invoke arguments (empty for other actions). */
  args: ReadonlyMap<string, number | string>
  /** Minutes since local midnight. */
  time: number
  weekday: Weekday
  /** Local date, `YYYY-MM-DD`. */
  date: string
}

/** Builds the facts of `action`, reading the local time from `clock`. */
export function factsFor(action: PlannedAction, clock: Clock): Facts {
  const { device } = action
  const { time, weekday, date } = clock.now()
  const base = {
    device: {
      id: device.id,
      type: device.type,
      room: device.room,
      name: device.name,
      tags: device.tags ?? [],
      owners: device.owners ?? [],
    },
    time,
    weekday,
    date,
  }
  switch (action.kind) {
    case 'set_property':
      return {
        ...base,
        action: 'set',
        property: action.property,
        ...valueOf(action.value),
        args: new Map(),
      }
    case 'increment_property':
      return {
        ...base,
        action: 'increment',
        property: action.property,
        ...valueOf(action.value),
        args: new Map(),
      }
    case 'read_property':
      return {
        ...base,
        action: 'read',
        property: action.property,
        args: new Map(),
      }
    case 'invoke_action':
      return {
        ...base,
        action: 'invoke',
        method: action.method,
        args: new Map(
          Object.entries(action.args ?? {}).map(([name, value]) => [
            name,
            normalize(value),
          ]),
        ),
      }
  }
}

/**
 * The `value` fact. A write probed without a value (e.g. the startup notice of
 * an application) has none: every condition on `value` is then false.
 */
function valueOf(value: Value | undefined): { value?: number | string } {
  return value === undefined ? {} : { value: normalize(value) }
}

/** Numbers stay numbers; power, string and identifier values become their text. */
function normalize(value: Value): number | string {
  return value.value
}
