import type { DeviceDriver } from '../drivers/interface.js'
import { PluginLoadError } from './errors.js'
import { PLUGIN_API_VERSION } from './types.js'
import type { OpenNestPlugin } from './types.js'

const PLUGIN_KEYS = new Set([
  'apiVersion',
  'name',
  'drivers',
  'approvalChannels',
])

const DRIVER_METHODS = [
  'init',
  'close',
  'getProperty',
  'setProperty',
  'executeAction',
] as const

// Checks a plugin by shape, not `instanceof`: it may come from another copy of
// this package. `source` is where it was declared, for the messages.
export function assertPlugin(value: unknown, source: string): OpenNestPlugin {
  if (!isObject(value)) {
    throw new PluginLoadError(
      `plugin ${source} must export a plugin object as its default export`,
    )
  }
  // Checked first: a newer plugin may declare keys this version does not know.
  if (value['apiVersion'] !== PLUGIN_API_VERSION) {
    throw new PluginLoadError(
      `plugin ${source} has apiVersion ${JSON.stringify(value['apiVersion'])}, this version of @opennest/devices expects ${PLUGIN_API_VERSION}`,
    )
  }
  const name = value['name']
  if (!isName(name)) {
    throw new PluginLoadError(`plugin ${source} must have a non-empty "name"`)
  }
  const unknownKey = Object.keys(value).find(key => !PLUGIN_KEYS.has(key))
  if (unknownKey !== undefined) {
    throw new PluginLoadError(
      `plugin ${source} declares "${unknownKey}", not supported by this version of @opennest/devices`,
    )
  }
  assertDriverEntries(value['drivers'], name)
  assertApprovalChannelEntries(value['approvalChannels'], name)
  return value as unknown as OpenNestPlugin
}

// Checks what a plugin's `create()` returned.
export function assertDriver(
  value: unknown,
  pluginName: string,
  driverName: string,
): DeviceDriver {
  const label = `driver "${driverName}" of plugin ${pluginName}`
  if (!isObject(value)) {
    throw new PluginLoadError(`${label} is not an object`)
  }
  if (typeof value['name'] !== 'string') {
    throw new PluginLoadError(`${label} is missing the string "name"`)
  }
  const missing = DRIVER_METHODS.find(
    method => typeof value[method] !== 'function',
  )
  if (missing !== undefined) {
    throw new PluginLoadError(`${label} is missing the function "${missing}"`)
  }
  return value as unknown as DeviceDriver
}

function assertDriverEntries(drivers: unknown, pluginName: string): void {
  if (drivers === undefined) return
  if (!Array.isArray(drivers)) {
    throw new PluginLoadError(
      `plugin ${pluginName}: "drivers" must be an array`,
    )
  }
  drivers.forEach((entry: unknown, index) => {
    const position = `plugin ${pluginName}: drivers[${index}]`
    if (!isObject(entry)) {
      throw new PluginLoadError(`${position} must be an object`)
    }
    const name = entry['name']
    if (!isName(name)) {
      throw new PluginLoadError(`${position} must have a non-empty "name"`)
    }
    const label = `driver "${name}" of plugin ${pluginName}`
    if (typeof entry['create'] !== 'function') {
      throw new PluginLoadError(`${label} must have a "create" function`)
    }
    const schema = entry['configSchema']
    if (schema !== undefined && !isObject(schema)) {
      throw new PluginLoadError(
        `${label}: "configSchema" must be a plain object`,
      )
    }
  })
}

// Reserved for the MCP client elicitation channel.
const RESERVED_CHANNEL = 'elicitation'
const CHANNEL_KEYS = new Set(['name', 'create', 'configSchema'])

function assertApprovalChannelEntries(
  channels: unknown,
  pluginName: string,
): void {
  if (channels === undefined) return
  if (!Array.isArray(channels)) {
    throw new PluginLoadError(
      `plugin ${pluginName}: "approvalChannels" must be an array`,
    )
  }
  channels.forEach((entry: unknown, index) => {
    const position = `plugin ${pluginName}: approvalChannels[${index}]`
    if (!isObject(entry)) {
      throw new PluginLoadError(`${position} must be an object`)
    }
    const name = entry['name']
    if (!isName(name)) {
      throw new PluginLoadError(`${position} must have a non-empty "name"`)
    }
    const label = `approval channel "${name}" of plugin ${pluginName}`
    if (name === RESERVED_CHANNEL) {
      throw new PluginLoadError(
        `${label}: "${RESERVED_CHANNEL}" is reserved for the MCP client`,
      )
    }
    const unknownKey = Object.keys(entry).find(key => !CHANNEL_KEYS.has(key))
    if (unknownKey !== undefined) {
      throw new PluginLoadError(`${label} declares unknown key "${unknownKey}"`)
    }
    if (typeof entry['create'] !== 'function') {
      throw new PluginLoadError(`${label} must have a "create" function`)
    }
    const schema = entry['configSchema']
    if (schema !== undefined && !isObject(schema)) {
      throw new PluginLoadError(
        `${label}: "configSchema" must be a plain object`,
      )
    }
  })
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}
