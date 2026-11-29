import { describe, it, expect } from 'vitest'
import { MockDriver } from '@opennest/devices'
import type { Device, PlannedAction } from '@opennest/vm'
import { ApprovalConfigError, levelFor, parseApprovalConfig } from './policy.js'

function device(id: string, type: string, room = 'entrance'): Device {
  return {
    id,
    type,
    room,
    name: id,
    driver: new MockDriver(),
    driverConfig: {},
  }
}

const lock = device('front_door', 'lock')
const alarm = device('house_alarm', 'alarm')
const bedroomLight = device('bedroom_light', 'light', 'bedroom')

const off = { kind: 'identifier', value: 'off' } as const

function setProperty(target: Device, property = 'power'): PlannedAction {
  return { kind: 'set_property', device: target, property, value: off }
}

function increment(target: Device, property = 'level'): PlannedAction {
  return {
    kind: 'increment_property',
    device: target,
    property,
    value: { kind: 'number', value: 1 },
  }
}

function read(target: Device, property = 'locked'): PlannedAction {
  return { kind: 'read_property', device: target, property }
}

function invoke(target: Device, method: string): PlannedAction {
  return { kind: 'invoke_action', device: target, method }
}

function errorFor(raw: unknown): ApprovalConfigError {
  try {
    parseApprovalConfig(raw)
  } catch (error) {
    if (error instanceof ApprovalConfigError) return error
    throw error
  }
  throw new Error('expected parseApprovalConfig to throw')
}

describe('parseApprovalConfig', () => {
  it('gives the defaults without a section', () => {
    expect(parseApprovalConfig(undefined)).toEqual({
      defaults: true,
      rules: [],
      inlineWaitSeconds: 20,
    })
  })

  it('gives the defaults for an empty section', () => {
    expect(parseApprovalConfig({})).toEqual(parseApprovalConfig(undefined))
  })

  it('parses a full section', () => {
    const config = parseApprovalConfig({
      defaults: false,
      inlineWaitSeconds: 5,
      rules: [
        {
          match: { type: 'light', room: 'bedroom' },
          level: 'client_elicitation',
        },
        { match: { device: 'front_door', action: 'unlock' }, level: 'none' },
      ],
      homeassistant: {
        mode: 'actionable',
        codeTtlSeconds: 60,
        notify: {
          default: 'notify.mobile_app_phone',
          owners: { alice: 'notify.mobile_app_alice' },
        },
      },
    })

    expect(config).toEqual({
      defaults: false,
      inlineWaitSeconds: 5,
      rules: [
        {
          match: { type: 'light', room: 'bedroom' },
          level: 'client_elicitation',
        },
        { match: { device: 'front_door', action: 'unlock' }, level: 'none' },
      ],
      homeassistant: {
        mode: 'actionable',
        codeTtlSeconds: 60,
        notify: {
          default: 'notify.mobile_app_phone',
          owners: { alice: 'notify.mobile_app_alice' },
        },
      },
    })
  })

  it('fills the Home Assistant defaults', () => {
    const config = parseApprovalConfig({ homeassistant: { notify: {} } })

    expect(config.homeassistant).toEqual({
      mode: 'code',
      codeTtlSeconds: 300,
      notify: { owners: {} },
    })
  })

  it('a rule without level means client_elicitation', () => {
    const config = parseApprovalConfig({
      rules: [{ match: { type: 'light' } }],
    })

    expect(config.rules[0]).toEqual({ match: { type: 'light' } })
    expect(levelFor(config, setProperty(bedroomLight))).toBe(
      'client_elicitation',
    )
  })

  describe('rejects bad config', () => {
    it.each([
      [{ rules: [{ match: {}, level: 'max' }] }, 'approval.rules[0].level'],
      [
        { homeassistant: { notify: { default: 'mobile_app' } } },
        'approval.homeassistant.notify.default',
      ],
      [
        { homeassistant: { notify: { default: 'notify.' } } },
        'approval.homeassistant.notify.default',
      ],
      [
        { homeassistant: { notify: { default: 'notify.a/../b' } } },
        'approval.homeassistant.notify.default',
      ],
      [
        { homeassistant: { notify: { owners: { alice: 'light.turn_on' } } } },
        'approval.homeassistant.notify.owners.alice',
      ],
      [{ foo: true }, 'approval.foo'],
      [null, 'approval'],
      [[], 'approval'],
      ['on', 'approval'],
      [{ defaults: 'yes' }, 'approval.defaults'],
      [{ inlineWaitSeconds: -1 }, 'approval.inlineWaitSeconds'],
      [{ inlineWaitSeconds: '20' }, 'approval.inlineWaitSeconds'],
      [{ inlineWaitSeconds: Infinity }, 'approval.inlineWaitSeconds'],
      [{ rules: {} }, 'approval.rules'],
      [{ rules: [null] }, 'approval.rules[0]'],
      [{ rules: [{ level: 'none' }] }, 'approval.rules[0].match'],
      [{ rules: [{ match: {}, levle: 'none' }] }, 'approval.rules[0].levle'],
      [{ rules: [{ match: { typ: 'light' } }] }, 'approval.rules[0].match.typ'],
      [{ rules: [{ match: { room: 2 } }] }, 'approval.rules[0].match.room'],
      [{ rules: [{ match: {} }, { match: 1 }] }, 'approval.rules[1].match'],
      [{ homeassistant: {} }, 'approval.homeassistant.notify'],
      [
        { homeassistant: { notify: {}, url: 'http://ha' } },
        'approval.homeassistant.url',
      ],
      [
        { homeassistant: { notify: {}, mode: 'push' } },
        'approval.homeassistant.mode',
      ],
      [
        { homeassistant: { notify: {}, codeTtlSeconds: 0 } },
        'approval.homeassistant.codeTtlSeconds',
      ],
      [
        { homeassistant: { notify: {}, codeTtlSeconds: 1.5 } },
        'approval.homeassistant.codeTtlSeconds',
      ],
      [
        { homeassistant: { notify: { fallback: 'notify.x' } } },
        'approval.homeassistant.notify.fallback',
      ],
    ])('%j names %s', (raw, path) => {
      expect(errorFor(raw).message.startsWith(`${path}: `)).toBe(true)
    })
  })
})

describe('levelFor', () => {
  const defaults = parseApprovalConfig(undefined)

  it('applies defaults without a section', () => {
    expect(levelFor(defaults, setProperty(lock, 'locked'))).toBe(
      'out_of_band_code',
    )
  })

  it.each(['lock', 'door', 'garage_door', 'alarm', 'alarm_panel'])(
    'guards every kind of write on a %s',
    type => {
      const target = device('sensitive', type)

      for (const action of [
        setProperty(target),
        increment(target),
        invoke(target, 'open'),
      ]) {
        expect(levelFor(defaults, action)).toBe('out_of_band_code')
      }
    },
  )

  it('leaves other device types alone', () => {
    expect(levelFor(defaults, setProperty(bedroomLight))).toBe(false)
    expect(levelFor(defaults, invoke(bedroomLight, 'toggle'))).toBe(false)
  })

  it('exempts securing actions', () => {
    expect(levelFor(defaults, invoke(lock, 'lock'))).toBe(false)
    expect(levelFor(defaults, invoke(lock, 'close'))).toBe(false)
    expect(levelFor(defaults, invoke(alarm, 'arm_away'))).toBe(false)
    expect(levelFor(defaults, invoke(lock, 'unlock'))).toBe('out_of_band_code')
    expect(levelFor(defaults, invoke(alarm, 'disarm'))).toBe('out_of_band_code')
  })

  it('does not exempt a property write named like a securing action', () => {
    expect(levelFor(defaults, setProperty(lock, 'lock'))).toBe(
      'out_of_band_code',
    )
  })

  it('never guards reads', () => {
    expect(levelFor(defaults, read(lock))).toBe(false)

    const strict = parseApprovalConfig({
      rules: [{ match: {}, level: 'device_signature' }],
    })
    expect(levelFor(strict, read(lock))).toBe(false)
  })

  it('first matching rule wins', () => {
    const config = parseApprovalConfig({
      rules: [
        { match: { device: 'front_door' }, level: 'none' },
        { match: { type: 'lock' }, level: 'device_signature' },
      ],
    })

    expect(levelFor(config, setProperty(lock, 'locked'))).toBe(false)
    expect(levelFor(config, setProperty(device('back_door', 'lock')))).toBe(
      'device_signature',
    )
  })

  it('applies a rule to a securing action', () => {
    const config = parseApprovalConfig({
      rules: [{ match: { action: 'lock' }, level: 'client_elicitation' }],
    })

    expect(levelFor(config, invoke(lock, 'lock'))).toBe('client_elicitation')
  })

  it('matches the action against the property or the method', () => {
    const config = parseApprovalConfig({
      rules: [{ match: { action: 'power' } }],
    })

    for (const action of [
      setProperty(bedroomLight, 'power'),
      increment(bedroomLight, 'power'),
      invoke(bedroomLight, 'power'),
    ]) {
      expect(levelFor(config, action)).toBe('client_elicitation')
    }
    expect(levelFor(config, setProperty(bedroomLight, 'brightness'))).toBe(
      false,
    )
  })

  it('requires every match field to apply', () => {
    const config = parseApprovalConfig({
      rules: [{ match: { type: 'light', room: 'bedroom' } }],
    })

    expect(levelFor(config, setProperty(bedroomLight))).toBe(
      'client_elicitation',
    )
    expect(
      levelFor(config, setProperty(device('desk', 'light', 'office'))),
    ).toBe(false)
    expect(
      levelFor(config, setProperty(device('bed_fan', 'fan', 'bedroom'))),
    ).toBe(false)
  })

  describe('a rule without level', () => {
    const entrance = parseApprovalConfig({
      rules: [{ match: { room: 'entrance' } }],
    })

    it('never lowers a default', () => {
      expect(levelFor(entrance, setProperty(lock, 'locked'))).toBe(
        'out_of_band_code',
      )
    })

    it('gives client_elicitation to an action without a default', () => {
      const light = device('porch_light', 'light')

      expect(levelFor(entrance, setProperty(light))).toBe('client_elicitation')
      expect(levelFor(entrance, invoke(lock, 'lock'))).toBe(
        'client_elicitation',
      )
    })

    it('gives client_elicitation when the defaults are off', () => {
      const config = parseApprovalConfig({
        defaults: false,
        rules: [{ match: { room: 'entrance' } }],
      })

      expect(levelFor(config, setProperty(lock, 'locked'))).toBe(
        'client_elicitation',
      )
    })

    it('still wins over a later rule', () => {
      const config = parseApprovalConfig({
        rules: [
          { match: { room: 'entrance' } },
          { match: { type: 'lock' }, level: 'none' },
        ],
      })

      expect(levelFor(config, setProperty(lock, 'locked'))).toBe(
        'out_of_band_code',
      )
    })
  })

  it('an explicit level lowers a default', () => {
    const config = parseApprovalConfig({
      rules: [{ match: { room: 'entrance' }, level: 'client_elicitation' }],
    })

    expect(levelFor(config, setProperty(lock, 'locked'))).toBe(
      'client_elicitation',
    )
  })

  it('defaults can be turned off', () => {
    const config = parseApprovalConfig({ defaults: false })

    expect(levelFor(config, setProperty(lock, 'locked'))).toBe(false)
  })
})
