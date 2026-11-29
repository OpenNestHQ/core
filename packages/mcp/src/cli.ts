#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { DeviceRegistry } from '@opennest/devices'
import type { Device, InventoryYaml } from '@opennest/devices'
import { createApprovalMiddleware, OpenNestClient } from '@opennest/sdk'
import yaml from 'js-yaml'
import type { HumanApprovalChannel } from './approval/channel.js'
import { createHomeAssistantChannel } from './approval/homeassistant.js'
import { levelFor, parseApprovalConfig } from './approval/policy.js'
import type { ApprovalConfig } from './approval/policy.js'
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

export interface CliOptions {
  /** Called once the transport closed and the client was released. */
  onClosed?: () => void
}

type Inventory = InventoryYaml & { approval?: unknown }

function loadFailure(yamlPath: string, error: unknown): CliConfigError {
  return new CliConfigError(
    `Failed to load inventory ${yamlPath}: ${(error as Error).message}`,
  )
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

/** The channels the `approval` section configures. */
function approvalChannels(
  config: ApprovalConfig,
  inventory: Inventory | undefined,
): HumanApprovalChannel[] {
  const { homeassistant } = config
  if (homeassistant === undefined) return []
  if (homeassistant.mode === 'actionable') {
    throw new CliConfigError(
      'approval.homeassistant.mode "actionable" is not supported yet',
    )
  }
  const { url, token } = inventory?.drivers?.homeassistant ?? {}
  if (typeof url !== 'string' || !url || typeof token !== 'string' || !token) {
    throw new CliConfigError(
      'approval.homeassistant needs the homeassistant driver (url and token) in drivers',
    )
  }
  return [createHomeAssistantChannel({ url, token, config: homeassistant })]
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

  let inventory: Inventory | undefined
  try {
    inventory = yaml.load(readFileSync(yamlPath, 'utf-8')) as
      Inventory | undefined
  } catch (error) {
    throw loadFailure(yamlPath, error)
  }

  // Checked before the registry: a rejected configuration opens no connection.
  const config = readApprovalConfig(inventory?.approval, yamlPath)
  const channels = approvalChannels(config, inventory)

  let registry: DeviceRegistry
  try {
    // An empty file is rejected by the registry itself.
    registry = new DeviceRegistry(inventory!)
  } catch (error) {
    throw loadFailure(yamlPath, error)
  }

  const devices = toDeviceEntries(registry.getDevices())
  const client = new OpenNestClient({
    devices: registry,
    middleware: [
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

  let closing: Promise<void> | null = null
  const shutdown = (): Promise<void> => {
    closing ??= client.close().catch((error: unknown) => {
      // Best-effort: diagnostics go to stderr, never stdout.
      console.error(`Failed to close devices: ${(error as Error).message}`)
    })
    return closing
  }

  const server = createOpenNestServer({
    client,
    devices,
    maxFailedResumes,
    approval: { channels, inlineWaitMs: config.inlineWaitSeconds * 1000 },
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
