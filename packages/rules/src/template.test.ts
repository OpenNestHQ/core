import { describe, it, expect } from 'vitest'
import { MockDriver } from '@opennest/devices'
import type { Device, PlannedAction } from '@opennest/vm'
import { compileTemplate, renderTemplate } from './template.js'

const tv: Device = {
  id: 'tv_living_room',
  type: 'tv',
  room: 'living_room',
  name: 'Living Room TV',
  driver: new MockDriver(),
  driverConfig: {},
}

const render = (source: string, action: PlannedAction) =>
  renderTemplate(compileTemplate(source), action)

describe('templates', () => {
  it('renders each placeholder', () => {
    const set: PlannedAction = {
      kind: 'set_property',
      device: tv,
      property: 'volume',
      value: { kind: 'number', value: 80 },
    }
    expect(
      render('{device} | {room} | {type} | {property} | {value}', set),
    ).toBe('Living Room TV | living_room | tv | volume | 80')
    expect(
      render('{value}', {
        kind: 'set_property',
        device: tv,
        property: 'power',
        value: { kind: 'power', value: 'off' },
      }),
    ).toBe('off')
    expect(
      render('{value}', {
        kind: 'set_property',
        device: tv,
        property: 'input',
        value: { kind: 'string', value: 'hdmi1' },
      }),
    ).toBe('hdmi1')
    expect(
      render('{property} += {value}', {
        kind: 'increment_property',
        device: tv,
        property: 'volume',
        value: { kind: 'number', value: 5 },
      }),
    ).toBe('volume += 5')
    const invoke: PlannedAction = {
      kind: 'invoke_action',
      device: tv,
      method: 'reboot',
    }
    expect(render('{method} on {device}', invoke)).toBe(
      'reboot on Living Room TV',
    )
    // Placeholders with no value for this action render as empty text.
    expect(render('[{property}][{value}]', invoke)).toBe('[][]')
    expect(
      render('[{method}]', {
        kind: 'read_property',
        device: tv,
        property: 'volume',
      }),
    ).toBe('[]')
  })

  it('keeps plain text and lone braces', () => {
    expect(render('No placeholder', invokeOn(tv))).toBe('No placeholder')
    expect(render('a { b', invokeOn(tv))).toBe('a { b')
    expect(render('} {device}', invokeOn(tv))).toBe('} Living Room TV')
  })

  it('rejects an unknown placeholder', () => {
    expect(() => compileTemplate('Hello {user}')).toThrow(
      /Unknown placeholder "\{user\}"/,
    )
    expect(() => compileTemplate('{}')).toThrow(/Unknown placeholder/)
  })
})

function invokeOn(device: Device): PlannedAction {
  return { kind: 'invoke_action', device, method: 'reboot' }
}
