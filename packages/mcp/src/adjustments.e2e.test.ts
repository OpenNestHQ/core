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
})
