import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DeviceRegistry } from './registry.js'
import { MockDriver } from './drivers/mock.js'
import { PluginLoadError } from './plugins/errors.js'
import type { DriverPluginEntry, OpenNestPlugin } from './plugins/types.js'
import type { InventoryYaml } from './types.js'

const TEST_YAML = `
drivers:
  mock:
    latency: 0

rooms:
  - living_room
  - bedroom

devices:
  - id: tv_living_room
    type: tv
    room: living_room
    name: Living Room TV
    driver: mock
    properties:
      power:
        type: boolean
      volume:
        type: number
    actions:
      - play
      - pause

  - id: light_bedroom
    type: light
    room: bedroom
    name: Bedroom Light
    driver: mock
    properties:
      power:
        type: boolean
    actions: []
`

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'opennest-registry-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function writeTempYaml(content: string): string {
  const path = join(tempDir, 'inventory.yaml')
  writeFileSync(path, content, 'utf-8')
  return path
}

function fakePlugin(
  drivers: DriverPluginEntry[] = [
    { name: 'fake', create: () => new MockDriver() },
  ],
  name = '@acme/fake',
): OpenNestPlugin {
  return { apiVersion: 1, name, drivers }
}

function inventoryWith(driver: string): InventoryYaml {
  return {
    drivers: { [driver]: {} },
    rooms: ['living_room'],
    devices: [
      {
        id: 'lamp',
        type: 'light',
        room: 'living_room',
        name: 'Lamp',
        driver,
        properties: { power: { type: 'boolean' } },
        actions: [],
      },
    ],
  }
}

function thrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('expected a throw')
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection')
    },
    (reason: unknown) => reason,
  )
}

const PLUGIN_MODULE = `
const driver = () => ({
  name: 'file',
  async init() {},
  async close() {},
  async getProperty() { return null },
  async setProperty() {},
  async executeAction() {},
})
export default {
  apiVersion: 1,
  name: '@acme/file',
  drivers: [{ name: 'file', create: driver }],
}
`

const FILE_DRIVER_YAML = `
plugins:
  - ./plugin.mjs
drivers:
  file: {}
rooms:
  - living_room
devices:
  - id: lamp
    type: light
    room: living_room
    name: Lamp
    driver: file
    properties:
      power:
        type: boolean
    actions: []
`

describe('DeviceRegistry', () => {
  describe('load', () => {
    it('should load devices from a YAML file', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)
      const devices = registry.getDevices()

      expect(devices).toHaveLength(2)
    })

    it('should populate device id, type, room, name', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)
      const tv = registry.getDevice('tv_living_room')!

      expect(tv.id).toBe('tv_living_room')
      expect(tv.type).toBe('tv')
      expect(tv.room).toBe('living_room')
      expect(tv.name).toBe('Living Room TV')
    })

    it('should attach a driver to each device', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)
      const tv = registry.getDevice('tv_living_room')!

      expect(tv.driver).toBeDefined()
      expect(tv.driver.name).toBe('mock')
    })

    it('should store driverConfig with properties and actions', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)
      const tv = registry.getDevice('tv_living_room')!
      const config = tv.driverConfig as Record<string, unknown>

      expect(config['properties']).toBeDefined()
      expect(config['actions']).toBeDefined()
      const actions = config['actions'] as string[]
      expect(actions).toContain('play')
      expect(actions).toContain('pause')
    })

    it('should return undefined for unknown device', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)

      expect(registry.getDevice('nonexistent')).toBeUndefined()
    })

    it('should throw for unknown driver name', async () => {
      const yaml = `
drivers: {}
rooms: []
devices:
  - id: d1
    type: foo
    room: bar
    name: Foo Bar
    driver: unknown_driver
    properties: {}
    actions: []
`

      const path = writeTempYaml(yaml)
      await expect(DeviceRegistry.load(path)).rejects.toThrow(/unknown driver/i)
    })
  })

  describe('mock driver interaction', () => {
    it('should allow setting and getting properties through the driver', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)
      const tv = registry.getDevice('tv_living_room')!

      await tv.driver.setProperty(tv.id, 'power', true, tv.driverConfig)
      const value = await tv.driver.getProperty(tv.id, 'power', tv.driverConfig)
      expect(value).toBe(true)
    })

    it('should seed initial state into the mock driver', async () => {
      const yaml = `
drivers:
  mock:
    latency: 0
rooms: []
devices:
  - id: tv1
    type: tv
    room: living_room
    name: TV One
    driver: mock
    properties:
      power:
        type: boolean
      volume:
        type: number
    actions: []
    init:
      power: false
      volume: 20
`
      const path = writeTempYaml(yaml)
      const registry = await DeviceRegistry.load(path)
      const tv = registry.getDevice('tv1')!

      expect(await tv.driver.getProperty(tv.id, 'power', tv.driverConfig)).toBe(
        false,
      )
      expect(
        await tv.driver.getProperty(tv.id, 'volume', tv.driverConfig),
      ).toBe(20)
    })

    it('should allow executing actions through the driver', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)
      const tv = registry.getDevice('tv_living_room')!

      await expect(
        tv.driver.executeAction(tv.id, 'play', {}, tv.driverConfig),
      ).resolves.toBeUndefined()
    })
  })

  describe('getDriver', () => {
    it('should return driver by name', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)

      const driver = registry.getDriver('mock')
      expect(driver).toBeDefined()
      expect(driver!.name).toBe('mock')
    })

    it('should return undefined for unknown driver', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)

      expect(registry.getDriver('unknown')).toBeUndefined()
    })
  })

  describe('lifecycle', () => {
    it('should resolve whenReady once drivers are initialized', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)

      await expect(registry.whenReady()).resolves.toBeUndefined()
    })

    it('should call close on every driver', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)
      const driver = registry.getDriver('mock')!
      const spy = vi.spyOn(driver, 'close')

      await registry.close()

      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('should clear mock driver state on close', async () => {
      const path = writeTempYaml(TEST_YAML)
      const registry = await DeviceRegistry.load(path)
      const tv = registry.getDevice('tv_living_room')!

      await tv.driver.setProperty(tv.id, 'power', true, tv.driverConfig)
      await registry.close()

      expect(
        await tv.driver.getProperty(tv.id, 'power', tv.driverConfig),
      ).toBeNull()
    })
  })

  describe('HA binding validation at load', () => {
    const HA_YAML_HEADER = `
drivers:
  homeassistant:
    url: http://ha.local:8123
    token: test-token

rooms:
  - living_room
`

    it('should throw at load on an invalid new format binding', async () => {
      const yaml = `${HA_YAML_HEADER}
devices:
  - id: ha_switch
    type: switch
    room: living_room
    name: HA Switch
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
        get:
          kind: levitate
    actions: []
`
      const path = writeTempYaml(yaml)
      await expect(DeviceRegistry.load(path)).rejects.toThrow(
        /Invalid HA binding for device "ha_switch", property "power": unknown get kind "levitate"/,
      )
    })

    it('should throw at load on an orphan action placeholder', async () => {
      const yaml = `${HA_YAML_HEADER}
devices:
  - id: ha_thermostat
    type: thermostat
    room: living_room
    name: HA Thermostat
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
    actions:
      boost:
        kind: script
        script: script.boost
        fields:
          minutes: $minuts
        parameters:
          - name: minutes
            type: number
`
      const path = writeTempYaml(yaml)
      await expect(DeviceRegistry.load(path)).rejects.toThrow(
        /device "ha_thermostat", action "boost".*orphan placeholder "\$minuts"/,
      )
    })

    it('should load a registry with valid new format bindings', async () => {
      const yaml = `${HA_YAML_HEADER}
devices:
  - id: ha_switch
    type: switch
    room: living_room
    name: HA Switch
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
        get:
          kind: state
        set:
          kind: inferred
      away:
        set:
          kind: script
          script: script.set_away
          fields:
            mode: $value
    actions:
      boost:
        kind: script
        script: script.boost
        fields:
          minutes: $minutes
        parameters:
          - name: minutes
            type: number
`
      const path = writeTempYaml(yaml)
      const registry = await DeviceRegistry.load(path)
      expect(registry.getDevice('ha_switch')).toBeDefined()
    })

    it('should not validate old flat format bindings at load', async () => {
      const yaml = `${HA_YAML_HEADER}
devices:
  - id: ha_switch
    type: switch
    room: living_room
    name: HA Switch
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
        set_service: bad_format_no_dot
    actions:
      play:
        service: media_player.media_play
`
      const path = writeTempYaml(yaml)
      await expect(DeviceRegistry.load(path)).resolves.toBeInstanceOf(
        DeviceRegistry,
      )
    })
  })
  describe('plugins', () => {
    it('builds devices from a plugin passed in options', async () => {
      const registry = new DeviceRegistry(inventoryWith('fake'), {
        plugins: [fakePlugin()],
      })
      const lamp = registry.getDevice('lamp')!
      expect(lamp.driver).toBe(registry.getDriver('fake'))
      await lamp.driver.setProperty(lamp.id, 'power', true, lamp.driverConfig)
      expect(
        await lamp.driver.getProperty(lamp.id, 'power', lamp.driverConfig),
      ).toBe(true)
    })

    it('creates only the drivers listed in drivers:', () => {
      const used = vi.fn(() => new MockDriver())
      const unused = vi.fn(() => new MockDriver())
      new DeviceRegistry(inventoryWith('fake'), {
        plugins: [
          fakePlugin([
            { name: 'fake', create: used },
            { name: 'other', create: unused },
          ]),
        ],
      })
      expect(used).toHaveBeenCalledTimes(1)
      expect(unused).not.toHaveBeenCalled()
    })

    it('throws when two plugins provide the same driver name', () => {
      const error = thrown(
        () =>
          new DeviceRegistry(inventoryWith('fake'), {
            plugins: [fakePlugin(), fakePlugin(undefined, '@acme/other')],
          }),
      )
      expect(error).toBeInstanceOf(PluginLoadError)
      expect((error as Error).message).toContain('@acme/fake')
      expect((error as Error).message).toContain('@acme/other')
    })

    it('throws when a plugin driver shadows a built-in driver', () => {
      const error = thrown(
        () =>
          new DeviceRegistry(inventoryWith('mock'), {
            plugins: [
              fakePlugin([{ name: 'mock', create: () => new MockDriver() }]),
            ],
          }),
      )
      expect(error).toBeInstanceOf(PluginLoadError)
      expect((error as Error).message).toContain('built-in')
      expect((error as Error).message).toContain('@acme/fake')
    })

    it('checks plugins passed in options', () => {
      const error = thrown(
        () =>
          new DeviceRegistry(inventoryWith('fake'), {
            plugins: [{ apiVersion: 2, name: '@acme/fake' }],
          }),
      )
      expect(error).toBeInstanceOf(PluginLoadError)
      expect((error as Error).message).toContain('options.plugins')
    })

    it('wraps a throwing create()', () => {
      const boom = new Error('boom')
      const error = thrown(
        () =>
          new DeviceRegistry(inventoryWith('fake'), {
            plugins: [
              fakePlugin([
                {
                  name: 'fake',
                  create: () => {
                    throw boom
                  },
                },
              ]),
            ],
          }),
      )
      expect(error).toBeInstanceOf(PluginLoadError)
      expect((error as Error).message).toContain('@acme/fake')
      expect((error as Error).message).toContain('"fake"')
      expect((error as Error).cause).toBe(boom)
    })

    it('rejects a created value that is not a driver', () => {
      const error = thrown(
        () =>
          new DeviceRegistry(inventoryWith('fake'), {
            plugins: [
              fakePlugin([
                {
                  name: 'fake',
                  create: () => ({ name: 'fake' }) as unknown as MockDriver,
                },
              ]),
            ],
          }),
      )
      expect(error).toBeInstanceOf(PluginLoadError)
      expect((error as Error).message).toContain('@acme/fake')
      expect((error as Error).message).toContain('"fake"')
    })

    it('ignores inventory plugins: in the constructor', () => {
      const inventory = {
        ...inventoryWith('mock'),
        plugins: ['@acme/not-installed'],
      }
      expect(new DeviceRegistry(inventory).getDevice('lamp')).toBeDefined()
    })

    it('load imports plugins: entries relative to the YAML file', async () => {
      writeFileSync(join(tempDir, 'plugin.mjs'), PLUGIN_MODULE)
      const registry = await DeviceRegistry.load(
        writeTempYaml(FILE_DRIVER_YAML),
      )
      expect(registry.getDevice('lamp')!.driver.name).toBe('file')
    })

    it('load resolves a relative YAML path', async () => {
      writeFileSync(join(tempDir, 'plugin.mjs'), PLUGIN_MODULE)
      const path = writeTempYaml(FILE_DRIVER_YAML)
      const registry = await DeviceRegistry.load(relative(process.cwd(), path))
      expect(registry.getDevice('lamp')!.driver.name).toBe('file')
    })

    it('load uses a code plugin instead of importing a YAML entry with the same name', async () => {
      const path = writeTempYaml(`
plugins:
  - '@acme/fake'
drivers:
  fake: {}
rooms:
  - living_room
devices:
  - id: lamp
    type: light
    room: living_room
    name: Lamp
    driver: fake
    properties:
      power:
        type: boolean
    actions: []
`)
      const registry = await DeviceRegistry.load(path, {
        plugins: [fakePlugin()],
      })
      expect(registry.getDevice('lamp')).toBeDefined()
    })

    it.each(['plugins: foo', 'plugins: [""]', 'plugins: [1]'])(
      'rejects a malformed plugins: field (%s)',
      async field => {
        const path = writeTempYaml(`${field}\n${TEST_YAML}`)
        const error = await rejected(DeviceRegistry.load(path))
        expect(error).toBeInstanceOf(PluginLoadError)
        expect((error as Error).message).toBe(
          `"plugins" in ${path} must be a list of package names or paths`,
        )
      },
    )

    it('reports an unknown driver with the available names', async () => {
      const path = writeTempYaml(`
drivers:
  zigbee: {}
rooms: []
devices: []
`)
      const error = await rejected(DeviceRegistry.load(path))
      expect(error).not.toBeInstanceOf(PluginLoadError)
      expect((error as Error).message).toMatch(/Unknown driver: "zigbee"/)
      expect((error as Error).message).toContain('Available: mock')
    })

    it('exposes config schemas of every available driver', () => {
      const schema = {
        type: 'object',
        properties: { port: { type: 'string' } },
      }
      const registry = new DeviceRegistry(inventoryWith('mock'), {
        plugins: [
          fakePlugin([
            {
              name: 'serial',
              create: () => new MockDriver(),
              configSchema: schema,
            },
            { name: 'plain', create: () => new MockDriver() },
          ]),
        ],
      })
      const schemas = registry.getDriverSchemas()
      expect(schemas['serial']).toEqual(schema)
      expect(schemas['mock']).toEqual({
        type: 'object',
        properties: {
          latency: {
            type: 'number',
            minimum: 0,
            description: 'Simulated latency in milliseconds',
          },
        },
        additionalProperties: true,
      })
      expect(Object.keys(schemas)).not.toContain('plain')
    })
  })
})
