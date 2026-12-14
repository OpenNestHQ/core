import { describe, it, expect } from 'vitest'
import { parseHomeDSL } from '@opennest/lang-core'
import { MockDriver } from '@opennest/devices'
import {
  executeCommand,
  createSession,
  createApprovalMiddleware,
  ExpandSignal,
  PauseSignal,
} from '../index.js'
import type {
  ApprovalMiddlewareConfig,
  AssuranceLevel,
  ConfirmationInteraction,
  Device,
  Middleware,
  PlannedAction,
  Session,
  VMContext,
  VMResult,
} from '../index.js'
import type { ConfirmationResumeContext } from './confirmation.js'

function makeDevice(
  id: string,
  type: string,
  room: string,
  name: string,
  initialState: Record<string, unknown> = {},
): Device {
  const driver = new MockDriver()
  driver.seed(id, initialState)
  return { id, type, room, name, driver, driverConfig: {} }
}

function devices(): Device[] {
  return [
    makeDevice('lock_front', 'lock', 'entrance', 'Front Lock', {
      locked: true,
    }),
    makeDevice('lock_back', 'lock', 'entrance', 'Back Lock', { locked: true }),
    makeDevice('light_entrance', 'light', 'entrance', 'Entrance Light', {
      power: false,
    }),
    makeDevice('thermostat_living_room', 'thermostat', 'living_room', 'Heat', {
      target: 20,
    }),
  ]
}

const UNLOCK_ALL = '$locks = @all(lock[entrance])\n$locks.locked = off'

function parse(code: string) {
  const result = parseHomeDSL(code)
  if (result.errors.length > 0) {
    throw new Error(
      `Parse errors: ${result.errors.map(e => e.message).join(', ')}`,
    )
  }
  return result.program
}

const locksOnly: ApprovalMiddlewareConfig['requireApproval'] = action =>
  action.device.type === 'lock' ? 'out_of_band_code' : false

function setup(
  config: ApprovalMiddlewareConfig = { requireApproval: locksOnly },
  upstream: Middleware[] = [],
): VMContext & { session: Session } {
  return {
    devices: devices(),
    session: createSession(),
    middleware: [...upstream, createApprovalMiddleware(config)],
  }
}

function run(context: VMContext, code: string): Promise<VMResult> {
  return executeCommand({ kind: 'run_program', program: parse(code) }, context)
}

function answer(
  context: VMContext,
  paused: VMResult,
  confirmed: boolean,
): Promise<VMResult> {
  return executeCommand(
    {
      kind: 'resume_interaction',
      response: {
        interactionId: paused.interaction!.id,
        type: 'confirmation',
        confirmed,
      },
    },
    context,
  )
}

function interactionOf(result: VMResult): ConfirmationInteraction {
  expect(result.status).toBe('awaiting_interaction')
  expect(result.interaction!.type).toBe('confirmation')
  return result.interaction as ConfirmationInteraction
}

function subjectIds(interaction: ConfirmationInteraction): string[] {
  const subject = interaction.approval!.subject
  if (subject.kind !== 'actions') throw new Error('Expected an actions subject')
  return subject.actions.map(a => a.deviceId)
}

const thermostatOnly: ApprovalMiddlewareConfig['requireApproval'] = action =>
  action.device.type === 'thermostat' ? 'out_of_band_code' : false

function subjectValues(interaction: ConfirmationInteraction) {
  const subject = interaction.approval!.subject
  if (subject.kind !== 'actions') throw new Error('Expected an actions subject')
  return subject.actions.map(a => a.value)
}

/** An upstream middleware that rewrites the value written to the thermostat. */
function rewriteTarget(target: () => number): Middleware {
  return async (ctx, next) => {
    if (ctx.action.kind === 'set_property') {
      ctx.action = {
        ...ctx.action,
        value: { kind: 'number', value: target() },
      }
    }
    return next()
  }
}

function read(
  context: VMContext,
  deviceId: string,
  property: string,
): Promise<unknown> {
  const device = context.devices.find(d => d.id === deviceId)!
  return device.driver.getProperty(device.id, property, device.driverConfig)
}

describe('createApprovalMiddleware', () => {
  it('is named "approval"', () => {
    const mw = createApprovalMiddleware({ requireApproval: locksOnly })
    expect(mw.name).toBe('approval')
  })

  it('pauses once for a batch of sensitive actions', async () => {
    const context = setup({
      requireApproval: action =>
        action.device.id === 'lock_front'
          ? 'client_elicitation'
          : 'device_signature',
    })

    const result = await run(context, UNLOCK_ALL)

    const interaction = interactionOf(result)
    expect(interaction.id).toMatch(/^approval_\d+$/)
    expect(interaction.approval!.level).toBe('device_signature')
    expect(interaction.approval!.subject).toEqual({
      kind: 'actions',
      actions: ['lock_front', 'lock_back'].map(id => ({
        deviceId: id,
        deviceName: id === 'lock_front' ? 'Front Lock' : 'Back Lock',
        deviceType: 'lock',
        room: 'entrance',
        owners: [],
        operation: 'set_property',
        name: 'locked',
        value: 'off',
      })),
    })
    expect(interaction.message).toBe(
      'Set locked on Front Lock (lock in entrance) to off; ' +
        'Set locked on Back Lock (lock in entrance) to off?',
    )
    expect(await read(context, 'lock_front', 'locked')).toBe(true)
    expect(await read(context, 'lock_back', 'locked')).toBe(true)
  })

  it('executes the whole batch after approval', async () => {
    const context = setup()
    const paused = await run(context, UNLOCK_ALL)

    const result = await answer(context, paused, true)

    expect(result.status).toBe('success')
    expect(await read(context, 'lock_front', 'locked')).toBe(false)
    expect(await read(context, 'lock_back', 'locked')).toBe(false)
  })

  it('blocks the batch after denial', async () => {
    const context = setup()
    const paused = await run(context, UNLOCK_ALL)

    const result = await answer(context, paused, false)

    expect(result.status).toBe('error')
    expect(result.errors[0]!.message).toContain('Action denied by user')
    expect(await read(context, 'lock_front', 'locked')).toBe(true)
    expect(await read(context, 'lock_back', 'locked')).toBe(true)
  })

  it('ignores non-sensitive actions', async () => {
    const context = setup()

    const paused = await run(
      context,
      `light[entrance].power = on\n${UNLOCK_ALL}`,
    )

    expect(subjectIds(interactionOf(paused))).toEqual([
      'lock_front',
      'lock_back',
    ])
    expect(await read(context, 'light_entrance', 'power')).toBe(true)
  })

  it('leaves non-sensitive actions of a batch out of the subject', async () => {
    const context = setup({
      requireApproval: action =>
        action.device.id === 'lock_back' ? 'out_of_band_code' : false,
    })

    const paused = await run(context, UNLOCK_ALL)

    expect(subjectIds(interactionOf(paused))).toEqual(['lock_back'])
  })

  it('asks again in a new program', async () => {
    const context = setup()
    const first = await run(context, UNLOCK_ALL)
    expect((await answer(context, first, true)).status).toBe('success')
    for (const id of ['lock_front', 'lock_back']) {
      const device = context.devices.find(d => d.id === id)!
      await device.driver.setProperty(id, 'locked', true, device.driverConfig)
    }

    const second = await run(context, UNLOCK_ALL)

    const interaction = interactionOf(second)
    expect(interaction.id).not.toBe(first.interaction!.id)
    expect(await read(context, 'lock_front', 'locked')).toBe(true)
    expect(await read(context, 'lock_back', 'locked')).toBe(true)
  })

  it('asks again for the same actions in a later statement', async () => {
    const context = setup()
    const first = await run(context, `${UNLOCK_ALL}\n$locks.locked = off`)

    const second = await answer(context, first, true)

    expect(interactionOf(second).id).not.toBe(first.interaction!.id)
    expect((await answer(context, second, true)).status).toBe('success')
  })

  it('keeps the message caller-provided', async () => {
    const context = setup({
      requireApproval: locksOnly,
      message: actions =>
        `[CUSTOM] ${actions.map(a => a.device.name).join(' + ')}`,
    })

    const result = await run(context, UNLOCK_ALL)

    expect(result.interaction!.message).toBe('[CUSTOM] Front Lock + Back Lock')
  })

  it('pauses for a sensitive action expanded by an upstream middleware', async () => {
    const lock = (context: { devices: Device[] }): PlannedAction => ({
      kind: 'set_property',
      device: context.devices.find(d => d.id === 'lock_front')!,
      property: 'locked',
      value: { kind: 'power', value: 'off' },
    })
    const expander: Middleware = async (ctx, next) => {
      if (ctx.action.device.type !== 'light') return next()
      throw new ExpandSignal([lock(ctx)])
    }
    const context = setup({ requireApproval: locksOnly }, [expander])

    const paused = await run(context, 'light[entrance].power = on')

    const interaction = interactionOf(paused)
    expect(subjectIds(interaction)).toEqual(['lock_front'])
    expect(interaction.approval!.level).toBe('out_of_band_code')
    expect(await read(context, 'lock_front', 'locked')).toBe(true)

    const result = await answer(context, paused, true)
    expect(result.status).toBe('success')
    expect(await read(context, 'lock_front', 'locked')).toBe(false)
  })

  it('adds a replaced action to the sensitive actions of the batch', async () => {
    // The back lock is swapped for a device the statement did not plan.
    const replacer: Middleware = async (ctx, next) => {
      if (ctx.action.device.id === 'lock_back') {
        ctx.action = {
          ...ctx.action,
          device: ctx.devices.find(d => d.id === 'light_entrance')!,
        }
      }
      return next()
    }
    const context = setup(
      {
        requireApproval: action =>
          action.device.id === 'light_entrance'
            ? 'device_signature'
            : 'client_elicitation',
      },
      [replacer],
    )

    const first = await run(context, UNLOCK_ALL)
    expect(subjectIds(interactionOf(first))).toEqual([
      'lock_front',
      'lock_back',
    ])

    const second = await answer(context, first, true)
    const interaction = interactionOf(second)
    expect(subjectIds(interaction)).toEqual([
      'lock_front',
      'lock_back',
      'light_entrance',
    ])
    expect(interaction.approval!.level).toBe('device_signature')

    expect((await answer(context, second, true)).status).toBe('success')
  })

  it('asks for each value written inside one @if', async () => {
    const context = setup({ requireApproval: thermostatOnly })

    const first = await run(
      context,
      [
        '$t = thermostat[living_room]',
        '@if light[entrance].power? == off',
        '$t.target = 18',
        '$t.target = 30',
        '@endif',
      ].join('\n'),
    )
    expect(subjectValues(interactionOf(first))).toEqual(['18'])

    const second = await answer(context, first, true)
    expect(subjectValues(interactionOf(second))).toEqual(['30'])
    expect(await read(context, 'thermostat_living_room', 'target')).toBe(18)

    expect((await answer(context, second, true)).status).toBe('success')
    expect(await read(context, 'thermostat_living_room', 'target')).toBe(30)
  })

  it('shows a value replaced by an upstream middleware', async () => {
    const context = setup({ requireApproval: thermostatOnly }, [
      rewriteTarget(() => 30),
    ])

    const paused = await run(context, 'thermostat[living_room].target = 18')

    const interaction = interactionOf(paused)
    expect(subjectValues(interaction)).toEqual(['30'])
    expect(interaction.message).toContain('to 30')
    expect(await read(context, 'thermostat_living_room', 'target')).toBe(20)

    expect((await answer(context, paused, true)).status).toBe('success')
    expect(await read(context, 'thermostat_living_room', 'target')).toBe(30)
  })

  it('asks again when the value changes between pause and resume', async () => {
    let target = 19
    const context = setup({ requireApproval: thermostatOnly }, [
      rewriteTarget(() => target),
    ])
    const first = await run(context, 'thermostat[living_room].target = 18')
    expect(subjectValues(interactionOf(first))).toEqual(['19'])

    target = 30
    const second = await answer(context, first, true)

    expect(subjectValues(interactionOf(second))).toEqual(['30'])
    expect(await read(context, 'thermostat_living_room', 'target')).toBe(20)
  })

  it('asks again when the level changes between pause and resume', async () => {
    let level: AssuranceLevel = 'client_elicitation'
    const context = setup({ requireApproval: () => level })
    const first = await run(context, 'thermostat[living_room].target = 18')
    expect(interactionOf(first).approval!.level).toBe('client_elicitation')

    level = 'device_signature'
    const second = await answer(context, first, true)

    expect(interactionOf(second).approval!.level).toBe('device_signature')
    expect(await read(context, 'thermostat_living_room', 'target')).toBe(20)
  })

  it('is named after the name option', () => {
    const mw = createApprovalMiddleware({
      requireApproval: locksOnly,
      name: 'rule:approval',
    })
    expect(mw.name).toBe('rule:approval')
  })

  it('groups a batch by route', async () => {
    const context = setup({
      requireApproval: action => {
        if (action.device.id === 'lock_front') {
          return { level: 'out_of_band_code', route: { approvers: ['alice'] } }
        }
        return action.device.id === 'lock_back'
          ? { level: 'out_of_band_code' }
          : false
      },
    })

    const first = await run(context, UNLOCK_ALL)
    const firstInteraction = interactionOf(first)
    expect(subjectIds(firstInteraction)).toEqual(['lock_front'])
    expect(firstInteraction.approval!.route).toEqual({ approvers: ['alice'] })

    const second = await answer(context, first, true)
    const secondInteraction = interactionOf(second)
    expect(subjectIds(secondInteraction)).toEqual(['lock_back'])
    expect(secondInteraction.approval).not.toHaveProperty('route')
    expect(await read(context, 'lock_front', 'locked')).toBe(true)

    expect((await answer(context, second, true)).status).toBe('success')
    expect(await read(context, 'lock_front', 'locked')).toBe(false)
    expect(await read(context, 'lock_back', 'locked')).toBe(false)
  })

  it('keeps one approval for a batch with the same route', async () => {
    const context = setup({
      requireApproval: action =>
        action.device.type === 'lock'
          ? { level: 'out_of_band_code', route: { approvers: ['alice'] } }
          : false,
    })

    const paused = await run(context, UNLOCK_ALL)
    expect(subjectIds(interactionOf(paused))).toEqual([
      'lock_front',
      'lock_back',
    ])

    expect((await answer(context, paused, true)).status).toBe('success')
  })

  it('treats an empty route as no route, and compares routes as sets', async () => {
    const context = setup({
      requireApproval: action =>
        action.device.id === 'lock_front'
          ? {
              level: 'out_of_band_code',
              route: { channels: [], approvers: ['bob', 'alice'] },
            }
          : {
              level: 'out_of_band_code',
              route: { approvers: ['alice', 'bob'] },
            },
    })

    const paused = await run(context, UNLOCK_ALL)

    const interaction = interactionOf(paused)
    expect(subjectIds(interaction)).toEqual(['lock_front', 'lock_back'])
    expect(interaction.approval!.route).toEqual({ approvers: ['bob', 'alice'] })
  })

  it('makes the route part of the decision key', async () => {
    let approver = 'alice'
    const context = setup({
      requireApproval: action =>
        action.device.type === 'lock'
          ? { level: 'out_of_band_code', route: { approvers: [approver] } }
          : false,
    })
    const first = await run(context, UNLOCK_ALL)
    expect(interactionOf(first).approval!.route).toEqual({
      approvers: ['alice'],
    })

    approver = 'bob'
    const second = await answer(context, first, true)

    expect(interactionOf(second).approval!.route).toEqual({
      approvers: ['bob'],
    })
    expect(await read(context, 'lock_front', 'locked')).toBe(true)
  })

  it('carries the rule name', async () => {
    const context = setup({
      requireApproval: action =>
        action.device.type === 'lock'
          ? { level: 'out_of_band_code', rule: 'rule:front' }
          : false,
    })

    const paused = await run(context, UNLOCK_ALL)

    expect(interactionOf(paused).approval!.rule).toBe('rule:front')
  })

  it('reports the rule of the strongest level of a group', async () => {
    const strongerLast = setup({
      requireApproval: action =>
        action.device.id === 'lock_front'
          ? { level: 'out_of_band_code', rule: 'rule:front' }
          : { level: 'device_signature', rule: 'rule:back' },
    })
    const tie = setup({
      requireApproval: action => ({
        level: 'out_of_band_code',
        rule: action.device.id === 'lock_front' ? 'rule:front' : 'rule:back',
      }),
    })
    const noRule = setup({ requireApproval: locksOnly })

    const stronger = interactionOf(await run(strongerLast, UNLOCK_ALL))
    expect(stronger.approval!.level).toBe('device_signature')
    expect(stronger.approval!.rule).toBe('rule:back')
    expect(interactionOf(await run(tie, UNLOCK_ALL)).approval!.rule).toBe(
      'rule:front',
    )
    expect(
      interactionOf(await run(noRule, UNLOCK_ALL)).approval,
    ).not.toHaveProperty('rule')
  })

  it('lists a rewritten action in place of its planned entry', async () => {
    const context = setup({ requireApproval: thermostatOnly }, [
      rewriteTarget(() => 25),
    ])

    const paused = await run(context, 'thermostat[living_room].target = 18')

    expect(subjectValues(interactionOf(paused))).toEqual(['25'])
  })

  describe('judges the current action by its own need when it copies its planned entry', () => {
    /** Copies the action unchanged; `requireApproval` can tell copies apart. */
    function copier(copies: WeakSet<PlannedAction>): Middleware {
      return async (ctx, next) => {
        ctx.action = { ...ctx.action }
        copies.add(ctx.action)
        return next()
      }
    }

    it('uses the level of the copy', async () => {
      const copies = new WeakSet<PlannedAction>()
      const context = setup(
        {
          requireApproval: action =>
            copies.has(action) ? 'device_signature' : 'client_elicitation',
        },
        [copier(copies)],
      )

      const paused = await run(context, 'thermostat[living_room].target = 18')

      const interaction = interactionOf(paused)
      expect(interaction.approval!.level).toBe('device_signature')
      expect(subjectValues(interaction)).toEqual(['18'])
    })

    it('lists the copy when the planned entry needs no approval', async () => {
      const copies = new WeakSet<PlannedAction>()
      const context = setup(
        {
          requireApproval: action =>
            copies.has(action) ? 'out_of_band_code' : false,
        },
        [copier(copies)],
      )

      const paused = await run(context, 'thermostat[living_room].target = 18')

      const interaction = interactionOf(paused)
      expect(interaction.approval!.level).toBe('out_of_band_code')
      expect(subjectIds(interaction)).toEqual(['thermostat_living_room'])
      expect(await read(context, 'thermostat_living_room', 'target')).toBe(20)
    })
  })

  it('keeps at most 256 decisions, dropping the oldest first', async () => {
    const mw = createApprovalMiddleware({ requireApproval: locksOnly })
    const action: PlannedAction = {
      kind: 'read_property',
      device: devices()[0]!,
      property: 'locked',
    }
    /** Whether the middleware pauses for this run; approves it if so. */
    async function asks(programId: string): Promise<boolean> {
      const session = { ...createSession(), programId }
      try {
        await mw({ action, session, devices: [] }, async () => ({
          kind: 'execute',
          actions: [action],
        }))
        return false
      } catch (signal) {
        if (!(signal instanceof PauseSignal)) throw signal
        const { fingerprint, decisions } =
          signal.context as ConfirmationResumeContext
        decisions.set(fingerprint, true)
        return true
      }
    }

    for (let i = 0; i < 256; i++) await asks(`run-${i}`)
    expect(await asks('run-0')).toBe(false)

    await asks('run-256')

    expect(await asks('run-1')).toBe(false)
    expect(await asks('run-256')).toBe(false)
    expect(await asks('run-0')).toBe(true)
  })
})
