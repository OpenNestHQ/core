import { describe, it, expect } from 'vitest'
import { MockDriver } from '@opennest/devices'
import {
  ASSURANCE_LEVELS,
  compareAssurance,
  isAssuranceLevel,
  strongestLevel,
  toSubjectAction,
} from '../index.js'
import type { Device } from '../index.js'

function makeDevice(extra: Partial<Device> = {}): Device {
  return {
    id: 'door_entrance',
    type: 'door',
    room: 'entrance',
    name: 'Front Door',
    driver: new MockDriver(),
    driverConfig: {},
    ...extra,
  }
}

describe('assurance levels', () => {
  it('lists the levels from weakest to strongest', () => {
    expect(ASSURANCE_LEVELS).toEqual([
      'client_elicitation',
      'out_of_band_code',
      'device_signature',
    ])
  })

  it('compares two levels', () => {
    expect(
      compareAssurance('client_elicitation', 'out_of_band_code'),
    ).toBeLessThan(0)
    expect(
      compareAssurance('device_signature', 'out_of_band_code'),
    ).toBeGreaterThan(0)
    expect(compareAssurance('out_of_band_code', 'out_of_band_code')).toBe(0)
  })

  it('picks the strongest level', () => {
    expect(
      strongestLevel([
        'client_elicitation',
        'device_signature',
        'out_of_band_code',
      ]),
    ).toBe('device_signature')
  })

  it('throws on an empty list', () => {
    expect(() => strongestLevel([])).toThrow(/at least one assurance level/)
  })

  it('recognizes assurance levels', () => {
    expect(isAssuranceLevel('out_of_band_code')).toBe(true)
    expect(isAssuranceLevel('none')).toBe(false)
    expect(isAssuranceLevel(undefined)).toBe(false)
  })
})

describe('toSubjectAction', () => {
  it('describes an invoked action and its arguments', () => {
    const subject = toSubjectAction({
      kind: 'invoke_action',
      device: makeDevice({ owners: ['alice'] }),
      method: 'unlock',
      args: { code: { kind: 'string', value: '1' } },
    })

    expect(subject).toEqual({
      deviceId: 'door_entrance',
      deviceName: 'Front Door',
      deviceType: 'door',
      room: 'entrance',
      owners: ['alice'],
      operation: 'invoke_action',
      name: 'unlock',
      args: { code: '"1"' },
    })
  })

  it('describes the value of a property write', () => {
    const subject = toSubjectAction({
      kind: 'set_property',
      device: makeDevice(),
      property: 'locked',
      value: { kind: 'power', value: 'off' },
    })

    expect(subject.operation).toBe('set_property')
    expect(subject.name).toBe('locked')
    expect(subject.value).toBe('off')
    expect(subject).not.toHaveProperty('args')
  })

  it('describes the amount of an increment', () => {
    const subject = toSubjectAction({
      kind: 'increment_property',
      device: makeDevice(),
      property: 'volume',
      value: { kind: 'number', value: 5 },
    })

    expect(subject.operation).toBe('increment_property')
    expect(subject.value).toBe('5')
  })

  it('has neither value nor args for a read', () => {
    const subject = toSubjectAction({
      kind: 'read_property',
      device: makeDevice(),
      property: 'locked',
    })

    expect(subject.name).toBe('locked')
    expect(subject).not.toHaveProperty('value')
    expect(subject).not.toHaveProperty('args')
  })

  it('gives an empty owner list to a device without owners', () => {
    const subject = toSubjectAction({
      kind: 'invoke_action',
      device: makeDevice(),
      method: 'unlock',
    })

    expect(subject.owners).toEqual([])
    expect(subject).not.toHaveProperty('args')
  })

  it('copies the owner list', () => {
    const device = makeDevice({ owners: ['alice'] })
    const subject = toSubjectAction({
      kind: 'invoke_action',
      device,
      method: 'unlock',
    })

    subject.owners.push('bob')

    expect(device.owners).toEqual(['alice'])
  })
})
