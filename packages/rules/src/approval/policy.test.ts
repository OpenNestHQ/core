import { describe, it, expect } from 'vitest'
import { parseHomeDSL } from '@opennest/lang-core'
import { MockDriver } from '@opennest/devices'
import { executeCommand, createSession } from '@opennest/vm'
import type { Device, PlannedAction } from '@opennest/vm'
import { parseRules, RulesConfigError } from '../index.js'
import type { ApprovalChannelInfo, RulesOptions } from '../index.js'

const channels: ApprovalChannelInfo[] = [
  {
    name: 'homeassistant',
    level: 'out_of_band_code',
    answerPath: 'relayed',
    approvers: ['alice', 'bob'],
  },
  {
    name: 'buttons',
    level: 'out_of_band_code',
    answerPath: 'direct',
    approvers: ['carol'],
  },
  {
    name: 'elicitation',
    level: 'client_elicitation',
    answerPath: 'relayed',
    approvers: [],
  },
]

const options: RulesOptions = {
  timezone: 'UTC',
  now: () => new Date('2026-12-14T12:00:00Z'),
  approval: { channels },
}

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
const shedLock = device('shed_lock', 'lock', 'garden')
const light = device('bedroom_light', 'light', 'bedroom')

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

function needOf(section: unknown) {
  const { approvalNeed } = parseRules(section, options)
  if (!approvalNeed) throw new Error('expected approvalNeed')
  return approvalNeed
}

function failure(section: unknown, opts: RulesOptions = options) {
  try {
    parseRules(section, opts)
  } catch (error) {
    expect(error).toBeInstanceOf(RulesConfigError)
    return error as RulesConfigError
  }
  throw new Error('expected parseRules to throw')
}

describe('use: approve', () => {
  it('requires a level', () => {
    const error = failure([
      { use: 'block', config: { reason: 'x' } },
      { use: 'approve', when: 'device.type == lock' },
    ])
    expect(error.path).toBe('middlewares[1].level')
    expect(error.message).toBe('middlewares[1].level: is required')
  })

  it.each([
    [{ use: 'approve', level: 'max' }, 'middlewares[0].level'],
    [{ use: 'approve', level: 'none', config: {} }, 'middlewares[0].config'],
    [{ use: 'approve', level: 'none', via: 3 }, 'middlewares[0].via'],
    [{ use: 'approve', level: 'none', via: [] }, 'middlewares[0].via'],
    [
      { use: 'approve', level: 'out_of_band_code', to: [''] },
      'middlewares[0].to[0]',
    ],
    [
      { use: 'approve', level: 'out_of_band_code', to: [] },
      'middlewares[0].to',
    ],
  ])('%j fails at %s', (entry, path) => {
    expect(failure([entry]).path).toBe(path)
  })

  it('gives no approval by default: a lock with no rule needs none', () => {
    const need = needOf([])
    expect(need(invoke(lock, 'unlock'))).toBe(false)
    expect(need(setProperty(lock, 'locked'))).toBe(false)
    expect(parseRules([], options).middleware).toEqual([])
  })

  it('first matching rule wins, with its level as written and its name', () => {
    const need = needOf([
      {
        id: 'locks',
        use: 'approve',
        when: 'device.type == lock',
        level: 'out_of_band_code',
      },
      { use: 'approve', level: 'device_signature' },
    ])
    expect(need(invoke(lock, 'unlock'))).toEqual({
      level: 'out_of_band_code',
      rule: 'rule:locks',
    })
    expect(need(setProperty(light))).toEqual({
      level: 'device_signature',
      rule: 'rule:1:approve',
    })
  })

  it('a level none placed before a broader rule exempts', () => {
    const need = needOf([
      { use: 'approve', when: 'device.id == shed_lock', level: 'none' },
      {
        use: 'approve',
        when: 'device.type == lock',
        level: 'device_signature',
      },
    ])
    expect(need(invoke(shedLock, 'unlock'))).toBe(false)
    expect(need(invoke(lock, 'unlock'))).toMatchObject({
      level: 'device_signature',
    })
  })

  it('never requires approval for reads', () => {
    const need = needOf([{ use: 'approve', level: 'device_signature' }])
    expect(need(read(lock))).toBe(false)
    for (const action of [
      setProperty(lock),
      increment(lock),
      invoke(lock, 'lock'),
    ]) {
      expect(need(action)).toMatchObject({ level: 'device_signature' })
    }
  })

  it('judges a write probed without a value: conditions on value are false', () => {
    const need = needOf([
      { use: 'approve', when: 'value == off', level: 'device_signature' },
      { use: 'approve', when: 'value != off', level: 'device_signature' },
      { use: 'approve', when: 'property == power', level: 'out_of_band_code' },
    ])
    const probe = {
      kind: 'set_property',
      device: lock,
      property: 'power',
    } as unknown as PlannedAction
    expect(need(probe)).toMatchObject({ level: 'out_of_band_code' })
  })

  it('applies an explicit client_elicitation level', () => {
    const need = needOf([
      {
        use: 'approve',
        when: 'device.type == light and device.room == bedroom',
        level: 'client_elicitation',
      },
    ])
    expect(need(setProperty(light))).toMatchObject({
      level: 'client_elicitation',
    })
    expect(need(setProperty(device('desk', 'light', 'office')))).toBe(false)
  })

  it('puts the route on the need', () => {
    const need = needOf([
      {
        id: 'locks',
        use: 'approve',
        level: 'out_of_band_code',
        via: 'homeassistant',
        to: ['alice', 'bob'],
      },
    ])
    expect(need(invoke(lock, 'unlock'))).toEqual({
      level: 'out_of_band_code',
      route: { channels: ['homeassistant'], approvers: ['alice', 'bob'] },
      rule: 'rule:locks',
    })
    expect(
      needOf([
        { id: 'l', use: 'approve', level: 'client_elicitation', to: 'alice' },
      ])(setProperty(light)),
    ).toEqual({
      level: 'client_elicitation',
      route: { approvers: ['alice'] },
      rule: 'rule:l',
    })
  })

  it('compiles the approve rules into one step placed after the other rules', () => {
    const rules = parseRules(
      [
        { id: 'locks', use: 'approve', level: 'out_of_band_code' },
        { use: 'clamp', config: { max: 22 } },
        { use: 'approve', level: 'none' },
      ],
      options,
    )
    expect(rules.middleware.map(m => m.name)).toEqual([
      'rule:1:clamp',
      'rule:approval',
    ])
    expect(rules.middleware.at(-1)?.name).toBe('rule:approval')
    expect(rules.summaries).toEqual([
      { name: 'rule:locks', use: 'approve' },
      { name: 'rule:1:clamp', use: 'clamp' },
      { name: 'rule:2:approve', use: 'approve' },
    ])
  })

  it('adds no step when every approve rule has level none', () => {
    const rules = parseRules(
      [{ use: 'approve', when: 'device.type == lock', level: 'none' }],
      options,
    )
    expect(rules.middleware).toEqual([])
    expect(rules.approvalNeed?.(invoke(lock, 'unlock'))).toBe(false)
  })

  it('pauses a matching write for a confirmation carrying the approval', async () => {
    const driver = new MockDriver()
    const devices: Device[] = [
      {
        id: 'front_door',
        type: 'lock',
        room: 'entrance',
        name: 'Front Door',
        driver,
        driverConfig: { actions: { unlock: {} } },
      },
    ]
    const rules = parseRules(
      [
        {
          id: 'locks',
          use: 'approve',
          when: 'device.type == lock and method == unlock',
          level: 'out_of_band_code',
          to: 'alice',
        },
      ],
      options,
    )
    const { program } = parseHomeDSL('lock[entrance].unlock()')
    const result = await executeCommand(
      { kind: 'run_program', program },
      { devices, session: createSession(), middleware: rules.middleware },
    )
    expect(result.status).toBe('awaiting_interaction')
    expect(result.interaction).toMatchObject({
      type: 'confirmation',
      approval: {
        level: 'out_of_band_code',
        route: { approvers: ['alice'] },
        rule: 'rule:locks',
      },
    })
  })

  describe('without the approval runtime', () => {
    const plain = { timezone: 'UTC' }

    it('rejects an approve entry', () => {
      const error = failure(
        [
          { use: 'block', config: { reason: 'x' } },
          { use: 'approve', level: 'none' },
        ],
        plain,
      )
      expect(error.message).toBe(
        'middlewares[1]: needs the approval runtime (no approval channels in this application)',
      )
    })

    it('rejects an ask with approval', () => {
      const error = failure(
        [
          {
            use: 'ask',
            question: { type: 'text_input', message: 'Code?' },
            approval: { level: 'out_of_band_code' },
          },
        ],
        plain,
      )
      expect(error.message).toBe(
        'middlewares[0].approval: needs the approval runtime (no approval channels in this application)',
      )
    })

    it('exposes no approvalNeed and accepts other rules', () => {
      const rules = parseRules([{ use: 'block', config: { reason: 'x' } }])
      expect(rules.approvalNeed).toBeUndefined()
      expect('approvalNeed' in rules).toBe(false)
    })
  })
})

describe('approval routing checks', () => {
  it('rejects an unknown via channel', () => {
    const error = failure([
      { use: 'approve', level: 'client_elicitation', via: ['matrix'] },
    ])
    expect(error.message).toBe(
      'middlewares[0].via: unknown approval channel "matrix"; configured: homeassistant, buttons, elicitation',
    )
  })

  it('rejects via channels all weaker than the level', () => {
    const error = failure([
      { use: 'approve', level: 'out_of_band_code', via: 'elicitation' },
    ])
    expect(error.message).toBe(
      'middlewares[0].via: channel "elicitation" gives client_elicitation, the rule requires out_of_band_code',
    )
  })

  it('rejects via with level none', () => {
    const error = failure([
      { use: 'approve', level: 'none', via: 'homeassistant' },
    ])
    expect(error.message).toBe(
      'middlewares[0].via: not allowed with level none',
    )
  })

  it('rejects to with level none', () => {
    const error = failure([{ use: 'approve', level: 'none', to: 'alice' }])
    expect(error.message).toBe('middlewares[0].to: not allowed with level none')
  })

  it('rejects an approver no eligible channel reaches', () => {
    // carol is reachable by buttons only, which via excludes.
    const error = failure([
      {
        use: 'approve',
        level: 'out_of_band_code',
        via: 'homeassistant',
        to: ['alice', 'carol'],
      },
    ])
    expect(error.path).toBe('middlewares[0].to')
    expect(error.message).toMatch(
      /^middlewares\[0\]\.to: approver "carol" is not reachable by /,
    )
    expect(error.message).toContain('homeassistant')
  })

  it('rejects an approver reachable only by a channel too weak for the level', () => {
    const error = failure([
      {
        use: 'approve',
        level: 'device_signature',
        to: 'alice',
      },
    ])
    expect(error.message).toMatch(
      /^middlewares\[0\]\.to: approver "alice" is not reachable by /,
    )
  })

  it('rejects a secret question with no direct channel', () => {
    const error = failure(
      [
        {
          use: 'ask',
          question: { type: 'text_input', message: 'PIN?' },
          approval: { level: 'out_of_band_code', secret: true },
        },
      ],
      { approval: { channels: [channels[0]!, channels[2]!] } },
    )
    expect(error.message).toBe(
      'middlewares[0].approval.secret: needs a direct approval channel (one the agent never sees), none is configured',
    )
  })

  it('accepts valid routed rules', () => {
    const rules = parseRules(
      [
        {
          use: 'approve',
          level: 'out_of_band_code',
          via: ['homeassistant', 'elicitation'],
          to: ['alice', 'bob'],
        },
        { use: 'approve', level: 'client_elicitation', to: 'carol' },
        {
          use: 'ask',
          question: { type: 'text_input', message: 'PIN?' },
          approval: { level: 'out_of_band_code', secret: true },
        },
        {
          use: 'ask',
          question: { type: 'text_input', message: 'Name?' },
          approval: { level: 'client_elicitation' },
          via: 'elicitation',
        },
      ],
      options,
    )
    expect(rules.summaries.map(s => s.use)).toEqual([
      'approve',
      'approve',
      'ask',
      'ask',
    ])
  })

  it('considers elicitation only when the caller lists it', () => {
    const error = failure(
      [{ use: 'approve', level: 'client_elicitation', via: 'elicitation' }],
      { approval: { channels: channels.slice(0, 2) } },
    )
    expect(error.message).toBe(
      'middlewares[0].via: unknown approval channel "elicitation"; configured: homeassistant, buttons',
    )
  })

  describe('ask approval keys', () => {
    const question = { type: 'text_input', message: 'Code?' }

    it.each([
      [{ approval: { level: 'none' } }, 'middlewares[0].approval.level'],
      [{ approval: { level: 'max' } }, 'middlewares[0].approval.level'],
      [{ approval: {} }, 'middlewares[0].approval.level'],
      [
        { approval: { level: 'out_of_band_code', secret: 'yes' } },
        'middlewares[0].approval.secret',
      ],
      [
        { approval: { level: 'out_of_band_code', extra: 1 } },
        'middlewares[0].approval.extra',
      ],
      [{ approval: 'out_of_band_code' }, 'middlewares[0].approval'],
      [{ via: 'homeassistant' }, 'middlewares[0].via'],
      [{ to: 'alice' }, 'middlewares[0].to'],
    ])('%j fails at %s', (extra, path) => {
      expect(failure([{ use: 'ask', question, ...extra }]).path).toBe(path)
    })

    it('rejects to on a question: elicitation has no approvers', () => {
      const error = failure([
        {
          use: 'ask',
          question,
          approval: { level: 'client_elicitation' },
          to: 'alice',
        },
      ])
      expect(error.message).toBe(
        'middlewares[0].to: questions can only be answered through elicitation, which has no approvers',
      )
    })

    it.each([['homeassistant'], [['elicitation', 'homeassistant']]])(
      'rejects via %j on a question',
      via => {
        const error = failure([
          {
            use: 'ask',
            question,
            approval: { level: 'client_elicitation' },
            via,
          },
        ])
        expect(error.message).toBe(
          'middlewares[0].via: questions can only be answered through elicitation',
        )
      },
    )

    it.each([['out_of_band_code'], ['device_signature']])(
      'rejects level %s on a non-secret question',
      level => {
        const error = failure([{ use: 'ask', question, approval: { level } }])
        expect(error.message).toBe(
          'middlewares[0].approval.level: questions can only be answered through elicitation (client_elicitation)',
        )
      },
    )
  })
})
