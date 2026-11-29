import { describe, it, expect, vi } from 'vitest'
import { parseHomeDSL } from '@opennest/lang-core'
import type { Program } from '@opennest/lang-core'
import { MockDriver } from '@opennest/devices'
import { executeCommand, validateProgram } from './index.js'
import type { Device, Middleware, VMContext } from './index.js'
import { checkPropertyValue } from './property-values.js'

function parse(source: string): Program {
  const result = parseHomeDSL(source)
  if (result.errors.length > 0) {
    throw new Error(result.errors.map(e => e.message).join('; '))
  }
  return result.program
}

interface Fixture {
  driver: MockDriver
  devices: Device[]
}

async function fixture(): Promise<Fixture> {
  const driver = new MockDriver()
  await driver.init({})
  driver.seed('front_door', { locked: true })
  driver.seed('thermostat_office', { target: 20, mode: 'heat' })
  driver.seed('legacy_light', { power: false, level: 10 })
  const devices: Device[] = [
    {
      id: 'front_door',
      type: 'lock',
      room: 'entrance',
      name: 'Front Door',
      driver,
      driverConfig: { properties: { locked: { type: 'boolean' } } },
    },
    {
      id: 'thermostat_office',
      type: 'thermostat',
      room: 'office',
      name: 'Office Thermostat',
      driver,
      driverConfig: {
        properties: {
          target: { type: 'number', range: [10, 30] },
          mode: { type: 'string', values: ['heat', 'cool', 'off'] },
          label: { type: 'string' },
        },
      },
    },
    {
      id: 'legacy_light',
      type: 'light',
      room: 'kitchen',
      name: 'Kitchen Light',
      driver,
      driverConfig: {},
    },
  ]
  return { driver, devices }
}

function stored(driver: MockDriver, id: string, property: string): unknown {
  return driver.getStore().get(id)?.get(property)
}

async function run(source: string, ctx: VMContext) {
  return executeCommand({ kind: 'run_program', program: parse(source) }, ctx)
}

describe('property writes against the declared type', () => {
  describe('boolean', () => {
    it('stores boolean false for `locked = false`', async () => {
      const { driver, devices } = await fixture()
      const result = await run('lock[entrance].locked = false', { devices })
      expect(result.status).toBe('success')
      expect(stored(driver, 'front_door', 'locked')).toBe(false)
    })

    it('accepts true/false case-insensitively', async () => {
      const { driver, devices } = await fixture()
      driver.seed('front_door', { locked: false })
      const result = await run('lock[entrance].locked = TRUE', { devices })
      expect(result.status).toBe('success')
      expect(stored(driver, 'front_door', 'locked')).toBe(true)
    })

    it('still accepts on/off', async () => {
      const { driver, devices } = await fixture()
      const result = await run('lock[entrance].locked = off', { devices })
      expect(result.status).toBe('success')
      expect(stored(driver, 'front_door', 'locked')).toBe(false)
    })

    it('rejects `locked = maybe` before execution', async () => {
      const { driver, devices } = await fixture()
      const setProperty = vi.spyOn(driver, 'setProperty')
      const result = await run('lock[entrance].locked = maybe', { devices })
      expect(result.status).toBe('error')
      expect(result.executed).toEqual([])
      expect(setProperty).not.toHaveBeenCalled()
      expect(stored(driver, 'front_door', 'locked')).toBe(true)
      const message = result.errors[0]!.message
      expect(message).toContain('Front Door')
      expect(message).toContain('locked')
      expect(message).toContain('boolean')
      expect(message).toContain('maybe')
    })

    it('rejects numbers and strings for a boolean property', async () => {
      const { devices } = await fixture()
      for (const value of ['1', '"true"']) {
        const errors = validateProgram(
          parse(`lock[entrance].locked = ${value}`),
          devices,
        )
        expect(errors).toHaveLength(1)
      }
    })

    it('rejects an invalid value through $it', async () => {
      const { driver, devices } = await fixture()
      const setProperty = vi.spyOn(driver, 'setProperty')
      const result = await run(
        'lock[entrance].locked = on\n$it.locked = maybe',
        { devices },
      )
      expect(result.status).toBe('error')
      expect(result.executed).toEqual([])
      expect(setProperty).not.toHaveBeenCalled()
    })
  })

  describe('number', () => {
    it('accepts a number within range', async () => {
      const { driver, devices } = await fixture()
      const result = await run('thermostat[office].target = 22', { devices })
      expect(result.status).toBe('success')
      expect(stored(driver, 'thermostat_office', 'target')).toBe(22)
    })

    it('rejects a number out of range before execution', async () => {
      const { driver, devices } = await fixture()
      const result = await run('thermostat[office].target = 45', { devices })
      expect(result.status).toBe('error')
      expect(result.executed).toEqual([])
      expect(stored(driver, 'thermostat_office', 'target')).toBe(20)
      expect(result.errors[0]!.message).toContain('45')
      expect(result.errors[0]!.message).toContain('10')
    })

    it('rejects a non-number', async () => {
      const { devices } = await fixture()
      const errors = validateProgram(
        parse('thermostat[office].target = warm'),
        devices,
      )
      expect(errors).toHaveLength(1)
      expect(errors[0]!.message).toContain('number')
    })

    it('checks increments: a non-number is rejected', async () => {
      const { devices } = await fixture()
      const errors = validateProgram(
        parse('thermostat[office].target += warm'),
        devices,
      )
      expect(errors).toHaveLength(1)
    })

    it('checks increments: a result out of range fails before the write', async () => {
      const { driver, devices } = await fixture()
      const setProperty = vi.spyOn(driver, 'setProperty')
      const result = await run('thermostat[office].target += 15', { devices })
      expect(result.status).toBe('error')
      expect(setProperty).not.toHaveBeenCalled()
      expect(stored(driver, 'thermostat_office', 'target')).toBe(20)
    })

    it('accepts an increment within range', async () => {
      const { driver, devices } = await fixture()
      const result = await run('thermostat[office].target += 2', { devices })
      expect(result.status).toBe('success')
      expect(stored(driver, 'thermostat_office', 'target')).toBe(22)
    })
  })

  describe('string', () => {
    it('accepts an identifier listed in values', async () => {
      const { driver, devices } = await fixture()
      const result = await run('thermostat[office].mode = cool', { devices })
      expect(result.status).toBe('success')
      expect(stored(driver, 'thermostat_office', 'mode')).toBe('cool')
    })

    it('rejects a value not in values', async () => {
      const { driver, devices } = await fixture()
      const result = await run('thermostat[office].mode = turbo', { devices })
      expect(result.status).toBe('error')
      expect(result.executed).toEqual([])
      expect(stored(driver, 'thermostat_office', 'mode')).toBe('heat')
      expect(result.errors[0]!.message).toContain('turbo')
      expect(result.errors[0]!.message).toContain('heat')
    })

    it('accepts any string or identifier without values', async () => {
      const { driver, devices } = await fixture()
      const result = await run(
        'thermostat[office].label = "Main room"\nthermostat[office].label = cozy',
        { devices },
      )
      expect(result.status).toBe('success')
      expect(stored(driver, 'thermostat_office', 'label')).toBe('cozy')
    })
  })

  describe('no declared type', () => {
    it('keeps the previous behavior', async () => {
      const { driver, devices } = await fixture()
      const result = await run(
        'light[kitchen].power = false\nlight[kitchen].level = bright',
        { devices },
      )
      expect(result.status).toBe('success')
      expect(stored(driver, 'legacy_light', 'power')).toBe('false')
      expect(stored(driver, 'legacy_light', 'level')).toBe('bright')
    })
  })

  describe('at execution time', () => {
    it('fails the statement before the driver call when middleware rewrites the value', async () => {
      const { driver, devices } = await fixture()
      const setProperty = vi.spyOn(driver, 'setProperty')
      const rewrite: Middleware = async (ctx, next) => {
        if (ctx.action.kind === 'set_property') {
          ctx.action.value = { kind: 'identifier', value: 'maybe' }
        }
        return next()
      }
      const result = await run('lock[entrance].locked = on', {
        devices,
        middleware: [rewrite],
      })
      expect(result.status).toBe('error')
      expect(setProperty).not.toHaveBeenCalled()
      expect(result.errors[0]!.message).toContain('maybe')
    })
  })

  describe('checkPropertyValue', () => {
    it('converts to the declared type', () => {
      const lock = {
        driverConfig: { properties: { locked: { type: 'boolean' } } },
      }
      expect(
        checkPropertyValue(lock, 'locked', {
          kind: 'identifier',
          value: 'False',
        }),
      ).toEqual({ ok: true, value: false })
      expect(
        checkPropertyValue(lock, 'locked', { kind: 'power', value: 'on' }),
      ).toEqual({ ok: true, value: true })
      expect(
        checkPropertyValue({ driverConfig: {} }, 'x', {
          kind: 'identifier',
          value: 'false',
        }),
      ).toEqual({ ok: true, value: 'false' })
    })
  })
})
