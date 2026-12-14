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
