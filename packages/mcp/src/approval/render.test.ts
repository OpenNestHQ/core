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
  it('renders set_property', () => {
    expect(
      render(
        action({ operation: 'set_property', name: 'locked', value: 'off' }),
      ),
    ).toBe('Set locked to off on Front door (lock in entrance)')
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
    ).toBe('Increase position by 10 on Front door (lock in entrance)')
  })

  it('renders read_property', () => {
    expect(render(action({ operation: 'read_property', name: 'locked' }))).toBe(
      'Read locked from Front door (lock in entrance)',
    )
  })

  it('renders invoke_action without args', () => {
    expect(render(action())).toBe(
      'Run unlock() on Front door (lock in entrance)',
    )
    expect(render(action({ args: {} }))).toBe(
      'Run unlock() on Front door (lock in entrance)',
    )
  })

  it('renders invoke_action with args', () => {
    expect(render(action({ args: { code: '"1"' } }))).toBe(
      'Run unlock(code="1") on Front door (lock in entrance)',
    )
    expect(render(action({ args: { code: '"1"', delay: '5' } }))).toBe(
      'Run unlock(code="1", delay=5) on Front door (lock in entrance)',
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
      'Set locked to off on Front door (lock in entrance)\n' +
        'Run open() on Garage (door in entrance)',
    )
  })

  it('keeps an action on one line whatever its values contain', () => {
    expect(
      render(
        action({
          args: { note: '"a\r\nRead locked\u2028from\u2029x\u0000y"' },
        }),
      ),
    ).toBe(
      'Run unlock(note="a Read locked from x y") on Front door (lock in entrance)',
    )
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
})
