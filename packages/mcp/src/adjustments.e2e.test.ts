import { describe, expect, it } from 'vitest'
import { MockDriver } from '@opennest/devices'
import type { Device } from '@opennest/devices'
import { parseRules } from '@opennest/rules'
import { OpenNestClient } from '@opennest/sdk'
import { createGuardedRuntime } from './runtime.js'

describe('adjustments end to end', () => {
  it('reports a rewrite made before a question once the program completes', async () => {
    const driver = new MockDriver()
    await driver.init({})
    const devices: Device[] = [
      {
        id: 'thermostat_living_room',
        type: 'thermostat',
        room: 'living_room',
        name: 'Living Room Thermostat',
        driver,
        driverConfig: {},
      },
      {
        id: 'light_living_room',
        type: 'light',
        room: 'living_room',
        name: 'Living Room Light',
        driver,
        driverConfig: {},
      },
    ]
    driver.seed('thermostat_living_room', { temperature: 20 })
    driver.seed('light_living_room', { power: false })

    const rules = parseRules([
      {
        id: 'temperature-cap',
        use: 'clamp',
        when: 'device.type == thermostat',
        config: { max: 24 },
      },
      {
        id: 'light-check',
        use: 'ask',
        when: 'device.type == light',
        question: {
          type: 'choice',
          message: 'Really switch the light?',
          options: { yes: { label: 'Yes' } },
        },
      },
    ])
    const client = new OpenNestClient({ devices, middleware: rules.middleware })
    const runtime = createGuardedRuntime(client, {
      takeAdjustments: rules.takeAdjustments,
    })

    const waiting = await runtime.runDsl(
      'thermostat[living_room].temperature = 28\nlight[living_room].power = on',
    )
    expect(waiting.status).toBe('waiting_for_user')
    expect(waiting).not.toHaveProperty('adjustments')

    const done = await runtime.respond({ type: 'choice', value: 'yes' })
    expect(done).toMatchObject({
      status: 'completed',
      adjustments: [
        {
          deviceId: 'thermostat_living_room',
          property: 'temperature',
          requested: 28,
          applied: 24,
          rule: 'rule:temperature-cap',
        },
      ],
    })
  })

  async function setup(
    devices: Array<Omit<Device, 'driver'> & { state: Record<string, unknown> }>,
    section: unknown[],
  ) {
    const driver = new MockDriver()
    await driver.init({})
    const list: Device[] = devices.map(({ state, ...device }) => {
      driver.seed(device.id, state)
      return { ...device, driver }
    })
    const rules = parseRules(section)
    const client = new OpenNestClient({
      devices: list,
      middleware: rules.middleware,
    })
    const runtime = createGuardedRuntime(client, {
      takeAdjustments: rules.takeAdjustments,
    })
    return { driver, runtime }
  }

  it('reports an off rewrite written as a boolean', async () => {
    const { driver, runtime } = await setup(
      [
        {
          id: 'light_living_room',
          type: 'light',
          room: 'living_room',
          name: 'Living Room Light',
          driverConfig: { properties: { power: { type: 'boolean' } } },
          state: { power: false },
        },
      ],
      [
        {
          id: 'lights-off',
          use: 'set',
          when: 'device.type == light and property == power',
          config: { value: 'off' },
        },
      ],
    )

    const done = await runtime.runDsl('light[living_room].power = on')
    expect(driver.getStore().get('light_living_room')?.get('power')).toBe(false)
    expect(done).toMatchObject({
      status: 'completed',
      adjustments: [
        {
          deviceId: 'light_living_room',
          property: 'power',
          requested: 'on',
          applied: 'off',
          rule: 'rule:lights-off',
        },
      ],
    })
  })

  it('reports the rewrites written before a later statement fails', async () => {
    const { runtime } = await setup(
      [
        {
          id: 'thermostat_living_room',
          type: 'thermostat',
          room: 'living_room',
          name: 'Living Room Thermostat',
          driverConfig: {},
          state: { temperature: 20 },
        },
        {
          id: 'camera_living_room',
          type: 'camera',
          room: 'living_room',
          name: 'Living Room Camera',
          driverConfig: {},
          state: { power: true },
        },
      ],
      [
        {
          id: 'temperature-cap',
          use: 'clamp',
          when: 'device.type == thermostat',
          config: { max: 24 },
        },
        {
          id: 'camera-guard',
          use: 'block',
          when: 'device.type == camera',
          config: { reason: 'Cameras stay on' },
        },
      ],
    )

    const failed = await runtime.runDsl(
      'thermostat[living_room].temperature = 28\ncamera[living_room].power = off',
    )
    expect(failed).toMatchObject({
      status: 'failed',
      error: {
        message: expect.stringContaining('Cameras stay on'),
      },
      adjustments: [
        {
          deviceId: 'thermostat_living_room',
          property: 'temperature',
          requested: 28,
          applied: 24,
          rule: 'rule:temperature-cap',
        },
      ],
    })
  })
})
