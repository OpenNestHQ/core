import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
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
  describe('getInventory', () => {
    it('exposes the parsed inventory, unknown sections included', async () => {
      const path = writeTempYaml(
        `${TEST_YAML}\ntimezone: Europe/Paris\nmiddlewares:\n  - use: block\n`,
      )
      const registry = await DeviceRegistry.load(path)
      const inventory = registry.getInventory()

      expect(inventory.timezone).toBe('Europe/Paris')
      expect(inventory.middlewares).toEqual([{ use: 'block' }])
      expect(inventory.devices).toHaveLength(2)
    })
  })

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

    it.each([
      ['an empty file', ''],
      ['a null document', 'null\n'],
      ['a scalar document', 'just a string\n'],
      ['a sequence document', '- mock\n'],
    ])('should reject %s', async (_label, content) => {
      const path = writeTempYaml(content)
      const error = await rejected(DeviceRegistry.load(path))
      expect(error).not.toBeInstanceOf(TypeError)
      expect((error as Error).message).toBe(
        `Inventory ${path} must be a YAML mapping`,
      )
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

  describe('failed construction', () => {
    function pluginWith(driver: MockDriver): OpenNestPlugin {
      return fakePlugin([{ name: 'fake', create: () => driver }])
    }

    it('closes the drivers already created when a later driver is unknown', async () => {
      const driver = new MockDriver()
      const close = vi.spyOn(driver, 'close')
      const inventory = inventoryWith('fake')
      inventory.drivers['zigbee'] = {}

      expect(
        () => new DeviceRegistry(inventory, { plugins: [pluginWith(driver)] }),
      ).toThrow(/Unknown driver: "zigbee"/)
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    })

    it('closes the drivers when a device config is rejected', async () => {
      const driver = Object.assign(new MockDriver(), {
        validateDeviceConfig: () => {
          throw new Error('bad binding')
        },
      })
      const close = vi.spyOn(driver, 'close')

      expect(
        () =>
          new DeviceRegistry(inventoryWith('fake'), {
            plugins: [pluginWith(driver)],
          }),
      ).toThrow('bad binding')
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    })

    it('keeps the original error when closing a driver fails', async () => {
      const driver = new MockDriver()
      const close = vi
        .spyOn(driver, 'close')
        .mockRejectedValue(new Error('close failed'))
      const inventory = inventoryWith('fake')
      inventory.drivers['zigbee'] = {}

      expect(
        () => new DeviceRegistry(inventory, { plugins: [pluginWith(driver)] }),
      ).toThrow(/Unknown driver: "zigbee"/)
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
      // Let the rejected close() settle: an unhandled rejection fails the run.
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    it('load closes the drivers when the inventory is rejected', async () => {
      const driver = new MockDriver()
      const close = vi.spyOn(driver, 'close')
      const path = writeTempYaml(`
drivers:
  fake: {}
  zigbee: {}
rooms: [living_room]
devices: []
`)

      const error = await rejected(
        DeviceRegistry.load(path, { plugins: [pluginWith(driver)] }),
      )
      expect((error as Error).message).toMatch(/Unknown driver: "zigbee"/)
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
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

    it('calls create() on the plugin entry, keeping its this', async () => {
      const entry = {
        name: 'fake',
        opts: { power: true },
        create() {
          const driver = new MockDriver()
          driver.seed('lamp', this.opts)
          return driver
        },
      }
      const registry = new DeviceRegistry(inventoryWith('fake'), {
        plugins: [fakePlugin([entry])],
      })
      const lamp = registry.getDevice('lamp')!
      expect(
        await lamp.driver.getProperty(lamp.id, 'power', lamp.driverConfig),
      ).toBe(true)
    })

    it('accepts the same plugin object passed twice', () => {
      const plugin = fakePlugin()
      const registry = new DeviceRegistry(inventoryWith('fake'), {
        plugins: [plugin, plugin],
      })
      expect(registry.getDevice('lamp')).toBeDefined()
    })

    it('load accepts a plugin passed in code and listed by path in the YAML', async () => {
      const file = join(tempDir, 'plugin.mjs')
      writeFileSync(file, PLUGIN_MODULE)
      const module = (await import(pathToFileURL(file).href)) as {
        default: OpenNestPlugin
      }
      const registry = await DeviceRegistry.load(
        writeTempYaml(FILE_DRIVER_YAML),
        { plugins: [module.default] },
      )
      expect(registry.getDevice('lamp')!.driver.name).toBe('file')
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

    it('names @opennest/plugin-homeassistant when homeassistant is not provided', async () => {
      const path = writeTempYaml(`
drivers:
  homeassistant:
    url: http://homeassistant.local:8123
    token: test-token
rooms: []
devices: []
`)
      const error = await rejected(DeviceRegistry.load(path))
      expect((error as Error).message).toMatch(
        /Unknown driver: "homeassistant"/,
      )
      expect((error as Error).message).toContain(
        'npm install @opennest/plugin-homeassistant',
      )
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

  describe('approval channel factories', () => {
    const create = () => ({
      channel: {} as never,
      approvers: [],
    })
    const channelPlugin = (name: string, channels: unknown[]) =>
      ({ apiVersion: 1, name, approvalChannels: channels }) as never

    it('lists the factories by name with their plugin', () => {
      const registry = new DeviceRegistry(inventoryWith('mock'), {
        plugins: [channelPlugin('@acme/push', [{ name: 'push', create }])],
      })
      const factories = registry.getApprovalChannelFactories()
      expect(factories.get('push')?.plugin).toBe('@acme/push')
      expect(factories.get('push')?.entry.name).toBe('push')
      expect(registry.getApprovalChannelFactories()).not.toBe(factories)
    })

    it('rejects two plugins providing the same channel', () => {
      expect(
        () =>
          new DeviceRegistry(inventoryWith('mock'), {
            plugins: [
              channelPlugin('@acme/a', [{ name: 'push', create }]),
              channelPlugin('@acme/b', [{ name: 'push', create }]),
            ],
          }),
      ).toThrow(/"push".*@acme\/a.*@acme\/b/)
    })

    it('rejects the reserved name elicitation', () => {
      expect(
        () =>
          new DeviceRegistry(inventoryWith('mock'), {
            plugins: [
              channelPlugin('@acme/a', [{ name: 'elicitation', create }]),
            ],
          }),
      ).toThrow(PluginLoadError)
    })
  })

  describe('plugin provenance', () => {
    function installPlugin(base: string, version: string): string {
      const dir = join(tempDir, base, 'node_modules', 'acme-file')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ version, type: 'module', exports: './index.js' }),
      )
      writeFileSync(join(dir, 'index.js'), PLUGIN_MODULE)
      return dir
    }

    function yamlWithEntry(entry: string): string {
      return writeTempYaml(
        FILE_DRIVER_YAML.replace('./plugin.mjs', `'${entry}'`),
      )
    }

    it('is empty without plugins', () => {
      const registry = new DeviceRegistry(inventoryWith('mock'))
      expect(registry.getPluginProvenance()).toEqual([])
    })

    it('records code plugins in the provenance', () => {
      const plugin = fakePlugin()
      const other = fakePlugin([], '@acme/other')
      const registry = new DeviceRegistry(inventoryWith('fake'), {
        plugins: [plugin, other, plugin],
      })
      expect(registry.getPluginProvenance()).toEqual([
        { name: '@acme/fake', source: 'code', skipped: [] },
        { name: '@acme/other', source: 'code', skipped: [] },
      ])
    })

    it('returns a copy of the provenance', async () => {
      writeFileSync(join(tempDir, 'package.json'), '{}')
      installPlugin('.opennest/plugins', '1.0.0')
      installPlugin('.', '2.0.0')
      const registry = await DeviceRegistry.load(
        yamlWithEntry('acme-file@^2.0.0'),
      )
      const before = structuredClone(registry.getPluginProvenance())

      const returned = registry.getPluginProvenance()
      const first = returned[0]
      if (first === undefined) throw new Error('expected a plugin')
      first.name = 'changed'
      const skipped = first.skipped[0]
      if (skipped === undefined) throw new Error('expected a skipped copy')
      skipped.reason = 'changed'
      first.skipped.push({ dir: '/x', reason: 'added' })
      returned.pop()

      expect(registry.getPluginProvenance()).toEqual(before)
    })

    it('records inventory plugins with entry, file and version', async () => {
      const dir = join(tempDir, 'plugin-dir')
      mkdirSync(dir)
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          version: '1.2.3',
          type: 'module',
          exports: './index.js',
        }),
      )
      writeFileSync(join(dir, 'index.js'), PLUGIN_MODULE)

      const registry = await DeviceRegistry.load(
        yamlWithEntry('./plugin-dir'),
        { plugins: [fakePlugin()] },
      )

      expect(registry.getPluginProvenance()).toEqual([
        { name: '@acme/fake', source: 'code', skipped: [] },
        {
          name: '@acme/file',
          source: 'inventory',
          entry: './plugin-dir',
          file: join(dir, 'index.js'),
          version: '1.2.3',
          skipped: [],
        },
      ])
    })

    it('records skipped candidates', async () => {
      writeFileSync(join(tempDir, 'package.json'), '{}')
      const mismatched = installPlugin('.opennest/plugins', '1.0.0')
      const matching = installPlugin('.', '2.0.0')

      const registry = await DeviceRegistry.load(
        yamlWithEntry('acme-file@^2.0.0'),
      )

      expect(registry.getPluginProvenance()).toEqual([
        {
          name: '@acme/file',
          source: 'inventory',
          entry: 'acme-file@^2.0.0',
          file: join(matching, 'index.js'),
          version: '2.0.0',
          skipped: [
            {
              dir: mismatched,
              reason: 'version 1.0.0 does not satisfy ^2.0.0',
            },
          ],
        },
      ])
    })
  })
})
