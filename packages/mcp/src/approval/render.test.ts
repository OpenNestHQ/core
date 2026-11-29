import { describe, it, expect } from 'vitest'
import type { ApprovalSubjectAction } from '@opennest/vm'
import { renderSubject } from './render.js'

function action(
  overrides: Partial<ApprovalSubjectAction> = {},
): ApprovalSubjectAction {
  return {
    deviceId: 'front_door',
    deviceName: 'Front door',
    deviceType: 'lock',
    room: 'entrance',
    owners: [],
    operation: 'invoke_action',
    name: 'unlock',
    ...overrides,
  }
}

function render(...actions: ApprovalSubjectAction[]): string {
  return renderSubject({ kind: 'actions', actions })
}

describe('renderSubject', () => {
  it('renders set_property with the target first and a quoted value', () => {
    expect(
      render(
        action({ operation: 'set_property', name: 'locked', value: 'off' }),
      ),
    ).toBe('Front door (lock in entrance): set locked to "off"')
  })

  it('renders increment_property', () => {
    expect(
      render(
        action({
          operation: 'increment_property',
          name: 'position',
          value: '10',
        }),
      ),
    ).toBe('Front door (lock in entrance): increase position by "10"')
  })

  it('renders read_property', () => {
    expect(render(action({ operation: 'read_property', name: 'locked' }))).toBe(
      'Front door (lock in entrance): read locked',
    )
  })

  it('renders invoke_action without args', () => {
    expect(render(action())).toBe('Front door (lock in entrance): run unlock()')
    expect(render(action({ args: {} }))).toBe(
      'Front door (lock in entrance): run unlock()',
    )
  })

  it('renders invoke_action with quoted args', () => {
    expect(render(action({ args: { code: '"1"' } }))).toBe(
      'Front door (lock in entrance): run unlock(code="1")',
    )
    expect(render(action({ args: { code: '"1"', delay: '5' } }))).toBe(
      'Front door (lock in entrance): run unlock(code="1", delay="5")',
    )
  })

  it('escapes quotes inside string values', () => {
    expect(render(action({ args: { note: '"a", other="b"' } }))).toBe(
      'Front door (lock in entrance): run unlock(note="a\\", other=\\"b")',
    )
  })

  it('caps each value at 40 characters', () => {
    const long = 'x'.repeat(60)
    expect(
      render(
        action({
          operation: 'set_property',
          name: 'label',
          value: `"${long}"`,
        }),
      ),
    ).toBe(`Front door (lock in entrance): set label to "${'x'.repeat(40)}…"`)
    expect(render(action({ args: { a: `"${long}"`, b: long } }))).toBe(
      `Front door (lock in entrance): run unlock(a="${'x'.repeat(40)}…", b="${'x'.repeat(40)}…")`,
    )
  })

  it('does not cap a value of exactly 40 characters', () => {
    const exact = 'y'.repeat(40)
    expect(render(action({ args: { a: `"${exact}"` } }))).toBe(
      `Front door (lock in entrance): run unlock(a="${exact}")`,
    )
  })

  it('renders a batch with one line per action', () => {
    expect(
      render(
        action({ operation: 'set_property', name: 'locked', value: 'off' }),
        action({
          deviceId: 'garage',
          deviceName: 'Garage',
          deviceType: 'door',
          name: 'open',
        }),
      ),
    ).toBe(
      'Front door (lock in entrance): set locked to "off"\n' +
        'Garage (door in entrance): run open()',
    )
  })

  it('keeps an action on one line whatever its values contain', () => {
    expect(
      render(
        action({
          args: { note: '"a\r\nRead\u2028b\u2029x\u0000y"' },
        }),
      ),
    ).toBe('Front door (lock in entrance): run unlock(note="a Read b x y")')
  })

  it('strips format and bidi control characters from every field', () => {
    expect(
      render(
        action({
          deviceName: 'Front\u202e door\u200b',
          deviceType: 'lo\u2066ck',
          room: 'en\u061ctrance\n',
          name: 'un\u200flock',
          args: { 'co\u202ade': '"\u202e1\u2069"' },
        }),
      ),
    ).toBe('Front door (lock in entrance): run unlock(code="1")')
  })

  it('renders a question as its message', () => {
    expect(
      renderSubject({
        kind: 'question',
        key: 'alarm_code',
        type: 'text_input',
        message: 'Enter the alarm code',
      }),
    ).toBe('Enter the alarm code')
  })

  it('strips control characters from a question message', () => {
    expect(
      renderSubject({
        kind: 'question',
        key: 'alarm_code',
        type: 'text_input',
        message: 'Enter\u202e the\nalarm code',
      }),
    ).toBe('Enter the alarm code')
  })
})
