import { describe, it, expect } from 'vitest'
import { parseHomeDSL } from '@opennest/lang-core'
import { MockDriver } from '@opennest/devices'
import { executeCommand, createSession } from '@opennest/vm'
import type { Device, Middleware, UserResponse, VMResult } from '@opennest/vm'
import { parseCondition } from '../condition/parser.js'
import { createClock } from '../clock.js'
import { AdjustmentLog } from '../adjustments.js'
import { compileTemplate } from '../template.js'
import type { RuleBase } from './outcome.js'
import { blockRule } from './block.js'
import { clampRule } from './clamp.js'
import { setRule } from './set.js'
import { confirmRule } from './confirm.js'
import { askRule } from './ask.js'

const clock = createClock({
  timezone: 'UTC',
  now: () => new Date('2026-12-11T12:00:00Z'),
})

function inventory() {
  const driver = new MockDriver()
  function device(
    id: string,
    type: string,
    room: string,
    name: string,
    driverConfig: Record<string, unknown>,
    state: Record<string, unknown>,
  ): Device {
    driver.seed(id, state)
    return { id, type, room, name, driver, driverConfig }
  }
  const temperature = { properties: { temperature: { type: 'number' } } }
  const devices = [
    device(
      'thermostat_living_room',
      'thermostat',
      'living_room',
      'Living Room Thermostat',
      temperature,
      { temperature: 20 },
    ),
    device(
      'thermostat_bedroom',
      'thermostat',
      'bedroom',
      'Bedroom Thermostat',
      temperature,
      { temperature: 20 },
    ),
    device(
      'tv_living_room',
      'tv',
      'living_room',
      'Living Room TV',
      { properties: { volume: { type: 'number' } } },
      { volume: 10 },
    ),
    device(
      'camera_entrance',
      'camera',
      'entrance',
      'Entrance Camera',
      { properties: { power: { type: 'boolean' } } },
      { power: true },
    ),
    device(
      'door_entrance',
      'door',
      'entrance',
      'Entrance Door',
      { actions: { unlock: {} } },
      {},
    ),
  ]
  return { driver, devices }
}

function parse(code: string) {
  const result = parseHomeDSL(code)
  if (result.errors.length > 0) {
    throw new Error(result.errors.map(e => e.message).join(', '))
  }
  return result.program
}

function harness(build: (log: AdjustmentLog) => Middleware[]) {
  const { driver, devices } = inventory()
  const adjustments = new AdjustmentLog()
  const middleware = build(adjustments)
  let session = createSession()
  async function track(promise: Promise<VMResult>): Promise<VMResult> {
    const result = await promise
    session = result.session
    return result
  }
  return {
    adjustments,
    read: (id: string, property: string) =>
      driver.getStore().get(id)?.get(property),
    run: (code: string) =>
      track(
        executeCommand(
          { kind: 'run_program', program: parse(code) },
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

function base(log: AdjustmentLog, name: string, when?: string): RuleBase {
  return {
    name,
    clock,
    adjustments: log,
    ...(when === undefined ? {} : { when: parseCondition(when) }),
  }
}

function interactionId(result: VMResult): string {
  expect(result.status).toBe('awaiting_interaction')
  return result.interaction!.id
}

describe('catalog middlewares', () => {
  it('lets an action through when the condition is false', async () => {
    const h = harness(log => [
      blockRule(base(log, 'rule:camera-guard', 'device.type == camera'), {
        reason: 'Cameras stay on',
      }),
    ])
    const result = await h.run('tv[living_room].volume = 20')
    expect(result.status).toBe('success')
    expect(h.read('tv_living_room', 'volume')).toBe(20)
  })

  it('blocks with the rule name and reason', async () => {
    const h = harness(log => [
      blockRule(
        base(
          log,
          'rule:camera-guard',
          'device.type == camera and property == power and value == off',
        ),
        { reason: 'Cameras stay on' },
      ),
    ])
    const result = await h.run('camera[entrance].power = off')
    expect(result.errors[0]?.message).toContain(
      'Blocked by middleware "rule:camera-guard": Cameras stay on',
    )
    expect(h.read('camera_entrance', 'power')).toBe(true)
  })

  it('clamps a set value and records the adjustment', async () => {
    const h = harness(log => [
      clampRule(base(log, 'rule:0:clamp', 'device.type == thermostat'), {
        max: 24,
      }),
    ])
    const result = await h.run('thermostat[living_room].temperature = 28')
    expect(result.status).toBe('success')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(24)
    expect(h.adjustments.take(result.session.programId)).toEqual([
      {
        deviceId: 'thermostat_living_room',
        property: 'temperature',
        requested: 28,
        applied: 24,
        rule: 'rule:0:clamp',
      },
    ])

    const low = harness(log => [
      clampRule(base(log, 'rule:0:clamp'), { min: 16 }),
    ])
    await low.run('thermostat[living_room].temperature = 10')
    expect(low.read('thermostat_living_room', 'temperature')).toBe(16)

    const inRange = await h.run('thermostat[living_room].temperature = 21')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(21)
    expect(h.adjustments.take(inRange.session.programId)).toEqual([])
  })

  it('blocks an increment it matches with the absolute-value hint', async () => {
    const h = harness(log => [
      clampRule(base(log, 'rule:0:clamp', 'device.type == thermostat'), {
        min: 16,
        max: 24,
      }),
    ])
    const result = await h.run('thermostat[living_room].temperature += 5')
    expect(result.errors[0]?.message).toContain(
      'temperature is capped by rule "rule:0:clamp": use an absolute value, e.g. temperature = 24',
    )
    expect(h.read('thermostat_living_room', 'temperature')).toBe(20)

    const minOnly = harness(log => [
      clampRule(base(log, 'rule:night'), { min: 16 }),
    ])
    const r2 = await minOnly.run('thermostat[living_room].temperature += 5')
    expect(r2.errors[0]?.message).toContain(
      'temperature is capped by rule "rule:night": use an absolute value, e.g. temperature = 16',
    )
  })

  it('does not record an adjustment when a later rule blocks the action', async () => {
    const h = harness(log => [
      clampRule(base(log, 'rule:0:clamp'), { max: 24 }),
      blockRule(base(log, 'rule:1:block'), { reason: 'No heating' }),
    ])
    const result = await h.run('thermostat[living_room].temperature = 28')
    expect(result.errors[0]?.message).toContain('No heating')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(20)
    expect(h.adjustments.take(result.session.programId)).toEqual([])
  })

  it('turns an increment into a set with a signed requested delta', async () => {
    const h = harness(log => [
      setRule(base(log, 'rule:0:set', 'device.type == thermostat'), {
        value: 19,
      }),
    ])
    const result = await h.run('thermostat[living_room].temperature += 5')
    expect(result.status).toBe('success')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(19)
    expect(h.adjustments.take(result.session.programId)).toEqual([
      {
        deviceId: 'thermostat_living_room',
        property: 'temperature',
        requested: '+5',
        applied: 19,
        rule: 'rule:0:set',
      },
    ])

    const down = await h.run('thermostat[living_room].temperature += -2')
    expect(h.adjustments.take(down.session.programId)).toEqual([
      expect.objectContaining({ requested: '-2', applied: 19 }),
    ])

    const set = await h.run('thermostat[living_room].temperature = 23')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(19)
    expect(h.adjustments.take(set.session.programId)).toEqual([
      expect.objectContaining({ requested: 23, applied: 19 }),
    ])
  })

  it('asks for confirmation once per program run and blocks on no', async () => {
    const h = harness(log => [
      confirmRule(base(log, 'rule:0:confirm', 'device.type == thermostat'), {
        message: compileTemplate('Set {device} to {value}?'),
      }),
    ])
    const first = await h.run('thermostat[living_room].temperature = 22')
    expect(first.interaction).toMatchObject({
      type: 'confirmation',
      message: 'Set Living Room Thermostat to 22?',
    })
    const yes = await h.resume({
      interactionId: interactionId(first),
      type: 'confirmation',
      confirmed: true,
    })
    expect(yes.status).toBe('success')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(22)

    // A new program run asks again.
    const second = await h.run('thermostat[living_room].temperature = 23')
    const no = await h.resume({
      interactionId: interactionId(second),
      type: 'confirmation',
      confirmed: false,
    })
    expect(no.errors[0]?.message).toContain('Action denied by user')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(22)

    // Default message when none is configured.
    const plain = harness(log => [confirmRule(base(log, 'rule:c'), {})])
    const asked = await plain.run('thermostat[living_room].temperature = 22')
    expect(asked.interaction).toMatchObject({ type: 'confirmation' })
    expect(
      (asked.interaction as { message: string }).message.length,
    ).toBeGreaterThan(0)
  })

  it('asks one confirmation per device of an @all statement', async () => {
    const h = harness(log => [
      confirmRule(base(log, 'rule:0:confirm', 'device.type == thermostat'), {
        message: compileTemplate('Set {device} to {value}?'),
      }),
    ])
    const first = await h.run('$t = @all(thermostat[*])\n$t.temperature = 21')
    expect(first.interaction).toMatchObject({ type: 'confirmation' })
    const second = await h.resume({
      interactionId: interactionId(first),
      type: 'confirmation',
      confirmed: true,
    })
    expect(second.interaction).toMatchObject({ type: 'confirmation' })
    expect(second.interaction!.message).not.toBe(first.interaction!.message)
    expect(
      [first, second].map(r => (r.interaction as { message: string }).message),
    ).toEqual(
      expect.arrayContaining([
        'Set Living Room Thermostat to 21?',
        'Set Bedroom Thermostat to 21?',
      ]),
    )
    const done = await h.resume({
      interactionId: interactionId(second),
      type: 'confirmation',
      confirmed: true,
    })
    expect(done.status).toBe('success')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(21)
    expect(h.read('thermostat_bedroom', 'temperature')).toBe(21)
  })

  it('applies the outcome of a choice option', async () => {
    const h = harness(log => [
      askRule(
        base(
          log,
          'rule:0:ask',
          'device.type == tv and property == volume and value > 60',
        ),
        {
          question: {
            type: 'choice',
            message: compileTemplate(
              '{device}: volume {value} is loud. What should I do?',
            ),
            options: [
              {
                value: 'keep',
                label: compileTemplate('Keep {value}'),
                then: 'continue',
              },
              {
                value: 'lower',
                label: compileTemplate('Lower to 30'),
                then: { set: 30 },
              },
              {
                value: 'skip',
                label: compileTemplate("Don't change it"),
                then: 'skip',
              },
            ],
          },
        },
      ),
    ])
    const asked = await h.run('tv[living_room].volume = 80')
    expect(asked.interaction).toMatchObject({
      type: 'choice',
      message: 'Living Room TV: volume 80 is loud. What should I do?',
      options: [
        { value: 'keep', label: 'Keep 80' },
        { value: 'lower', label: 'Lower to 30' },
        { value: 'skip', label: "Don't change it" },
      ],
    })
    const lowered = await h.resume({
      interactionId: interactionId(asked),
      type: 'choice',
      value: 'lower',
    })
    expect(lowered.status).toBe('success')
    expect(h.read('tv_living_room', 'volume')).toBe(30)
    expect(h.adjustments.take(lowered.session.programId)).toEqual([
      {
        deviceId: 'tv_living_room',
        property: 'volume',
        requested: 80,
        applied: 30,
        rule: 'rule:0:ask',
      },
    ])

    const again = await h.run('tv[living_room].volume = 90')
    const skipped = await h.resume({
      interactionId: interactionId(again),
      type: 'choice',
      value: 'skip',
    })
    expect(skipped.status).toBe('success')
    expect(h.read('tv_living_room', 'volume')).toBe(30)

    const keep = await h.run('tv[living_room].volume = 70')
    await h.resume({
      interactionId: interactionId(keep),
      type: 'choice',
      value: 'keep',
    })
    expect(h.read('tv_living_room', 'volume')).toBe(70)
  })

  it('uses a number answer with $answer', async () => {
    const h = harness(log => [
      askRule(base(log, 'rule:0:ask', 'device.type == thermostat'), {
        question: {
          type: 'number_input',
          message: compileTemplate('Temperature for {device}?'),
          min: 10,
          max: 30,
        },
        then: { set: '$answer' },
      }),
    ])
    const asked = await h.run('thermostat[living_room].temperature = 28')
    expect(asked.interaction).toMatchObject({
      type: 'number_input',
      message: 'Temperature for Living Room Thermostat?',
      min: 10,
      max: 30,
    })
    const done = await h.resume({
      interactionId: interactionId(asked),
      type: 'number_input',
      value: 21,
    })
    expect(done.status).toBe('success')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(21)
    expect(h.adjustments.take(done.session.programId)).toEqual([
      expect.objectContaining({ requested: 28, applied: 21 }),
    ])
  })

  it('marks an ask with approval, its route and the rule name', async () => {
    const h = harness(log => [
      askRule(base(log, 'rule:door-pin', 'device.type == door'), {
        question: {
          type: 'text_input',
          message: compileTemplate('PIN for {device}?'),
          scope: 'statement',
        },
        expect: { equals: '2468' },
        onMismatch: { block: 'wrong answer' },
        approval: {
          level: 'out_of_band_code',
          secret: true,
          route: { approvers: ['alice'] },
        },
      }),
    ])
    const asked = await h.run('door[entrance].unlock()')
    expect(asked.interaction).toMatchObject({
      type: 'text_input',
      message: 'PIN for Entrance Door?',
      approval: {
        level: 'out_of_band_code',
        secret: true,
        route: { approvers: ['alice'] },
        rule: 'rule:door-pin',
      },
    })
  })

  function doorPin(onMismatch?: { block: string }) {
    return harness(log => [
      askRule(
        base(log, 'rule:door-pin', 'device.type == door and method == unlock'),
        {
          question: {
            type: 'text_input',
            message: compileTemplate('PIN for {device}?'),
            placeholder: '4 digits',
            scope: 'statement',
          },
          expect: { equals: '2468' },
          onMismatch: onMismatch ?? { block: 'wrong answer' },
        },
      ),
    ])
  }

  it('continues on the expected text and blocks otherwise', async () => {
    const h = doorPin()
    const asked = await h.run('door[entrance].unlock()')
    expect(asked.interaction).toMatchObject({
      type: 'text_input',
      message: 'PIN for Entrance Door?',
      placeholder: '4 digits',
    })
    const ok = await h.resume({
      interactionId: interactionId(asked),
      type: 'text_input',
      text: '2468',
    })
    expect(ok.status).toBe('success')
    expect(ok.errors).toEqual([])

    for (const text of ['1357', '24680', '246']) {
      const again = await h.run('door[entrance].unlock()')
      const wrong = await h.resume({
        interactionId: interactionId(again),
        type: 'text_input',
        text,
      })
      expect(wrong.errors[0]?.message).toContain(
        'Blocked by middleware "rule:door-pin": wrong answer',
      )
    }
  })

  it('never puts the secret in the blocked reason', async () => {
    const h = doorPin({ block: 'PIN rejected' })
    const asked = await h.run('door[entrance].unlock()')
    expect(JSON.stringify(asked.interaction)).not.toContain('2468')
    const wrong = await h.resume({
      interactionId: interactionId(asked),
      type: 'text_input',
      text: '1111',
    })
    expect(wrong.errors[0]?.message).toContain('PIN rejected')
    expect(JSON.stringify(wrong.errors)).not.toContain('2468')
    expect(JSON.stringify(wrong.executed)).not.toContain('2468')
    expect(h.adjustments.take(wrong.session.programId)).toEqual([])
  })

  it('asks once per program run and again in the next run', async () => {
    let asks = 0
    const counter: Middleware = async (ctx, next) => {
      const outcome = await next()
      if (outcome.kind === 'paused') asks++
      return outcome
    }
    const h = harness(log => [
      counter,
      askRule(base(log, 'rule:0:ask', 'device.type == thermostat'), {
        question: {
          type: 'number_input',
          message: compileTemplate('Temperature?'),
          scope: 'statement',
        },
        then: { set: '$answer' },
      }),
    ])
    const asked = await h.run('$t = @all(thermostat[*])\n$t.temperature = 28')
    const done = await h.resume({
      interactionId: interactionId(asked),
      type: 'number_input',
      value: 18,
    })
    expect(done.status).toBe('success')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(18)
    expect(h.read('thermostat_bedroom', 'temperature')).toBe(18)
    expect(asks).toBe(1)

    const next = await h.run('$t = @all(thermostat[*])\n$t.temperature = 28')
    expect(next.status).toBe('awaiting_interaction')
    expect(asks).toBe(2)
  })

  it('records one adjustment per program, statement, device and rule', async () => {
    const h = harness(log => [
      clampRule(base(log, 'rule:0:clamp', 'device.type == thermostat'), {
        max: 24,
      }),
      askRule(base(log, 'rule:1:ask', 'device.type == thermostat'), {
        question: {
          type: 'number_input',
          message: compileTemplate('Really {value} on {device}?'),
        },
        then: 'continue',
      }),
    ])
    const first = await h.run('$t = @all(thermostat[*])\n$t.temperature = 28')
    expect(first.interaction).toMatchObject({
      message: expect.stringContaining('Really 24'),
    })
    const second = await h.resume({
      interactionId: interactionId(first),
      type: 'number_input',
      value: 1,
    })
    const done = await h.resume({
      interactionId: interactionId(second),
      type: 'number_input',
      value: 1,
    })
    expect(done.status).toBe('success')
    expect(h.read('thermostat_living_room', 'temperature')).toBe(24)
    expect(h.read('thermostat_bedroom', 'temperature')).toBe(24)
    const adjustments = h.adjustments.take(done.session.programId)
    expect(adjustments).toHaveLength(2)
    expect(adjustments.map(a => a.deviceId).sort()).toEqual([
      'thermostat_bedroom',
      'thermostat_living_room',
    ])
    expect(h.adjustments.take(done.session.programId)).toEqual([])
  })

  it('names each middleware after its rule', () => {
    const log = new AdjustmentLog()
    const mws = [
      blockRule(base(log, 'rule:a'), { reason: 'r' }),
      clampRule(base(log, 'rule:b'), { max: 1 }),
      setRule(base(log, 'rule:c'), { value: 1 }),
      confirmRule(base(log, 'rule:d'), {}),
      askRule(base(log, 'rule:e'), {
        question: { type: 'text_input', message: compileTemplate('?') },
        then: 'continue',
      }),
    ]
    expect(mws.map(m => m.name)).toEqual([
      'rule:a',
      'rule:b',
      'rule:c',
      'rule:d',
      'rule:e',
    ])
  })
})
