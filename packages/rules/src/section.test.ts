import { describe, it, expect } from 'vitest'
import { parseHomeDSL } from '@opennest/lang-core'
import { MockDriver } from '@opennest/devices'
import { executeCommand, createSession } from '@opennest/vm'
import type { Device, Middleware, UserResponse } from '@opennest/vm'
import { parseRules, RulesConfigError } from './index.js'
import type { RulesOptions } from './index.js'

function failure(section: unknown, options?: RulesOptions): RulesConfigError {
  try {
    parseRules(section, options)
  } catch (error) {
    expect(error).toBeInstanceOf(RulesConfigError)
    return error as RulesConfigError
  }
  throw new Error('expected parseRules to throw')
}

async function run(middleware: Middleware[], code: string) {
  const driver = new MockDriver()
  driver.seed('camera_entrance', { power: true })
  const devices: Device[] = [
    {
      id: 'camera_entrance',
      type: 'camera',
      room: 'entrance',
      name: 'Entrance Camera',
      driver,
      driverConfig: { properties: { power: { type: 'boolean' } } },
    },
  ]
  const { program } = parseHomeDSL(code)
  return executeCommand(
    { kind: 'run_program', program },
    { devices, session: createSession(), middleware },
  )
}

describe('parseRules', () => {
  it('returns no middleware for an absent section', () => {
    for (const section of [undefined, null]) {
      const rules = parseRules(section)
      expect(rules.middleware).toEqual([])
      expect(rules.summaries).toEqual([])
      expect(rules.takeAdjustments('p')).toEqual([])
    }
  })

  it('builds the middlewares in YAML order with their names', () => {
    const rules = parseRules([
      {
        id: 'night-cap',
        use: 'clamp',
        when: 'device.type == thermostat',
        config: { max: 19 },
      },
      { use: 'block', config: { reason: 'No' } },
    ])
    expect(rules.middleware.map(m => m.name)).toEqual([
      'rule:night-cap',
      'rule:1:block',
    ])
  })

  it('prefixes condition errors with the rule path', () => {
    const error = failure([
      { use: 'block', config: { reason: 'x' } },
      { use: 'block', when: 'a == b and == c', config: { reason: 'x' } },
    ])
    expect(error.path).toBe('middlewares[1].when')
    expect(error.column).toBe(12)
    expect(error.message).toMatch(/^middlewares\[1\]\.when: /)
    expect(error.message.match(/\(column \d+\)/g)).toHaveLength(1)

    const unknown = failure([
      { use: 'block', when: 'device.typ == tv', config: { reason: 'x' } },
    ])
    expect(unknown.message).toContain('middlewares[0].when: ')
    expect(unknown.column).toBeGreaterThan(0)
  })

  const choice = {
    type: 'choice',
    message: 'm',
    options: { a: { label: 'A' } },
  }
  it.each([
    ['a non-list section', { use: 'block' }, 'middlewares'],
    ['a non-object entry', ['block'], 'middlewares[0]'],
    ['a missing use', [{}], 'middlewares[0].use'],
    ['an unknown use', [{ use: 'nope' }], 'middlewares[0].use'],
    [
      'an unknown key',
      [{ use: 'block', config: { reason: 'x' }, extra: 1 }],
      'middlewares[0].extra',
    ],
    [
      'an unknown config key',
      [{ use: 'block', config: { reason: 'x', other: 1 } }],
      'middlewares[0].config.other',
    ],
    [
      'a block without reason',
      [{ use: 'block', config: {} }],
      'middlewares[0].config.reason',
    ],
    ['a block without config', [{ use: 'block' }], 'middlewares[0].config'],
    [
      'a non-string when',
      [{ use: 'block', when: 3, config: { reason: 'x' } }],
      'middlewares[0].when',
    ],
    [
      'a wrong type',
      [{ use: 'clamp', config: { max: '19' } }],
      'middlewares[0].config.max',
    ],
    [
      'a clamp without min/max',
      [{ use: 'clamp', config: {} }],
      'middlewares[0].config',
    ],
    [
      'min > max',
      [{ use: 'clamp', config: { min: 20, max: 10 } }],
      'middlewares[0].config',
    ],
    [
      'a duplicate id',
      [
        { id: 'a', use: 'block', config: { reason: 'x' } },
        { id: 'a', use: 'block', config: { reason: 'x' } },
      ],
      'middlewares[1].id',
    ],
    [
      'an invalid id',
      [{ id: 'a b', use: 'block', config: { reason: 'x' } }],
      'middlewares[0].id',
    ],
    [
      'an unknown placeholder',
      [{ use: 'confirm', config: { message: 'Open {door}?' } }],
      'middlewares[0].config.message',
    ],
    [
      'empty choice options',
      [{ use: 'ask', question: { ...choice, options: {} } }],
      'middlewares[0].question.options',
    ],
    [
      'an empty option key',
      [
        {
          use: 'ask',
          question: { ...choice, options: { '': { label: 'Empty' } } },
        },
      ],
      'middlewares[0].question.options',
    ],
    [
      'an option without a label',
      [{ use: 'ask', question: { ...choice, options: { a: {} } } }],
      'middlewares[0].question.options.a.label',
    ],
    [
      '$answer in a set rule',
      [{ use: 'set', config: { value: '$answer' } }],
      'middlewares[0].config.value',
    ],
    [
      '$answer in a set outcome of a choice option',
      [
        {
          use: 'ask',
          question: {
            ...choice,
            options: { a: { label: 'A', then: { set: '$answer' } } },
          },
        },
      ],
      'middlewares[0].question.options.a.then.set',
    ],
    [
      '$answer in onMismatch',
      [
        {
          use: 'ask',
          question: { type: 'text_input', message: 'PIN?' },
          expect: { equals: '1' },
          onMismatch: { set: '$answer' },
        },
      ],
      'middlewares[0].onMismatch.set',
    ],
    [
      '$answer as expect.equals',
      [
        {
          use: 'ask',
          question: { type: 'text_input', message: 'PIN?' },
          expect: { equals: '$answer' },
        },
      ],
      'middlewares[0].expect.equals',
    ],
    [
      'a number question with min > max',
      [
        {
          use: 'ask',
          question: { type: 'number_input', message: 'N?', min: 5, max: 1 },
        },
      ],
      'middlewares[0].question',
    ],
    [
      'expect on a number question',
      [
        {
          use: 'ask',
          question: { type: 'number_input', message: 'N?' },
          expect: { equals: '1' },
        },
      ],
      'middlewares[0].expect',
    ],
    [
      'then together with expect',
      [
        {
          use: 'ask',
          question: { type: 'text_input', message: 'PIN?' },
          expect: { equals: '1' },
          then: 'skip',
        },
      ],
      'middlewares[0].then',
    ],
    [
      'a bad outcome',
      [
        {
          use: 'ask',
          question: { type: 'text_input', message: 'x' },
          then: 'explode',
        },
      ],
      'middlewares[0].then',
    ],
    [
      'a bad scope',
      [
        {
          use: 'ask',
          question: { type: 'text_input', message: 'x', scope: 'room' },
        },
      ],
      'middlewares[0].question.scope',
    ],
  ])('rejects %s with its path', (_label, section, path) => {
    const error = failure(section)
    expect(error.path).toBe(path)
    expect(error.message.startsWith(`${path}: `)).toBe(true)
  })

  it('rejects an invalid timezone', () => {
    const error = failure([], { timezone: 'Mars/Olympus' })
    expect(error.path).toBe('timezone')
    expect(error.message).toContain('Mars/Olympus')
  })

  it('resolves { env: NAME } secrets and fails on a missing one without printing a value', async () => {
    const section = [
      {
        use: 'ask',
        question: { type: 'text_input', message: 'PIN?' },
        expect: { equals: { env: 'DOOR_PIN' } },
      },
    ]
    const rules = parseRules(section, { env: { DOOR_PIN: 's3cret-value' } })
    expect(rules.middleware).toHaveLength(1)

    const error = failure(section, { env: { OTHER: 'leaked-value' } })
    expect(error.path).toBe('middlewares[0].expect.equals')
    expect(error.message).toContain('DOOR_PIN')
    expect(error.message).not.toContain('leaked-value')
    expect(error.message).not.toContain('s3cret-value')

    const badName = failure(
      [
        {
          use: 'ask',
          question: { type: 'text_input', message: 'PIN?' },
          expect: { equals: { env: 3 } },
        },
      ],
      { env: {} },
    )
    expect(badName.path).toBe('middlewares[0].expect.equals.env')
  })

  it('uses the configured timezone and injected clock', async () => {
    const section = [
      {
        use: 'block',
        when: 'time between 22:00 and 07:00',
        config: { reason: 'Night' },
      },
    ]
    const night = parseRules(section, {
      timezone: 'Europe/Paris',
      now: () => new Date('2026-12-11T22:00:00Z'), // 23:00 in Paris
    })
    const blocked = await run(night.middleware, 'camera[entrance].power = off')
    expect(blocked.status).toBe('error')

    const day = parseRules(section, {
      timezone: 'Europe/Paris',
      now: () => new Date('2026-12-11T12:00:00Z'),
    })
    const allowed = await run(day.middleware, 'camera[entrance].power = off')
    expect(allowed.status).toBe('success')
  })

  describe('behaviour of defaults and secrets', () => {
    function conversation(middleware: Middleware[]) {
      const driver = new MockDriver()
      driver.seed('camera_entrance', { power: true })
      const devices: Device[] = [
        {
          id: 'camera_entrance',
          type: 'camera',
          room: 'entrance',
          name: 'Entrance Camera',
          driver,
          driverConfig: { properties: { power: { type: 'boolean' } } },
        },
      ]
      let session = createSession()
      const track = async (promise: ReturnType<typeof executeCommand>) => {
        const result = await promise
        session = result.session
        return result
      }
      return {
        run: (code: string) =>
          track(
            executeCommand(
              { kind: 'run_program', program: parseHomeDSL(code).program },
              { devices, session, middleware },
            ),
          ),
        resume: (response: UserResponse) =>
          track(
            executeCommand(
              { kind: 'resume_interaction', response },
              { devices, session, middleware },
            ),
          ),
      }
    }

    it('blocks with the rule name for a bare block outcome', async () => {
      const rules = parseRules([
        {
          id: 'pick',
          use: 'ask',
          question: {
            type: 'choice',
            message: 'Switch off?',
            options: { no: { label: 'No', then: 'block' } },
          },
        },
      ])
      const c = conversation(rules.middleware)
      const asked = await c.run('camera[entrance].power = off')
      const done = await c.resume({
        interactionId: asked.interaction!.id,
        type: 'choice',
        value: 'no',
      })
      expect(done.status).toBe('error')
      expect(done.errors[0]?.message).toContain('Blocked by rule "rule:pick"')
    })

    it('blocks a wrong answer with "wrong answer" when onMismatch is absent', async () => {
      const rules = parseRules([
        {
          use: 'ask',
          question: { type: 'text_input', message: 'PIN?' },
          expect: { equals: '1234' },
        },
      ])
      const c = conversation(rules.middleware)
      const asked = await c.run('camera[entrance].power = off')
      const done = await c.resume({
        interactionId: asked.interaction!.id,
        type: 'text_input',
        text: '0000',
      })
      expect(done.status).toBe('error')
      expect(done.errors[0]?.message).toContain('wrong answer')
    })

    it('compares the answer with the env secret', async () => {
      const section = [
        {
          use: 'ask',
          question: { type: 'text_input', message: 'PIN?' },
          expect: { equals: { env: 'NAME' } },
        },
      ]
      const rules = parseRules(section, { env: { NAME: '2468' } })
      const ok = conversation(rules.middleware)
      const asked = await ok.run('camera[entrance].power = off')
      const passed = await ok.resume({
        interactionId: asked.interaction!.id,
        type: 'text_input',
        text: '2468',
      })
      expect(passed.status).toBe('success')

      const bad = conversation(rules.middleware)
      const again = await bad.run('camera[entrance].power = off')
      const refused = await bad.resume({
        interactionId: again.interaction!.id,
        type: 'text_input',
        text: '1111',
      })
      expect(refused.status).toBe('error')
      expect(refused.errors[0]?.message).not.toContain('2468')
    })

    it.each([
      ['an empty value', { NAME: '' }, 'NAME'],
      ['an inherited property', {}, 'toString'],
      ['__proto__', {}, '__proto__'],
    ])('treats %s as a missing variable', (_label, env, name) => {
      const error = failure(
        [
          {
            use: 'ask',
            question: { type: 'text_input', message: 'PIN?' },
            expect: { equals: { env: name } },
          },
        ],
        { env },
      )
      expect(error.path).toBe('middlewares[0].expect.equals')
      expect(error.message).toContain(name)
      expect(error.message).toContain('not set')
    })

    it('rejects a non-string env value', () => {
      const error = failure(
        [
          {
            use: 'ask',
            question: { type: 'text_input', message: 'PIN?' },
            expect: { equals: { env: 'NAME' } },
          },
        ],
        { env: { NAME: 42 as unknown as string } },
      )
      expect(error.message).toContain('NAME')
      expect(error.message).not.toContain('42')
    })
  })

  it('summarizes each rule with its name, use and condition text', () => {
    const rules = parseRules([
      {
        id: 'cap',
        use: 'clamp',
        when: 'device.type == thermostat',
        config: { max: 19 },
      },
      { use: 'confirm' },
    ])
    expect(rules.summaries).toEqual([
      { name: 'rule:cap', use: 'clamp', when: 'device.type == thermostat' },
      { name: 'rule:1:confirm', use: 'confirm' },
    ])
  })
})
