import { describe, it, expect } from 'vitest'
import { MockDriver } from '@opennest/devices'
import type { Device, PlannedAction } from '@opennest/vm'
import { parseCondition } from './parser.js'
import { evaluateCondition } from './evaluate.js'
import { factsFor } from './facts.js'
import { createClock } from '../clock.js'

const driver = new MockDriver()

const thermostat: Device = {
  id: 'thermostat_office',
  type: 'thermostat',
  room: 'office',
  name: 'Office Thermostat',
  driver,
  driverConfig: {},
  tags: ['heating', 'vip'],
  owners: ['alice'],
}

const tv: Device = {
  id: 'tv_living',
  type: 'tv',
  room: 'living_room',
  name: 'Living Room TV',
  driver,
  driverConfig: {},
}

function clockAt(iso: string) {
  return createClock({ timezone: 'UTC', now: () => new Date(iso) })
}

const noon = clockAt('2026-12-11T12:00:00Z')

function matches(source: string, action: PlannedAction, clock = noon): boolean {
  return evaluateCondition(parseCondition(source), factsFor(action, clock))
}

const setTemp: PlannedAction = {
  kind: 'set_property',
  device: thermostat,
  property: 'temperature',
  value: { kind: 'number', value: 21 },
}

describe('evaluateCondition', () => {
  it('matches device fields, action, property and method', () => {
    expect(matches('device.id == thermostat_office', setTemp)).toBe(true)
    expect(matches('device.type == thermostat', setTemp)).toBe(true)
    expect(matches('device.room == office', setTemp)).toBe(true)
    expect(matches(`device.name == 'Office Thermostat'`, setTemp)).toBe(true)
    expect(matches('device.type == tv', setTemp)).toBe(false)
    expect(matches('device.type != tv', setTemp)).toBe(true)
    expect(matches('action == set and property == temperature', setTemp)).toBe(
      true,
    )
    expect(
      matches('action == increment', {
        kind: 'increment_property',
        device: tv,
        property: 'volume',
        value: { kind: 'number', value: 5 },
      }),
    ).toBe(true)
    expect(
      matches('action == read', {
        kind: 'read_property',
        device: tv,
        property: 'volume',
      }),
    ).toBe(true)
    const invoke: PlannedAction = {
      kind: 'invoke_action',
      device: tv,
      method: 'reboot',
    }
    expect(matches('action == invoke and method == reboot', invoke)).toBe(true)
    expect(matches('method == reboot', setTemp)).toBe(false)
    expect(matches('device.type in [tv, speaker]', invoke)).toBe(true)
    expect(matches('device.type not in [tv, speaker]', invoke)).toBe(false)
    expect(
      matches(
        'weekday == fri and date == 2026-12-11 and time == 12:00',
        invoke,
      ),
    ).toBe(true)
  })

  it('normalizes power values to on/off and numbers to numbers', () => {
    const off: PlannedAction = {
      kind: 'set_property',
      device: tv,
      property: 'power',
      value: { kind: 'power', value: 'off' },
    }
    expect(matches('value == off', off)).toBe(true)
    expect(matches(`value == 'off'`, off)).toBe(true)
    expect(matches('value == on', off)).toBe(false)
    expect(matches('value > 60', setTemp)).toBe(false)
    expect(matches('value > 20 and value <= 21', setTemp)).toBe(true)
    expect(matches('value == 21', setTemp)).toBe(true)
    // a number is never equal to a string
    expect(matches(`value == '21'`, setTemp)).toBe(false)
    const mode: PlannedAction = {
      kind: 'set_property',
      device: thermostat,
      property: 'mode',
      value: { kind: 'identifier', value: 'heat' },
    }
    expect(matches('value == heat', mode)).toBe(true)
    // ordering a string is false, not an error
    expect(matches('value > 3', mode)).toBe(false)
    const label: PlannedAction = {
      kind: 'set_property',
      device: tv,
      property: 'label',
      value: { kind: 'string', value: 'movie night' },
    }
    expect(matches(`value == 'movie night'`, label)).toBe(true)
  })

  it('treats tags and owners as lists for `x in device.tags`', () => {
    expect(matches('vip in device.tags', setTemp)).toBe(true)
    expect(matches('guest in device.tags', setTemp)).toBe(false)
    expect(matches('guest not in device.tags', setTemp)).toBe(true)
    expect(matches('alice in device.owners', setTemp)).toBe(true)
    const invoke: PlannedAction = {
      kind: 'invoke_action',
      device: tv,
      method: 'reboot',
    }
    expect(matches('vip in device.tags', invoke)).toBe(false)
    expect(matches('alice not in device.owners', invoke)).toBe(true)
  })

  it('makes every comparison on an absent variable false, including !=', () => {
    const read: PlannedAction = {
      kind: 'read_property',
      device: tv,
      property: 'volume',
    }
    expect(matches('value != 3', read)).toBe(false)
    expect(matches('value == 3', read)).toBe(false)
    expect(matches('value in [1, 2]', read)).toBe(false)
    expect(matches('value not in [1, 2]', read)).toBe(false)
    expect(matches('value between 1 and 5', read)).toBe(false)
    expect(matches('not (value == 3)', read)).toBe(true)
    expect(matches('method != reboot', read)).toBe(false)
    expect(
      matches('property != volume', {
        kind: 'invoke_action',
        device: tv,
        method: 'reboot',
      }),
    ).toBe(false)
    expect(
      matches('args.speed != 3', {
        kind: 'invoke_action',
        device: tv,
        method: 'reboot',
      }),
    ).toBe(false)
  })

  it('wraps between past midnight', () => {
    const night = 'time between 22:00 and 07:00'
    const at = (hhmm: string) =>
      matches(night, setTemp, clockAt(`2026-12-11T${hhmm}:00Z`))
    expect(at('23:30')).toBe(true)
    expect(at('22:00')).toBe(true)
    expect(at('00:15')).toBe(true)
    expect(at('06:59')).toBe(true)
    expect(at('07:00')).toBe(false)
    expect(at('21:59')).toBe(false)
    const day = 'time between 08:00 and 18:00'
    expect(matches(day, setTemp, clockAt('2026-12-11T08:00:00Z'))).toBe(true)
    expect(matches(day, setTemp, clockAt('2026-12-11T18:00:00Z'))).toBe(false)
  })

  it('compares numbers and dates inclusively with between', () => {
    expect(matches('value between 18 and 21', setTemp)).toBe(true)
    expect(matches('value between 21 and 25', setTemp)).toBe(true)
    expect(matches('value between 22 and 25', setTemp)).toBe(false)
    expect(matches('date between 2026-12-11 and 2026-12-24', setTemp)).toBe(
      true,
    )
    expect(matches('date between 2026-12-01 and 2026-12-11', setTemp)).toBe(
      true,
    )
    expect(matches('date between 2026-12-12 and 2026-12-24', setTemp)).toBe(
      false,
    )
    expect(matches('date < 2027-01-01 and date >= 2026-12-11', setTemp)).toBe(
      true,
    )
  })

  it('reads args of an invoke action', () => {
    const invoke: PlannedAction = {
      kind: 'invoke_action',
      device: tv,
      method: 'play',
      args: {
        volume: { kind: 'number', value: 40 },
        source: { kind: 'identifier', value: 'hdmi1' },
        power: { kind: 'power', value: 'on' },
      },
    }
    expect(matches('args.volume > 30', invoke)).toBe(true)
    expect(matches('args.source == hdmi1', invoke)).toBe(true)
    expect(matches('args.power == on', invoke)).toBe(true)
    expect(matches('args.missing == 1', invoke)).toBe(false)
    expect(matches('args.missing != 1', invoke)).toBe(false)
  })
})
