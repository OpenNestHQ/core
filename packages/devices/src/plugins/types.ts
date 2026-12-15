import type { HumanApprovalChannel } from '@opennest/lang-core'
import type { DeviceDriver } from '../drivers/interface.js'
import type { InventoryYaml } from '../types.js'

export const PLUGIN_API_VERSION = 1

export interface DriverPluginEntry {
  name: string
  create(): DeviceDriver
  // JSON Schema of `drivers.<name>`. Descriptive only: never enforced by the
  // core.
  configSchema?: Record<string, unknown>
}

export interface ApprovalChannelInstance {
  channel: HumanApprovalChannel
  // Names of the people this channel can reach.
  approvers: string[]
  warnings?: string[]
  // Startup check of the config against the outside world (does each target
  // exist?), called once the devices are ready and before `start`. Each error
  // and warning is a full message starting with the config path
  // (`approval.channels.<name>...`); an error stops the startup. A check that
  // cannot run reports a warning, not an error.
  verify?(): Promise<{ errors: string[]; warnings: string[] }>
  // Opens connections; called once the devices are ready.
  start?(): void
  close?(): Promise<void>
}

export interface ApprovalChannelPluginEntry {
  // Key under `approval.channels`; `elicitation` is reserved.
  name: string
  create(input: {
    config: unknown
    inventory: InventoryYaml
  }): ApprovalChannelInstance
  // JSON Schema of `approval.channels.<name>`. Descriptive only.
  configSchema?: Record<string, unknown>
}

export interface OpenNestPlugin {
  apiVersion: number
  name: string
  drivers?: DriverPluginEntry[]
  approvalChannels?: ApprovalChannelPluginEntry[]
}
