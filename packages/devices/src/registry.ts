import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import yaml from 'js-yaml'
import type { InventoryYaml, Device, DeviceEntry } from './types.js'
import type { DeviceDriver } from './drivers/interface.js'
import { MockDriver } from './drivers/mock.js'
import { extractPromptDefinitions } from './prompt.js'
import type { PromptDefinitions } from './prompt.js'
import { assertDriver, assertPlugin } from './plugins/check.js'
import { PluginLoadError } from './plugins/errors.js'
import { unknownDriverMessage } from './plugins/hints.js'
import { loadPluginEntries } from './plugins/load.js'
import type { SkippedCandidate } from './plugins/resolve.js'
import type {
  ApprovalChannelPluginEntry,
  OpenNestPlugin,
} from './plugins/types.js'

export interface DeviceRegistryOptions {
  plugins?: readonly OpenNestPlugin[]
}

// Where a plugin of a registry comes from.
export interface PluginProvenance {
  // The plugin's `name`.
  name: string
  source: 'code' | 'inventory'
  // Inventory plugins only: the `plugins:` entry, the imported file and the
  // `version` of its package.json, when there is one.
  entry?: string
  file?: string
  version?: string
  // Candidates found but skipped (version, trust); empty for code plugins.
  skipped: SkippedCandidate[]
}

// An approval channel provided by a plugin.
export interface ApprovalChannelFactory {
  entry: ApprovalChannelPluginEntry
  plugin: string
}

const BUILT_IN = 'built-in'

interface DriverSource {
  create(): DeviceDriver
  configSchema?: Record<string, unknown>
  // `built-in` or the name of the plugin providing the driver.
  source: string
}

const BUILT_IN_DRIVERS: ReadonlyArray<[string, Omit<DriverSource, 'source'>]> =
  [
    [
      'mock',
      {
        create: () => new MockDriver(),
        configSchema: {
          type: 'object',
          properties: {
            latency: {
              type: 'number',
              minimum: 0,
              description: 'Simulated latency in milliseconds',
            },
          },
          additionalProperties: true,
        },
      },
    ],
  ]

export class DeviceRegistry {
  private devices: Device[] = []
  private drivers = new Map<string, DeviceDriver>()
  private inventory: InventoryYaml
  private initPromises: Promise<void>[] = []
  private readonly available: Map<string, DriverSource>
  private provenance: PluginProvenance[]
  private readonly approvalChannels: Map<string, ApprovalChannelFactory>

  // Reads the inventory at `path` (relative paths are resolved against the
  // current directory), then imports its `plugins:` entries from the YAML
  // directory. A plugin passed in `options.plugins` wins over an entry with
  // the same name (whatever its version range), which is then not imported.
  static async load(
    path: string,
    options: DeviceRegistryOptions = {},
  ): Promise<DeviceRegistry> {
    const absPath = resolve(path)
    const raw = await readFile(absPath, 'utf-8')
    const inventory = parseInventory(raw, absPath)
    const entries = checkPluginEntries(inventory.plugins, path)
    const codePlugins = options.plugins ?? []
    const loaded = await loadPluginEntries(
      entries,
      dirname(absPath),
      new Set(codePlugins.map(plugin => plugin.name)),
    )
    const registry = new DeviceRegistry(inventory, {
      plugins: [...codePlugins, ...loaded.map(({ plugin }) => plugin)],
    })
    // The constructor saw them all as code plugins.
    registry.provenance = [
      ...codeProvenance(codePlugins),
      ...loaded.map(({ plugin, ...origin }): PluginProvenance => ({
        name: plugin.name,
        source: 'inventory',
        ...origin,
      })),
    ]
    return registry
  }

  // Uses the built-in drivers and `options.plugins` only: `inventory.plugins`
  // is ignored (see `load`).
  constructor(inventory: InventoryYaml, options: DeviceRegistryOptions = {}) {
    this.inventory = inventory
    this.available = buildDriverTable(options.plugins ?? [])
    this.approvalChannels = buildApprovalChannelTable(options.plugins ?? [])
    this.provenance = codeProvenance(options.plugins ?? [])
    try {
      this.initDrivers(inventory)
      this.initDevices(inventory)
    } catch (error) {
      // Nobody gets this registry to close: release the drivers already
      // created (an open websocket would keep the process alive), then
      // rethrow the original error.
      this.close().catch(() => {})
      throw error
    }
  }

  getDevices(): Device[] {
    return this.devices
  }

  getDevice(id: string): Device | undefined {
    return this.devices.find(d => d.id === id)
  }

  getDriver(name: string): DeviceDriver | undefined {
    return this.drivers.get(name)
  }

  // The `configSchema` of every available driver that declares one, used in
  // `drivers:` or not. Descriptive only: never enforced.
  getDriverSchemas(): Record<string, Record<string, unknown>> {
    const schemas: Record<string, Record<string, unknown>> = {}
    for (const [name, { configSchema }] of this.available) {
      if (configSchema !== undefined) schemas[name] = configSchema
    }
    return schemas
  }

  // The approval channels provided by plugins, in plugin order (code plugins
  // first, then inventory plugins), with the name of the plugin providing each.
  getApprovalChannelFactories(): Map<string, ApprovalChannelFactory> {
    return new Map(this.approvalChannels)
  }

  // The plugins of this registry: those passed in code first, then those
  // imported from the inventory, in `plugins:` order.
  getPluginProvenance(): PluginProvenance[] {
    return this.provenance.map(p => ({
      ...p,
      skipped: p.skipped.map(s => ({ ...s })),
    }))
  }

  // The parsed inventory, unknown sections (e.g. `middlewares`) included.
  getInventory(): Readonly<InventoryYaml> {
    return this.inventory
  }

  getPromptDefinitions(): PromptDefinitions {
    return extractPromptDefinitions(this.inventory)
  }

  async whenReady(): Promise<void> {
    await Promise.all(this.initPromises)
    const readiness = [...this.drivers.values()].map(driver =>
      driver.whenReady?.(),
    )
    await Promise.all(readiness)
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.initPromises)
    const closings = [...this.drivers.values()].map(driver => driver.close())
    await Promise.all(closings)
  }

  private initDrivers(inventory: InventoryYaml): void {
    for (const [name, config] of Object.entries(inventory.drivers)) {
      const entry = this.available.get(name)
      if (!entry) {
        throw new Error(unknownDriverMessage(name, [...this.available.keys()]))
      }
      const driver = createDriver(name, entry)

      const deviceInitConfigs: Record<string, Record<string, unknown>> = {}
      for (const device of inventory.devices) {
        if (device.driver === name && device.init) {
          deviceInitConfigs[device.id] = device.init
        }
      }
      const initPromise = driver.init(config, deviceInitConfigs)
      initPromise.catch(() => {})
      this.initPromises.push(initPromise)
      this.drivers.set(name, driver)
    }
  }

  private initDevices(inventory: InventoryYaml): void {
    for (const entry of inventory.devices) {
      const driver = this.drivers.get(entry.driver)
      if (!driver) {
        throw new Error(
          `Device "${entry.id}" references unknown driver "${entry.driver}"`,
        )
      }
      this.devices.push(this.buildDevice(entry, driver))
    }
  }

  private buildDevice(entry: DeviceEntry, driver: DeviceDriver): Device {
    const driverConfig: Record<string, unknown> = {
      properties: entry.properties,
      actions: entry.actions,
    }
    driver.validateDeviceConfig?.(entry.id, driverConfig)
    return {
      id: entry.id,
      type: entry.type,
      room: entry.room,
      name: entry.name,
      driver,
      driverConfig,
      ...(entry.owners ? { owners: entry.owners } : {}),
      ...(entry.tags ? { tags: entry.tags } : {}),
    }
  }
}

function buildDriverTable(
  plugins: readonly OpenNestPlugin[],
): Map<string, DriverSource> {
  const table = new Map<string, DriverSource>()
  const add = (name: string, entry: DriverSource): void => {
    const existing = table.get(name)
    if (existing) {
      throw new PluginLoadError(
        `driver "${name}" is provided by both ${existing.source} and ${entry.source}`,
      )
    }
    table.set(name, entry)
  }
  for (const [name, entry] of BUILT_IN_DRIVERS) {
    add(name, { ...entry, source: BUILT_IN })
  }
  // The same object may be reached twice, e.g. passed in code and also listed
  // by path in the YAML.
  for (const value of new Set(plugins)) {
    const plugin = assertPlugin(value, 'options.plugins')
    for (const entry of plugin.drivers ?? []) {
      const { name, configSchema } = entry
      add(name, {
        // Called on the plugin's own entry, which `create` may use as `this`.
        create: () => entry.create(),
        ...(configSchema !== undefined ? { configSchema } : {}),
        source: plugin.name,
      })
    }
  }
  return table
}

function buildApprovalChannelTable(
  plugins: readonly OpenNestPlugin[],
): Map<string, ApprovalChannelFactory> {
  const table = new Map<string, ApprovalChannelFactory>()
  for (const value of new Set(plugins)) {
    const plugin = assertPlugin(value, 'options.plugins')
    for (const entry of plugin.approvalChannels ?? []) {
      const existing = table.get(entry.name)
      if (existing) {
        throw new PluginLoadError(
          `approval channel "${entry.name}" is provided by both ${existing.plugin} and ${plugin.name}`,
        )
      }
      table.set(entry.name, { entry, plugin: plugin.name })
    }
  }
  return table
}

function codeProvenance(
  plugins: readonly OpenNestPlugin[],
): PluginProvenance[] {
  return [...new Set(plugins)].map(({ name }) => ({
    name,
    source: 'code',
    skipped: [],
  }))
}

function createDriver(name: string, entry: DriverSource): DeviceDriver {
  if (entry.source === BUILT_IN) return entry.create()
  let value: unknown
  try {
    value = entry.create()
  } catch (cause) {
    throw new PluginLoadError(
      `plugin ${entry.source} failed to create driver "${name}"`,
      { cause },
    )
  }
  return assertDriver(value, entry.source, name)
}

function parseInventory(raw: string, absPath: string): InventoryYaml {
  const document = yaml.load(raw)
  if (
    typeof document !== 'object' ||
    document === null ||
    Array.isArray(document)
  ) {
    throw new Error(`Inventory ${absPath} must be a YAML mapping`)
  }
  return document as InventoryYaml
}

function checkPluginEntries(value: unknown, path: string): string[] {
  if (value === undefined) return []
  if (
    !Array.isArray(value) ||
    !value.every(entry => typeof entry === 'string' && entry !== '')
  ) {
    throw new PluginLoadError(
      `"plugins" in ${path} must be a list of package names or paths`,
    )
  }
  return value as string[]
}
