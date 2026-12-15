#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { DeviceRegistry } from '@opennest/devices'
import type {
  ApprovalChannelInstance,
  Device,
  InventoryYaml,
} from '@opennest/devices'
import { parseApprovalSection, parseRules } from '@opennest/rules'
import type {
  ApprovalChannelInfo,
  ApprovalSection,
  Rules,
} from '@opennest/rules'
import { OpenNestClient } from '@opennest/sdk'
import { compareAssurance } from '@opennest/vm'
import type { ApprovalNeed, PlannedAction } from '@opennest/vm'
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

// One line per configured channel: name, level, answer path, plugin. Never
// its config (tokens, notify services).
function printChannels(created: readonly CreatedChannel[]): void {
  for (const { name, plugin, instance } of created) {
    const { level, answerPath } = instance.channel
    console.error(
      `OpenNest approval channel ${name} (${level}, ${answerPath}) from ${plugin}`,
    )
    for (const warning of instance.warnings ?? []) {
      console.error(`Approval warning: ${name}: ${warning}`)
    }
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

/** Device types the startup notice watches; information only, not a policy. */
const NOTICE_TYPES = ['lock', 'door', 'garage_door', 'alarm', 'alarm_panel']

/** The channel name of MCP elicitation, reserved in `approval.channels`. */
const ELICITATION = 'elicitation'

const ELICITATION_INFO: ApprovalChannelInfo = {
  name: ELICITATION,
  level: 'client_elicitation',
  answerPath: 'relayed',
  approvers: [],
}

type NeedOf = (action: PlannedAction) => ApprovalNeed | false

/**
 * The writes a device declares: each property set and each action invoked,
 * with no value (a condition on `value` is then false). A device declaring
 * nothing is judged on a write with no name, so rules on the device apply.
 */
function declaredWrites(device: Device): PlannedAction[] {
  const target = device as unknown as PlannedAction['device']
  const actions = keysOf(device.driverConfig.actions) ?? []
  const properties = keysOf(device.driverConfig.properties) ?? []
  const writes: PlannedAction[] = [
    ...actions.map(
      method => ({ kind: 'invoke_action', device: target, method }) as const,
    ),
    ...properties.map(
      property =>
        ({ kind: 'set_property', device: target, property }) as PlannedAction,
    ),
  ]
  if (writes.length === 0) {
    writes.push({ kind: 'invoke_action', device: target, method: '' })
  }
  return writes
}

/** What the declared writes of a device need, those needing nothing left out. */
function needsOf(needOf: NeedOf, device: Device): ApprovalNeed[] {
  return declaredWrites(device)
    .map(needOf)
    .filter((need): need is ApprovalNeed => need !== false)
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many
}

/**
 * One line per device of a watched type that no approve rule covers: the
 * agent can operate it with its own confirmation.
 */
export function approvalNotices(needOf: NeedOf, devices: Device[]): string[] {
  return devices
    .filter(
      device =>
        NOTICE_TYPES.includes(device.type) &&
        needsOf(needOf, device).length === 0,
    )
    .map(
      ({ id, type }) =>
        `OpenNest notice: ${id} (${type}) has no approve rule: the agent can operate it with its own confirmation.`,
    )
}

/** The configured channels that may carry `need`, by level and route. */
function carriers(
  need: ApprovalNeed,
  channels: readonly ApprovalChannelInfo[],
): ApprovalChannelInfo[] {
  const names = need.route?.channels
  return channels.filter(
    channel =>
      compareAssurance(channel.level, need.level) >= 0 &&
      (names === undefined || names.includes(channel.name)),
  )
}

/**
 * Whether some channel can carry `need`: a configured one, or elicitation
 * (the client's, at `client_elicitation` only) when the route allows it.
 */
function carried(
  need: ApprovalNeed,
  channels: readonly ApprovalChannelInfo[],
): boolean {
  if (carriers(need, channels).length > 0) return true
  const names = need.route?.channels
  return (
    compareAssurance('client_elicitation', need.level) >= 0 &&
    (names === undefined || names.includes(ELICITATION))
  )
}

function approversPaths(channels: readonly ApprovalChannelInfo[]): string {
  return channels
    .map(channel => `approval.channels.${channel.name}.approvers`)
    .join(' or ')
}

/**
 * Startup warnings about approvals no configured channel can send. They name
 * approvers, owners and device ids only, never a token or a notify service.
 * `channels` are the plugin channels (elicitation reaches nobody by name).
 */
export function approvalWarnings(
  needOf: NeedOf,
  devices: Device[],
  channels: readonly ApprovalChannelInfo[],
  defaultApprovers: readonly string[],
): string[] {
  const warnings: string[] = []
  const reachable = new Set(channels.flatMap(channel => channel.approvers))
  for (const name of new Set(defaultApprovers)) {
    if (reachable.has(name)) continue
    warnings.push(
      `Approval warning: default approver ${JSON.stringify(name)} is not reachable by any approval channel.`,
    )
  }

  const sensitive = devices
    .map(device => ({ device, needs: needsOf(needOf, device) }))
    .filter(({ needs }) => needs.length > 0)
  if (sensitive.length === 0) return warnings
  // Some need of these devices no channel can carry, elicitation included.
  const refused = sensitive.filter(({ needs }) =>
    needs.some(need => !carried(need, channels)),
  ).length
  if (refused > 0) {
    const its = plural(refused, 'its', 'their')
    const what = `${refused} sensitive ${plural(refused, 'device', 'devices')}`
    warnings.push(
      channels.length === 0
        ? `Approval warning: ${what}, no approval channel: ${its} writes will be refused.`
        : `Approval warning: ${what} ${plural(refused, 'needs', 'need')} an approval level no configured channel can carry: ${its} writes will be refused.`,
    )
  }
  if (channels.length === 0) return warnings

  const unowned: string[] = []
  // Per owner and channel list: the devices whose approvals cannot reach them.
  const unreachable = new Map<
    string,
    { owner: string; paths: string; ids: string[] }
  >()
  for (const { device, needs } of sensitive) {
    const owners = [...new Set(device.owners ?? [])]
    for (const need of needs) {
      // The rule names its approvers (checked at startup), or no channel is
      // strong enough (the runtime may still elicit): owners are not used.
      if (need.route?.approvers !== undefined) continue
      const eligible = carriers(need, channels)
      if (eligible.length === 0) continue
      if (owners.length === 0) {
        if (defaultApprovers.length === 0 && !unowned.includes(device.id)) {
          unowned.push(device.id)
        }
        continue
      }
      const paths = approversPaths(eligible)
      for (const owner of owners) {
        if (eligible.some(channel => channel.approvers.includes(owner))) {
          continue
        }
        const key = JSON.stringify([owner, paths])
        const entry = unreachable.get(key) ?? { owner, paths, ids: [] }
        if (!entry.ids.includes(device.id)) entry.ids.push(device.id)
        unreachable.set(key, entry)
      }
    }
  }
  if (unowned.length > 0) {
    warnings.push(
      `Approval warning: sensitive ${plural(unowned.length, 'device', 'devices')} ${unowned.join(', ')} ${plural(unowned.length, 'has', 'have')} no owners and approval.defaultApprovers is not set: approvals for ${plural(unowned.length, 'it', 'them')} cannot be sent.`,
    )
  }
  for (const { owner, paths, ids } of unreachable.values()) {
    const many = ids.length > 1
    warnings.push(
      `Approval warning: owner ${JSON.stringify(owner)} of sensitive ${many ? 'devices' : 'device'} ${ids.join(', ')} has no entry in ${paths}: approvals for ${many ? 'these devices' : 'this device'} cannot be sent to them.`,
    )
  }
  return warnings
}

/** A channel created from `approval.channels.<name>` by a plugin. */
interface CreatedChannel {
  name: string
  plugin: string
  instance: ApprovalChannelInstance
}

/** Closes what the channels opened; best-effort, errors on stderr only. */
async function closeChannels(
  created: readonly CreatedChannel[],
): Promise<void> {
  await Promise.all(
    created.map(async ({ name, instance }) => {
      try {
        await instance.close?.()
      } catch (error) {
        console.error(
          `Failed to close approval channel ${name}: ${(error as Error).message}`,
        )
      }
    }),
  )
}

/** A plugin error with the channel path in front, unless it starts with it. */
function channelError(name: string, error: unknown): string {
  const path = `approval.channels.${name}`
  const message = String((error as Error | null)?.message ?? error)
  return message.startsWith(path) ? message : `${path}: ${message}`
}

/**
 * Creates each configured channel through the plugin providing it, in
 * `approval.channels` order. Nothing is started. On an error, the channels
 * already created are closed and the message carries the channel path.
 */
async function createChannels(
  section: ApprovalSection,
  registry: DeviceRegistry,
): Promise<CreatedChannel[]> {
  const factories = registry.getApprovalChannelFactories()
  const inventory = registry.getInventory() as InventoryYaml
  const created: CreatedChannel[] = []
  for (const [name, config] of Object.entries(section.channels)) {
    const factory = factories.get(name)
    try {
      if (name === ELICITATION) {
        throw new Error(
          `${ELICITATION} is the MCP client's own channel and takes no configuration`,
        )
      }
      if (factory === undefined) {
        const loaded = registry.getPluginProvenance().map(p => p.name)
        throw new Error(
          `no plugin provides this approval channel; loaded plugins: ${loaded.length === 0 ? 'none' : loaded.join(', ')}`,
        )
      }
      const instance = factory.entry.create({ config, inventory })
      created.push({ name, plugin: factory.plugin, instance })
      if (instance.channel.name !== name) {
        throw new Error(
          `the plugin's channel is named ${JSON.stringify(instance.channel.name)}`,
        )
      }
    } catch (error) {
      await closeChannels(created)
      throw new Error(channelError(name, error), { cause: error })
    }
  }
  return created
}

/**
 * Runs the startup check of each channel, in `approval.channels` order. A
 * check that throws is a warning: only a check that ran can fail the start.
 */
async function verifyChannels(
  created: readonly CreatedChannel[],
): Promise<{ errors: string[]; warnings: string[] }> {
  const errors: string[] = []
  const warnings: string[] = []
  for (const { name, instance } of created) {
    if (instance.verify === undefined) continue
    try {
      const result = await instance.verify()
      errors.push(...result.errors)
      warnings.push(...result.warnings)
    } catch (error) {
      warnings.push(
        channelError(name, `the startup check failed: ${messageOf(error)}`),
      )
    }
  }
  return { errors, warnings }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function infoOf({ name, instance }: CreatedChannel): ApprovalChannelInfo {
  const { level, answerPath } = instance.channel
  return { name, level, answerPath, approvers: [...instance.approvers] }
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
  let section: ApprovalSection
  let created: CreatedChannel[]
  try {
    const { approval } = inventory as Readonly<
      InventoryYaml & { approval?: unknown }
    >
    section = parseApprovalSection(approval)
    created = await createChannels(section, registry)
  } catch (error) {
    await registry.close().catch(() => {})
    throw new CliConfigError(
      `Invalid approval section in ${yamlPath}: ${(error as Error).message}`,
    )
  }
  // A failed start closes what was opened: channels first, then devices.
  const abandon = async (message: string): Promise<never> => {
    await closeChannels(created)
    await registry.close().catch(() => {})
    throw new CliConfigError(message)
  }

  const infos = created.map(infoOf)
  let rules: Rules
  try {
    rules = parseRules(inventory.middlewares, {
      timezone: inventory.timezone,
      env,
      approval: { channels: [...infos, ELICITATION_INFO] },
    })
  } catch (error) {
    return abandon(
      `Invalid middlewares in ${yamlPath}: ${(error as Error).message}`,
    )
  }
  printRules(rules)
  printChannels(created)

  // Always present: the approval runtime is passed above.
  const needOf: NeedOf = rules.approvalNeed ?? (() => false)
  const devices = toDeviceEntries(registry.getDevices())
  // stdout is reserved for the MCP protocol: diagnostics go to stderr.
  for (const line of [
    ...approvalWarnings(
      needOf,
      registry.getDevices(),
      infos,
      section.defaultApprovers,
    ),
    ...approvalNotices(needOf, registry.getDevices()),
  ]) {
    console.error(line)
  }
  // Rules run first, the approval step last among them; the application
  // adds no middleware of its own.
  const client = new OpenNestClient({
    devices: registry,
    middleware: rules.middleware,
  })
  try {
    await client.whenReady()
  } catch (error) {
    await closeChannels(created)
    throw new CliConfigError(
      `Failed to initialize devices from ${yamlPath}: ${(error as Error).message}`,
    )
  }

  // Best-effort: diagnostics go to stderr, never stdout.
  const closeOrReport = (what: string, close: Promise<void>): Promise<void> =>
    close.catch((error: unknown) => {
      console.error(`Failed to close ${what}: ${(error as Error).message}`)
    })

  let closing: Promise<unknown> | null = null
  const shutdown = async (): Promise<void> => {
    closing ??= Promise.all([
      closeOrReport('devices', client.close()),
      closeChannels(created),
    ])
    await closing
  }

  // Checked once the devices are ready, before anything is started.
  const { errors, warnings } = await verifyChannels(created)
  for (const warning of warnings) console.error(`Approval warning: ${warning}`)
  if (errors.length > 0) {
    await shutdown()
    throw new CliConfigError(
      `Invalid approval section in ${yamlPath}: ${errors.join('; ')}`,
    )
  }

  try {
    // Started once the devices are ready: a failed start leaves nothing open.
    for (const { instance } of created) instance.start?.()

    const server = createOpenNestServer({
      client,
      devices,
      maxFailedResumes,
      takeAdjustments: rules.takeAdjustments,
      approval: {
        channels: created.map(({ instance }) => instance.channel),
        inlineWaitMs: section.inlineWaitSeconds * 1000,
        defaultApprovers: section.defaultApprovers,
        // stdout is reserved for the MCP protocol. Channel messages carry no
        // secret (plugin contract).
        onChannelError: (name, error) => {
          console.error(
            `OpenNest approval channel ${name}: send failed: ${messageOf(error)}`,
          )
        },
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
  } catch (error) {
    // Nothing opened so far may outlive a failed start.
    await shutdown()
    throw error
  }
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
