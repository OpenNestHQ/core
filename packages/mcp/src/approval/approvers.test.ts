import { describe, expect, it } from 'vitest'
import type { ApprovalRequirement, ApprovalSubjectAction } from '@opennest/vm'
import { resolveApprovers } from './approvers.js'

function action(id: string, owners: string[]): ApprovalSubjectAction {
  return {
    deviceId: id,
    deviceName: id,
    deviceType: 'lock',
    room: 'entrance',
    owners,
    operation: 'invoke_action',
    name: 'unlock',
  }
}

function actions(
  list: ApprovalSubjectAction[],
  route?: ApprovalRequirement['route'],
): ApprovalRequirement {
  return {
    level: 'out_of_band_code',
    subject: { kind: 'actions', actions: list },
    ...(route === undefined ? {} : { route }),
  }
}

function question(route?: ApprovalRequirement['route']): ApprovalRequirement {
  return {
    level: 'out_of_band_code',
    subject: {
      kind: 'question',
      key: 'pin',
      type: 'text_input',
      message: 'PIN?',
    },
    ...(route === undefined ? {} : { route }),
  }
}

describe('resolveApprovers', () => {
  it('takes the approvers of the route first', () => {
    const requirement = actions([action('lock_1', ['alice'])], {
      approvers: ['carol', 'dave'],
    })
    expect(resolveApprovers(requirement, ['bob'])).toEqual(['carol', 'dave'])
  })

  it('takes the owners of the device', () => {
    const requirement = actions([action('lock_1', ['alice', 'bob'])])
    expect(resolveApprovers(requirement, ['carol'])).toEqual(['alice', 'bob'])
  })

  it('takes the default approvers for a device without owners', () => {
    const requirement = actions([action('lock_1', [])])
    expect(resolveApprovers(requirement, ['carol'])).toEqual(['carol'])
  })

  it('never falls back to the default approvers for an owned device', () => {
    const requirement = actions([action('lock_1', ['alice'])])
    expect(resolveApprovers(requirement, ['alice', 'carol'])).toEqual(['alice'])
  })

  it('keeps the approvers common to every action of a batch', () => {
    const requirement = actions([
      action('lock_1', ['alice', 'bob']),
      action('lock_2', ['bob', 'carol']),
      action('lock_3', []),
    ])
    expect(resolveApprovers(requirement, ['bob', 'dave'])).toEqual(['bob'])
  })

  it('gives nobody for a batch with no common approver', () => {
    const requirement = actions([
      action('lock_1', ['alice']),
      action('lock_2', ['bob']),
    ])
    expect(resolveApprovers(requirement, [])).toEqual([])
  })

  it('lists each approver once', () => {
    const requirement = actions([action('lock_1', ['alice', 'alice'])])
    expect(resolveApprovers(requirement, [])).toEqual(['alice'])
  })

  it('asks a question of the route approvers, else of the defaults', () => {
    expect(
      resolveApprovers(question({ approvers: ['bob'] }), ['carol']),
    ).toEqual(['bob'])
    expect(resolveApprovers(question(), ['carol'])).toEqual(['carol'])
    expect(resolveApprovers(question(), [])).toEqual([])
  })
})
