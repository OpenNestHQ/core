import { describe, expect, it } from 'vitest'
import {
  HA_APPROVAL_CONFIG_SCHEMA,
  parseHomeAssistantApprovalConfig,
} from './config.js'

describe('parseHomeAssistantApprovalConfig', () => {
  it.each([undefined, null, {}])('gives the defaults for %s', raw => {
    expect(parseHomeAssistantApprovalConfig(raw)).toEqual({
      approvers: {},
      codeTtlSeconds: 300,
      mode: 'code',
    })
  })

  it('reads every key', () => {
    expect(
      parseHomeAssistantApprovalConfig({
        approvers: {
          alice: 'notify.mobile_app_alice',
          bob: 'notify.family_2',
        },
        codeTtlSeconds: 90,
        mode: 'actionable',
      }),
    ).toEqual({
      approvers: {
        alice: 'notify.mobile_app_alice',
        bob: 'notify.family_2',
      },
      codeTtlSeconds: 90,
      mode: 'actionable',
    })
  })

  it('keeps the lifetime above one hour: the channel caps it', () => {
    expect(
      parseHomeAssistantApprovalConfig({ codeTtlSeconds: 7200 }).codeTtlSeconds,
    ).toBe(7200)
  })

  it('keeps approvers named like Object properties as own keys', () => {
    const { approvers } = parseHomeAssistantApprovalConfig(
      JSON.parse(
        '{"approvers":{"__proto__":"notify.a","constructor":"notify.b"}}',
      ),
    )

    expect(Object.keys(approvers).sort()).toEqual(['__proto__', 'constructor'])
    expect(Object.hasOwn(approvers, '__proto__')).toBe(true)
  })

  it.each([
    [
      'a section that is not an object',
      ['notify.a'],
      'approval.channels.homeassistant: expected an object',
    ],
    [
      'an unknown key',
      { notify: {} },
      'approval.channels.homeassistant.notify: unknown key',
    ],
    [
      'approvers that are not a map',
      { approvers: ['notify.a'] },
      'approval.channels.homeassistant.approvers: expected a map of approver names to notify services',
    ],
    [
      'a service of another domain',
      { approvers: { alice: 'light.kitchen' } },
      'approval.channels.homeassistant.approvers.alice: expected a notify service such as notify.mobile_app_phone',
    ],
    [
      'a service with capitals',
      { approvers: { alice: 'notify.Mobile' } },
      'approval.channels.homeassistant.approvers.alice: expected a notify service',
    ],
    [
      'a service that is not a string',
      { approvers: { alice: 42 } },
      'approval.channels.homeassistant.approvers.alice: expected a notify service',
    ],
    [
      'a lifetime of zero',
      { codeTtlSeconds: 0 },
      'approval.channels.homeassistant.codeTtlSeconds: expected a positive integer',
    ],
    [
      'a fractional lifetime',
      { codeTtlSeconds: 1.5 },
      'approval.channels.homeassistant.codeTtlSeconds: expected a positive integer',
    ],
    [
      'a lifetime given as a string',
      { codeTtlSeconds: '300' },
      'approval.channels.homeassistant.codeTtlSeconds: expected a positive integer',
    ],
    [
      'the push mode',
      { mode: 'push' },
      'approval.channels.homeassistant.mode: expected one of code, actionable',
    ],
  ])('rejects %s, with its path', (_, raw, message) => {
    expect(() => parseHomeAssistantApprovalConfig(raw)).toThrow(message)
  })

  it('never quotes the rejected value', () => {
    expect(() =>
      parseHomeAssistantApprovalConfig({
        approvers: { alice: 'notify.Secret_Service' },
      }),
    ).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining('Secret_Service'),
      }),
    )
  })
})

describe('HA_APPROVAL_CONFIG_SCHEMA', () => {
  it('describes the keys the parser accepts', () => {
    expect(Object.keys(HA_APPROVAL_CONFIG_SCHEMA.properties).sort()).toEqual([
      'approvers',
      'codeTtlSeconds',
      'mode',
    ])
    expect(HA_APPROVAL_CONFIG_SCHEMA.additionalProperties).toBe(false)
    expect(HA_APPROVAL_CONFIG_SCHEMA.properties.mode.enum).toEqual([
      'code',
      'actionable',
    ])
  })
})
