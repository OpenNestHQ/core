#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { DeviceRegistry } from '@opennest/devices'
import type { Device } from '@opennest/devices'
import { parseRules } from '@opennest/rules'
import type { Rules } from '@opennest/rules'
import { OpenNestClient } from '@opennest/sdk'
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
    throw new CliConfigError(
      `Failed to load inventory ${yamlPath}: ${(error as Error).message}`,
    )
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

  const devices = toDeviceEntries(registry.getDevices())
  const client = new OpenNestClient({
    devices: registry,
    middleware: rules.middleware,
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
    takeAdjustments: rules.takeAdjustments,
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
