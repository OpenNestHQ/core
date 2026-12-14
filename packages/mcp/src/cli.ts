#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { DeviceRegistry } from '@opennest/devices'
import type { Device, InventoryYaml } from '@opennest/devices'
import { HAWebSocketClient, toHaWsUrl } from '@opennest/plugin-homeassistant'
import { parseRules } from '@opennest/rules'
import type { Rules } from '@opennest/rules'
import { createApprovalMiddleware, OpenNestClient } from '@opennest/sdk'
import { compareAssurance, strongestLevel } from '@opennest/vm'
import type { AssuranceLevel, PlannedAction } from '@opennest/vm'
import type { HumanApprovalChannel } from './approval/channel.js'
import {
  createHAActionSource,
  createHomeAssistantChannel,
} from './approval/homeassistant.js'
import { levelFor, parseApprovalConfig } from './approval/policy.js'
import type {
  ApprovalConfig,
  HomeAssistantApprovalConfig,
} from './approval/policy.js'
import { DEFAULT_MAX_FAILED_RESUMES } from './runtime.js'
import { createOpenNestServer } from './server.js'
import type { DeviceResourceEntry } from './server.js'

export class CliConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliConfigError'
  }
}

export interface CliConfig {
  yamlPath: string
  maxFailedResumes: number
}

type Env = Record<string, string | undefined>

export function resolveConfig(env: Env): CliConfig {
  const yamlPath = env.OPENNEST_YAML ?? 'opennest.yaml'
  const rawMax = env.OPENNEST_MAX_FAILED_RESUMES
  let maxFailedResumes = DEFAULT_MAX_FAILED_RESUMES
  if (rawMax !== undefined) {
    if (!/^\d+$/.test(rawMax) || Number(rawMax) < 1) {
      throw new CliConfigError(
        `Invalid OPENNEST_MAX_FAILED_RESUMES "${rawMax}": expected an integer >= 1.`,
      )
    }
    maxFailedResumes = Number(rawMax)
  }
  return { yamlPath, maxFailedResumes }
}

function keysOf(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
  }
  if (typeof value === 'object' && value !== null) return Object.keys(value)
  return null
}

/** Snapshot registry devices for the `opennest://devices` resource. */
export function toDeviceEntries(devices: Device[]): DeviceResourceEntry[] {
  return devices.map(device => {
    const properties = keysOf(device.driverConfig.properties)
    const actions = keysOf(device.driverConfig.actions)
    return {
      id: device.id,
      type: device.type,
      room: device.room,
      name: device.name,
      ...(device.owners !== undefined ? { owners: device.owners } : {}),
      ...(device.tags !== undefined ? { tags: device.tags } : {}),
      // Omitted unless the driverConfig exposes both lists reliably.
      ...(properties !== null && actions !== null
        ? { capabilities: { properties, actions } }
        : {}),
    }
  })
}

// stdout is reserved for the MCP protocol: this goes to stderr.
function printProvenance(registry: DeviceRegistry): void {
  for (const plugin of registry.getPluginProvenance()) {
    if (plugin.source !== 'inventory') continue
    const { name, version, file, skipped } = plugin
    console.error(
      `OpenNest plugin ${name}${version ? ` ${version}` : ''} loaded from ${file}`,
    )
    for (const { dir, reason } of skipped) {
      console.error(`  skipped ${dir}: ${reason}`)
    }
  }
}

// Names, kinds and conditions only: the rule config (secrets) is never printed.
function printRules(rules: Rules): void {
  for (const { name, use, when } of rules.summaries) {
    // A multi-line YAML condition stays on one stderr line.
    const condition = when?.trim().split(/\s+/).join(' ')
    console.error(
      `OpenNest rule ${name} (${use})${condition ? ` when ${condition}` : ''}`,
    )
  }
}

export interface CliOptions {
  /** Called once the transport closed and the client was released. */
  onClosed?: () => void
}

interface YamlSyntaxError extends Error {
  reason?: unknown
  mark?: { line?: number; column?: number }
}

/**
 * A YAML syntax error is reported by reason and position only: the message
 * of js-yaml quotes the source around the error, which may hold a token.
 */
function loadFailure(yamlPath: string, error: unknown): CliConfigError {
  if (!(error instanceof Error) || error.name !== 'YAMLException') {
    return new CliConfigError(
      `Failed to load inventory ${yamlPath}: ${(error as Error).message}`,
    )
  }
  const { reason, mark } = error as YamlSyntaxError
  if (typeof reason !== 'string') {
    return new CliConfigError(
      `Failed to load inventory ${yamlPath}: the file could not be parsed`,
    )
  }
  const position =
    typeof mark?.line === 'number' && typeof mark.column === 'number'
      ? ` (line ${mark.line + 1}, column ${mark.column + 1})`
      : ''
  return new CliConfigError(
    `Failed to load inventory ${yamlPath}: ${reason}${position}`,
  )
}

/** The strongest level any write to the device needs, or `false`. */
function deviceLevel(
  config: ApprovalConfig,
  device: Device,
): AssuranceLevel | false {
  const actions = keysOf(device.driverConfig.actions) ?? []
  const properties = keysOf(device.driverConfig.properties) ?? []
  const target = device as unknown as PlannedAction['device']
  const probes: PlannedAction[] = [
    ...actions.map(
      method => ({ kind: 'invoke_action', device: target, method }) as const,
    ),
    ...properties.map(
      property =>
        ({
          kind: 'set_property',
          device: target,
          property,
          value: { kind: 'string', value: '' },
        }) as PlannedAction,
    ),
  ]
  if (probes.length === 0) {
    // Nothing declared: judge a write with no name, so type rules apply.
    probes.push({ kind: 'invoke_action', device: target, method: '' })
  }
  const levels = probes
    .map(probe => levelFor(config, probe))
    .filter((level): level is AssuranceLevel => level !== false)
  return levels.length === 0 ? false : strongestLevel(levels)
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many
}

/**
 * Startup warnings about sensitive devices no approval can reach. They name
 * owners and device ids only, never a token or a notify service.
 */
export function approvalWarnings(
  config: ApprovalConfig,
  devices: Device[],
): string[] {
  const sensitive = devices
    .map(device => ({ device, level: deviceLevel(config, device) }))
    .filter(
      (entry): entry is { device: Device; level: AssuranceLevel } =>
        entry.level !== false,
    )
  if (sensitive.length === 0) return []
  const notify = config.homeassistant?.notify
  if (notify === undefined) {
    // Elicitation can still take `client_elicitation`; nothing takes more.
    const refused = sensitive.filter(
      ({ level }) => compareAssurance(level, 'client_elicitation') > 0,
    ).length
    if (refused === 0) return []
    return [
      `Approval warning: ${refused} sensitive ${plural(refused, 'device', 'devices')}, no approval channel: ${plural(refused, 'its', 'their')} writes will be refused.`,
    ]
  }
  const warnings: string[] = []
  const unowned = sensitive
    .filter(({ device }) => (device.owners ?? []).length === 0)
    .map(({ device }) => device.id)
  if (unowned.length > 0 && notify.default === undefined) {
    warnings.push(
      `Approval warning: sensitive ${plural(unowned.length, 'device', 'devices')} ${unowned.join(', ')} ${plural(unowned.length, 'has', 'have')} no owners and approval.homeassistant.notify.default is not set: approvals for ${plural(unowned.length, 'it', 'them')} cannot be sent.`,
    )
  }
  const unreachable = new Map<string, string[]>()
  for (const { device } of sensitive) {
    for (const owner of new Set(device.owners ?? [])) {
      if (Object.hasOwn(notify.owners, owner)) continue
      unreachable.set(owner, [...(unreachable.get(owner) ?? []), device.id])
    }
  }
  for (const [owner, ids] of unreachable) {
    const many = ids.length > 1
    warnings.push(
      `Approval warning: owner ${JSON.stringify(owner)} of sensitive ${many ? 'devices' : 'device'} ${ids.join(', ')} has no entry in approval.homeassistant.notify.owners: approvals for ${many ? 'these devices' : 'this device'} cannot be sent to them.`,
    )
  }
  return warnings
}

function readApprovalConfig(raw: unknown, yamlPath: string): ApprovalConfig {
  try {
    return parseApprovalConfig(raw)
  } catch (error) {
    throw new CliConfigError(
      `Invalid approval section in ${yamlPath}: ${(error as Error).message}`,
    )
  }
}

interface HomeAssistantSettings {
  url: string
  token: string
  config: HomeAssistantApprovalConfig
}

/**
 * What the Home Assistant channel needs, when the `approval` section
 * configures it. Opens no connection.
 */
function homeAssistantSettings(
  { homeassistant }: ApprovalConfig,
  inventory: Readonly<InventoryYaml>,
): HomeAssistantSettings | undefined {
  if (homeassistant === undefined) return undefined
  const { url, token } = inventory.drivers?.homeassistant ?? {}
  if (typeof url !== 'string' || !url || typeof token !== 'string' || !token) {
    throw new CliConfigError(
      'approval.homeassistant needs the homeassistant driver (url and token) in drivers',
    )
  }
  return { url, token, config: homeassistant }
}

/** The configured channels, and how to close what they opened. */
function openApprovalChannels(settings: HomeAssistantSettings | undefined): {
  channels: HumanApprovalChannel[]
  close: () => Promise<void>
} {
  if (settings === undefined) return { channels: [], close: async () => {} }
  if (settings.config.mode === 'code') {
    return {
      channels: [createHomeAssistantChannel(settings)],
      close: async () => {},
    }
  }
  // Button taps arrive as events, on a connection of the channel's own.
  const socket = new HAWebSocketClient({
    url: toHaWsUrl(settings.url.replace(/\/+$/, '')),
    token: settings.token,
  })
  const actions = createHAActionSource(socket)
  const channel = createHomeAssistantChannel({ ...settings, actions })
  socket.start()
  return { channels: [channel], close: () => socket.close() }
}

/** Resolves once the server is connected; returns an idempotent shutdown. */
export async function runCli(
  env: Env,
  options: CliOptions = {},
): Promise<() => Promise<void>> {
  const { yamlPath, maxFailedResumes } = resolveConfig(env)
  if (!existsSync(yamlPath)) {
    throw new CliConfigError(
      `Inventory file not found: ${yamlPath}. Set OPENNEST_YAML to your inventory path (default: ./opennest.yaml).`,
    )
  }

  let registry: DeviceRegistry
  try {
    registry = await DeviceRegistry.load(yamlPath)
  } catch (error) {
    throw loadFailure(yamlPath, error)
  }

  printProvenance(registry)

  const inventory = registry.getInventory()
  let rules: Rules
  try {
    rules = parseRules(inventory.middlewares, {
      timezone: inventory.timezone,
      env,
    })
  } catch (error) {
    await registry.close().catch(() => {})
    throw new CliConfigError(
      `Invalid middlewares in ${yamlPath}: ${(error as Error).message}`,
    )
  }
  printRules(rules)

  let config: ApprovalConfig
  let homeAssistant: HomeAssistantSettings | undefined
  try {
    const { approval } = inventory as Readonly<
      InventoryYaml & { approval?: unknown }
    >
    config = readApprovalConfig(approval, yamlPath)
    homeAssistant = homeAssistantSettings(config, inventory)
  } catch (error) {
    await registry.close().catch(() => {})
    throw error
  }

  const devices = toDeviceEntries(registry.getDevices())
  // stdout is reserved for the MCP protocol: diagnostics go to stderr.
  for (const warning of approvalWarnings(config, registry.getDevices())) {
    console.error(warning)
  }
  const client = new OpenNestClient({
    devices: registry,
    middleware: [
      ...rules.middleware,
      createApprovalMiddleware({
        requireApproval: action => levelFor(config, action),
      }),
    ],
  })
  try {
    await client.whenReady()
  } catch (error) {
    throw new CliConfigError(
      `Failed to initialize devices from ${yamlPath}: ${(error as Error).message}`,
    )
  }

  // Opened once the devices are ready: a failed start leaves nothing open.
  const approval = openApprovalChannels(homeAssistant)

  // Best-effort: diagnostics go to stderr, never stdout.
  const closeOrReport = (what: string, close: Promise<void>): Promise<void> =>
    close.catch((error: unknown) => {
      console.error(`Failed to close ${what}: ${(error as Error).message}`)
    })

  let closing: Promise<unknown> | null = null
  const shutdown = async (): Promise<void> => {
    closing ??= Promise.all([
      closeOrReport('devices', client.close()),
      closeOrReport('the approval connection', approval.close()),
    ])
    await closing
  }

  const server = createOpenNestServer({
    client,
    devices,
    maxFailedResumes,
    takeAdjustments: rules.takeAdjustments,
    approval: {
      channels: approval.channels,
      inlineWaitMs: config.inlineWaitSeconds * 1000,
    },
  })
  // The host closing stdin closes the transport: release the drivers.
  server.server.onclose = () => {
    void shutdown().then(() => options.onClosed?.())
  }
  const transport = new StdioServerTransport()
  await server.connect(transport)
  process.stdin.once('end', () => {
    void server.close()
  })
  return shutdown
}

function isEntryPoint(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  runCli(process.env, { onClosed: () => process.exit(0) })
    .then(shutdown => {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          void shutdown().then(() => process.exit(0))
        })
      }
    })
    .catch((error: unknown) => {
      // stdout is reserved for the MCP protocol: diagnostics go to stderr.
      console.error((error as Error).message ?? String(error))
      process.exit(1)
    })
}
