import { describe, expect, it } from 'vitest'
import { MockDriver } from '@opennest/devices'
import type { Device } from '@opennest/devices'
import { parseRules } from '@opennest/rules'
import { OpenNestClient } from '@opennest/sdk'
import { createGuardedRuntime } from './runtime.js'

describe('partial execution end to end', () => {
  it('lists the statements that ran before a rule blocked a later one', async () => {
    const driver = new MockDriver()
    await driver.init({})
    const devices: Device[] = [
      {
        id: 'light_bedroom',
        type: 'light',
        room: 'bedroom',
        name: 'Bedroom Light',
        driver,
        driverConfig: {
          properties: {
            power: { type: 'boolean' },
            brightness: { type: 'number' },
          },
        },
      },
    ]
    driver.seed('light_bedroom', { power: false, brightness: 0 })
    const rules = parseRules([
      {
        id: 'bedroom-night',
        use: 'block',
        when: 'device.room == bedroom and property == power and value == on',
        config: { reason: 'Bedroom lights stay off at night' },
      },
    ])
    const client = new OpenNestClient({ devices, middleware: rules.middleware })
    const runtime = createGuardedRuntime(client, {
      takeAdjustments: rules.takeAdjustments,
    })

    const failed = await runtime.runDsl(
      'light[bedroom].brightness = 1\nlight[bedroom].power = on',
    )

    expect(failed).toMatchObject({
      status: 'failed',
      error: {
        code: 'execution_failed',
        message: expect.stringContaining('Bedroom lights stay off at night'),
      },
      executed: [
        {
          changes: [
            {
              deviceId: 'light_bedroom',
              property: 'brightness',
              oldValue: 0,
              newValue: 1,
            },
          ],
        },
      ],
    })
    // The write really happened: the failed result must not hide it.
    expect(await driver.getProperty('light_bedroom', 'brightness', {})).toBe(1)
  })
})
