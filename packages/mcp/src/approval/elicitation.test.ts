import { describe, expect, it } from 'vitest'
import type { UserInteraction } from '@opennest/sdk'
import { toElicitationForm } from './elicitation.js'

describe('toElicitationForm', () => {
  it('asks to approve a whole batch of actions at once', () => {
    const interaction: UserInteraction = {
      id: 'approval_1',
      type: 'confirmation',
      message: 'Unlock 2 doors?',
      approval: {
        level: 'client_elicitation',
        subject: {
          kind: 'actions',
          actions: [
            {
              deviceId: 'lock_entrance',
              deviceName: 'Front Door',
              deviceType: 'lock',
              room: 'entrance',
              owners: [],
              operation: 'set_property',
              name: 'locked',
              value: 'false',
            },
            {
              deviceId: 'lock_kitchen',
              deviceName: 'Back Door',
              deviceType: 'lock',
              room: 'kitchen',
              owners: [],
              operation: 'invoke_action',
              name: 'unlock',
              args: { code: 'none' },
            },
          ],
        },
      },
    }

    expect(toElicitationForm(interaction)).toStrictEqual({
      message:
        'Set locked to false on Front Door (lock in entrance)\nRun unlock(code=none) on Back Door (lock in kitchen)',
      requestedSchema: {
        type: 'object',
        properties: { approve: { type: 'boolean', title: 'Approve' } },
        required: ['approve'],
      },
    })
  })

  it('asks for a bounded number', () => {
    const interaction: UserInteraction = {
      id: 'ask_1',
      type: 'number_input',
      message: 'Target temperature?',
      min: 10,
      max: 30,
      approval: {
        level: 'client_elicitation',
        subject: {
          kind: 'question',
          key: 'temperature',
          type: 'number_input',
          message: 'Target temperature?',
          min: 10,
          max: 30,
        },
      },
    }

    expect(toElicitationForm(interaction)).toStrictEqual({
      message: 'Target temperature?',
      requestedSchema: {
        type: 'object',
        properties: { value: { type: 'number', minimum: 10, maximum: 30 } },
        required: ['value'],
      },
    })
  })

  it('asks for a choice among titled options', () => {
    const interaction: UserInteraction = {
      id: 'ask_2',
      type: 'choice',
      message: 'Which scene?',
      options: [
        { value: 'movie', label: 'Movie night' },
        { value: 'read', label: 'Reading' },
      ],
      approval: {
        level: 'client_elicitation',
        subject: {
          kind: 'question',
          key: 'scene',
          type: 'choice',
          message: 'Which scene?',
          options: [
            { value: 'movie', label: 'Movie night' },
            { value: 'read', label: 'Reading' },
          ],
        },
      },
    }

    expect(toElicitationForm(interaction)).toStrictEqual({
      message: 'Which scene?',
      requestedSchema: {
        type: 'object',
        properties: {
          value: {
            type: 'string',
            oneOf: [
              { const: 'movie', title: 'Movie night' },
              { const: 'read', title: 'Reading' },
            ],
          },
        },
        required: ['value'],
      },
    })
  })

  it('asks for free text', () => {
    const interaction: UserInteraction = {
      id: 'ask_3',
      type: 'text_input',
      message: 'Name of the guest?',
    }

    expect(toElicitationForm(interaction)).toStrictEqual({
      message: 'Name of the guest?',
      requestedSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
    })
  })

  it('refuses interactions it cannot render', () => {
    expect(() =>
      toElicitationForm({
        id: 'sel_1',
        type: 'device_selection',
        message: 'Which TV?',
        devices: [],
      }),
    ).toThrow(TypeError)
  })
})
