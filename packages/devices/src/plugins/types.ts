import type { DeviceDriver } from '../drivers/interface.js'

export const PLUGIN_API_VERSION = 1

export interface DriverPluginEntry {
  name: string
  create(): DeviceDriver
  // JSON Schema of `drivers.<name>`. Descriptive only: never enforced by the
  // core.
  configSchema?: Record<string, unknown>
}

export interface OpenNestPlugin {
  apiVersion: number
  name: string
  drivers?: DriverPluginEntry[]
}
