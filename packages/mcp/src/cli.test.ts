import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  toDeviceEntries,
  CliConfigError,
  resolveConfig,
  runCli,
} from './cli.js'
import { createOpenNestServer } from './server.js'
import { DeviceRegistry } from '@opennest/devices'
import type { OpenNestClient } from '@opennest/sdk'

const { registryFailure } = vi.hoisted(() => ({
  registryFailure: { error: undefined as Error | undefined },
}))

/** What the fake channel plugin and the registry did, in order. */
function lifecycle(): string[] {
  const global = globalThis as { __opennestLifecycle?: string[] }
  return (global.__opennestLifecycle ??= [])
}

// A successful start must neither take over the test process stdio nor open a
// real Home Assistant connection.
vi.mock('./server.js', () => ({
  createOpenNestServer: vi.fn(() => ({
    server: {},
    connect: async () => {},
    close: async () => {},
  })),
}))
vi.mock('@opennest/devices', async importOriginal => {
  const actual = await importOriginal<typeof import('@opennest/devices')>()
  class OfflineRegistry extends actual.DeviceRegistry {
    static override async load(
      ...args: Parameters<typeof actual.DeviceRegistry.load>
    ): Promise<InstanceType<typeof actual.DeviceRegistry>> {
      const registry = await actual.DeviceRegistry.load(...args)
      return Object.setPrototypeOf(registry, OfflineRegistry.prototype)
    }
    override async whenReady(): Promise<void> {
      const global = globalThis as { __opennestLifecycle?: string[] }
      ;(global.__opennestLifecycle ??= []).push('whenReady')
      if (registryFailure.error) throw registryFailure.error
    }
  }
  return { ...actual, DeviceRegistry: OfflineRegistry }
})

const MOCK_DRIVER = `drivers:
  mock: {}
rooms: [entrance]
devices:
  - id: door_1
    type: door
    room: entrance
    name: Front door
    driver: mock
    properties: {}
    actions: [unlock, lock]
`

// The Home Assistant driver comes from the plugin folder of this repository.
const HA_PLUGIN = fileURLToPath(
  new URL('../../plugin-homeassistant', import.meta.url),
)

// Port 9 (discard) refuses connections; the driver is closed after each test.
const HA_DRIVER = MOCK_DRIVER.replace(
  'drivers:\n',
  `plugins: ['${HA_PLUGIN}']
drivers:
  homeassistant:
    url: http://127.0.0.1:9
    token: test-token
`,
)

/** Stderr calls other than the plugin provenance lines. */
function withoutProvenance(calls: unknown[][]): unknown[][] {
  return calls.filter(([line]) => !String(line).startsWith('OpenNest plugin '))
}

function inventory(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'opennest-mcp-'))
  const path = join(dir, 'inventory.yaml')
  writeFileSync(path, content)
  return path
}

async function startupError(content: string): Promise<Error> {
  const error = await runCli({ OPENNEST_YAML: inventory(content) }).catch(
    e => e,
  )
  expect(error).toBeInstanceOf(CliConfigError)
  return error as Error
}

describe('resolveConfig', () => {
  it('applies defaults', () => {
    expect(resolveConfig({})).toEqual({
      yamlPath: 'opennest.yaml',
      maxFailedResumes: 2,
    })
  })

  it('reads values from env', () => {
    expect(
      resolveConfig({
        OPENNEST_YAML: 'inv.yaml',
        OPENNEST_MAX_FAILED_RESUMES: '5',
      }),
    ).toEqual({ yamlPath: 'inv.yaml', maxFailedResumes: 5 })
  })

  it.each(['abc', '0', '-1', '1.5', ''])(
    'rejects invalid OPENNEST_MAX_FAILED_RESUMES %j',
    value => {
      expect(() =>
        resolveConfig({ OPENNEST_MAX_FAILED_RESUMES: value }),
      ).toThrow(CliConfigError)
    },
  )
})

describe('runCli', () => {
  it('rejects with CliConfigError naming the path when the YAML is missing', async () => {
    const path = '/does/not/exist.yaml'
    const error = await runCli({ OPENNEST_YAML: path }).catch(e => e)
    expect(error).toBeInstanceOf(CliConfigError)
    expect((error as Error).message).toContain(path)
  })

  it('rejects with CliConfigError naming the path when the YAML is malformed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opennest-mcp-'))
    const path = join(dir, 'bad.yaml')
    writeFileSync(
      path,
      'drivers: {unknown_driver: {}}\ndevices: []\nrooms: []\n',
    )
    const error = await runCli({ OPENNEST_YAML: path }).catch(e => e)
    expect(error).toBeInstanceOf(CliConfigError)
    expect((error as Error).message).toContain(path)
  })

  it('reports a missing homeassistant plugin with the install command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opennest-mcp-'))
    const path = join(dir, 'inventory.yaml')
    writeFileSync(
      path,
      "drivers: {homeassistant: {url: 'http://127.0.0.1:1', token: t}}\ndevices: []\nrooms: []\n",
    )
    const error = await runCli({ OPENNEST_YAML: path }).catch(e => e)
    expect(error).toBeInstanceOf(CliConfigError)
    expect((error as Error).message).toContain(
      'npx -p @opennest/mcp -p @opennest/plugin-homeassistant opennest-mcp',
    )
  })
})

describe('runCli plugin provenance', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const PLUGIN_MODULE = `
const driver = () => ({
  name: 'fake',
  async init() {},
  async close() {},
  async getProperty() { return null },
  async setProperty() {},
  async executeAction() {},
})
export default {
  apiVersion: 1,
  name: '@acme/fake',
  drivers: [{ name: 'fake', create: driver }],
}
`

  function inventory(entry: string): string {
    return `plugins: ['${entry}']\ndrivers: {fake: {}}\ndevices: []\nrooms: []\n`
  }

  async function stderrOfRun(yamlPath: string): Promise<unknown[]> {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const shutdown = await runCli({ OPENNEST_YAML: yamlPath })
    await shutdown()
    return spy.mock.calls.map(([line]) => line)
  }

  it('prints the provenance of inventory plugins on stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opennest-mcp-'))
    const file = join(dir, 'plugin.mjs')
    writeFileSync(file, PLUGIN_MODULE)
    const path = join(dir, 'inventory.yaml')
    writeFileSync(path, inventory('./plugin.mjs'))

    await expect(stderrOfRun(path)).resolves.toEqual([
      `OpenNest plugin @acme/fake loaded from ${file}`,
    ])
  })

  it('prints the version and the skipped candidates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opennest-mcp-'))
    const install = (base: string, version: string): string => {
      const folder = join(dir, base, 'node_modules', 'acme-fake')
      mkdirSync(folder, { recursive: true })
      writeFileSync(
        join(folder, 'package.json'),
        JSON.stringify({ version, exports: './index.mjs' }),
      )
      writeFileSync(join(folder, 'index.mjs'), PLUGIN_MODULE)
      return folder
    }
    const mismatched = install('.opennest/plugins', '1.0.0')
    const matching = install('.', '2.0.0')
    const path = join(dir, 'inventory.yaml')
    writeFileSync(path, inventory('acme-fake@^2.0.0'))

    await expect(stderrOfRun(path)).resolves.toEqual([
      `OpenNest plugin @acme/fake 2.0.0 loaded from ${join(matching, 'index.mjs')}`,
      `  skipped ${mismatched}: version 1.0.0 does not satisfy ^2.0.0`,
    ])
  })
})

describe('runCli middlewares', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function inventoryWith(middlewares: string): string {
    return `drivers: {mock: {}}
rooms: [living_room]
devices:
  - id: camera_1
    type: camera
    room: living_room
    name: Camera
    driver: mock
    properties:
      power: {type: boolean}
    actions: []
${middlewares}`
  }

  function writeInventory(middlewares: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'opennest-mcp-'))
    const path = join(dir, 'inventory.yaml')
    writeFileSync(path, inventoryWith(middlewares))
    return path
  }

  it('prints one stderr line per YAML rule with its name, kind and condition', async () => {
    const path = writeInventory(`middlewares:
  - id: camera-guard
    use: block
    when: device.type == camera
    config: { reason: no cameras }
  - id: camera-power
    use: block
    when: |
      device.type == camera
        and   property == power
    config: { reason: no power changes }
`)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const shutdown = await runCli({ OPENNEST_YAML: path })
    await shutdown()
    const lines = spy.mock.calls.map(([line]) => line)
    expect(lines).toContain(
      'OpenNest rule rule:camera-guard (block) when device.type == camera',
    )
    // a multi-line condition stays on one line
    expect(lines).toContain(
      'OpenNest rule rule:camera-power (block) when device.type == camera and property == power',
    )
  })

  it('fails to start on an invalid rule with its path', async () => {
    const path = writeInventory(`middlewares:
  - use: block
    when: device.typ == camera
    config: { reason: x }
`)
    const error = await runCli({ OPENNEST_YAML: path }).catch(e => e)
    expect(error).toBeInstanceOf(CliConfigError)
    expect((error as Error).message).toContain('middlewares[0].when')
    expect((error as Error).message).toContain(`Invalid middlewares in ${path}`)
  })

  it('does not print secrets in the rule lines', async () => {
    const path = writeInventory(`middlewares:
  - id: door-pin
    use: ask
    when: device.type == camera
    question: { type: text_input, message: PIN? }
    expect: { equals: { env: DOOR_PIN } }
`)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const shutdown = await runCli({ OPENNEST_YAML: path, DOOR_PIN: '4321' })
    await shutdown()
    const lines = spy.mock.calls.map(([line]) => String(line))
    expect(lines.some(line => line.includes('rule:door-pin'))).toBe(true)
    expect(lines.some(line => line.includes('4321'))).toBe(false)
  })
})

// A plugin providing two approval channels, `phone` and `pager`, configured
// by `approval.channels.<name>`: `level`, `answerPath`, `approvers` (a list),
// `warning`, `fail` (the factory throws that message), `startFail`, and
// `verifyErrors` / `verifyWarnings` (what `verify` returns, when either is set)
// and `verifyThrows` (`verify` throws that message).
const CHANNEL_PLUGIN = `
const log = (globalThis.__opennestLifecycle ??= [])
function entry(name) {
  return {
    name,
    create({ config }) {
      const settings = config ?? {}
      if (settings.fail) throw new Error(settings.fail)
      log.push('create ' + name)
      return {
        channel: {
          name,
          level: settings.level ?? 'out_of_band_code',
          answerPath: settings.answerPath ?? 'relayed',
          supports: () => true,
          request: async () => { throw new Error('not sent') },
          check: async () => ({ status: 'pending' }),
          release() {},
        },
        approvers: settings.approvers ?? [],
        ...(settings.warning ? { warnings: [settings.warning] } : {}),
        ...(settings.verifyErrors || settings.verifyWarnings || settings.verifyThrows
          ? {
              async verify() {
                log.push('verify ' + name)
                if (settings.verifyThrows) throw new Error(settings.verifyThrows)
                return {
                  errors: settings.verifyErrors ?? [],
                  warnings: settings.verifyWarnings ?? [],
                }
              },
            }
          : {}),
        start() {
          log.push('start ' + name)
          if (settings.startFail) throw new Error(settings.startFail)
        },
        async close() { log.push('close ' + name) },
      }
    },
  }
}
export default {
  apiVersion: 1,
  name: '@acme/approvals',
  approvalChannels: [entry('phone'), entry('pager')],
}
`

/** Writes the inventory next to the channel plugin, which it loads. */
function withChannels(content: string): string {
  const path = inventory(`plugins: ['./channels.mjs']\n${content}`)
  writeFileSync(join(dirname(path), 'channels.mjs'), CHANNEL_PLUGIN)
  return path
}

const DEVICES = `drivers:
  mock: {}
rooms: [entrance, office]
devices:
  - id: door_1
    type: door
    room: entrance
    name: Front door
    driver: mock
    owners: [alice, bob]
    properties: {}
    actions: [unlock, lock]
  - id: lock_1
    type: lock
    room: entrance
    name: Back lock
    driver: mock
    owners: [bob]
    properties:
      locked: {type: boolean}
    actions: [unlock, lock]
  - id: light_1
    type: light
    room: office
    name: Desk light
    driver: mock
    properties:
      power: {type: boolean}
    actions: []
`

const LOCKS = `middlewares:
  - id: locks
    use: approve
    when: device.type in [door, lock] and method == unlock
    level: out_of_band_code
`

describe('runCli approval wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registryFailure.error = undefined
    lifecycle().length = 0
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** Starts the CLI; returns what it gave the server and wrote to stderr. */
  async function startAt(path: string) {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const shutdown = await runCli({ OPENNEST_YAML: path })
    const options = vi.mocked(createOpenNestServer).mock.lastCall![0]
    const client = options.client as OpenNestClient
    const stderr = (): string[] =>
      withoutProvenance(spy.mock.calls).map(call => call.map(String).join(' '))
    return { options, client, shutdown, stderr }
  }

  async function errorAt(path: string): Promise<Error> {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const error = await runCli({ OPENNEST_YAML: path }).catch(e => e)
    expect(error).toBeInstanceOf(CliConfigError)
    expect(createOpenNestServer).not.toHaveBeenCalled()
    return error as Error
  }

  /** The stderr lines of a start and shutdown. */
  async function stderrOf(path: string): Promise<string[]> {
    const { shutdown, stderr } = await startAt(path)
    await shutdown()
    return stderr()
  }

  it('requires no approval by default', async () => {
    const { options, client, shutdown } = await startAt(inventory(MOCK_DRIVER))

    expect(options.approval).toEqual({
      channels: [],
      inlineWaitMs: 20_000,
      defaultApprovers: [],
      onChannelError: expect.any(Function),
    })
    const result = await client.runDsl('door[entrance].unlock()')
    expect(result.status).toBe('success')
    await shutdown()
  })

  it('pauses on the approve rules of middlewares, naming the rule', async () => {
    const path = withChannels(`${DEVICES}${LOCKS}approval:
  inlineWaitSeconds: 5
  defaultApprovers: [alice]
  channels:
    phone: { approvers: [alice, bob] }
`)
    const { options, client, shutdown } = await startAt(path)

    expect(options.approval).toMatchObject({
      inlineWaitMs: 5000,
      defaultApprovers: ['alice'],
    })
    expect(options.approval?.channels.map(channel => channel.name)).toEqual([
      'phone',
    ])
    await client.runDsl('door[entrance].unlock()')
    expect(client.getPendingInteraction()).toMatchObject({
      type: 'confirmation',
      approval: { level: 'out_of_band_code', rule: 'rule:locks' },
    })
    await shutdown()
  })

  it('checks the routing of the rules against the configured channels', async () => {
    const path = withChannels(`${DEVICES}middlewares:
  - use: approve
    when: device.type == lock
    level: out_of_band_code
    to: [zed]
approval:
  channels:
    phone: { approvers: [alice] }
`)
    const error = await errorAt(path)

    expect(error.message).toContain(`Invalid middlewares in ${path}`)
    expect(error.message).toContain('middlewares[0].to')
    expect(lifecycle()).toEqual(['create phone', 'close phone'])
  })

  it('creates the channels in approval.channels order', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    pager: {}
    phone: {}
`)
    const { options, shutdown } = await startAt(path)

    expect(options.approval?.channels.map(channel => channel.name)).toEqual([
      'pager',
      'phone',
    ])
    await shutdown()
  })

  it('prints one stderr line per channel, and its warnings', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: { approvers: [alice, bob], warning: 'phone warning' }
    pager: { level: device_signature, answerPath: direct, approvers: [alice, bob] }
`)
    const lines = await stderrOf(path)

    expect(lines).toEqual(
      expect.arrayContaining([
        'OpenNest approval channel phone (out_of_band_code, relayed) from @acme/approvals',
        'Approval warning: phone: phone warning',
        'OpenNest approval channel pager (device_signature, direct) from @acme/approvals',
      ]),
    )
  })

  it('rejects a channel no plugin provides, naming the loaded plugins', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    unknown: {}
`)
    const error = await errorAt(path)

    expect(error.message).toBe(
      `Invalid approval section in ${path}: approval.channels.unknown: no plugin provides this approval channel; loaded plugins: @acme/approvals`,
    )
  })

  it('says when no plugin is loaded', async () => {
    const path = inventory(`${MOCK_DRIVER}approval:
  channels:
    phone: {}
`)
    const error = await errorAt(path)

    expect(error.message).toBe(
      `Invalid approval section in ${path}: approval.channels.phone: no plugin provides this approval channel; loaded plugins: none`,
    )
  })

  it('rejects a configuration of elicitation', async () => {
    const error = await errorAt(
      inventory(`${MOCK_DRIVER}approval:
  channels:
    elicitation: {}
`),
    )

    expect(error.message).toContain('approval.channels.elicitation: ')
  })

  it('reports a failing factory with the channel path and closes the channels created', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: {}
    pager: { fail: 'pager needs a number' }
`)
    const error = await errorAt(path)

    expect(error.message).toBe(
      `Invalid approval section in ${path}: approval.channels.pager: pager needs a number`,
    )
    expect(lifecycle()).toEqual(['create phone', 'close phone'])
  })

  it('reports the removed keys of the approval section', async () => {
    const path = inventory(`${MOCK_DRIVER}approval:
  rules:
    - match: { type: door }
      level: out_of_band_code
`)
    const error = await errorAt(path)

    expect(error.message).toMatch(
      new RegExp(
        `^Invalid approval section in ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: approval\\.rules: removed`,
      ),
    )
  })

  it('starts the channels once the devices are ready, and closes them on shutdown, once', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: {}
    pager: {}
`)
    const { shutdown } = await startAt(path)

    expect(lifecycle()).toEqual([
      'create phone',
      'create pager',
      'whenReady',
      'start phone',
      'start pager',
    ])
    await Promise.all([shutdown(), shutdown()])
    expect(lifecycle().filter(event => event.startsWith('close'))).toEqual([
      'close phone',
      'close pager',
    ])
  })

  it('starts no channel when the devices fail to initialize, and closes them', async () => {
    registryFailure.error = new Error('unreachable')
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: {}
`)
    const error = await errorAt(path)

    expect(error.message).toContain('unreachable')
    expect(lifecycle()).toEqual(['create phone', 'whenReady', 'close phone'])
  })

  it('closes the channels and the devices when a channel fails to start', async () => {
    const close = vi.spyOn(DeviceRegistry.prototype, 'close')
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: {}
    pager: { startFail: boom }
`)
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const error = await runCli({ OPENNEST_YAML: path }).catch(e => e)

    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe('boom')
    expect(lifecycle().filter(event => event.startsWith('close'))).toEqual([
      'close phone',
      'close pager',
    ])
    expect(close).toHaveBeenCalled()
  })

  it('closes the channels and the devices when the server fails to connect', async () => {
    const close = vi.spyOn(DeviceRegistry.prototype, 'close')
    vi.mocked(createOpenNestServer).mockReturnValueOnce({
      server: {},
      connect: async () => {
        throw new Error('no transport')
      },
      close: async () => {},
    } as unknown as ReturnType<typeof createOpenNestServer>)
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: {}
`)
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const error = await runCli({ OPENNEST_YAML: path }).catch(e => e)

    expect(error.message).toBe('no transport')
    expect(lifecycle()).toContain('close phone')
    expect(close).toHaveBeenCalled()
  })

  it('closes the channels even when the devices fail to close', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: {}
`)
    const { client, shutdown, stderr } = await startAt(path)
    vi.spyOn(client, 'close').mockRejectedValue(new Error('stuck'))

    await shutdown()

    expect(lifecycle()).toContain('close phone')
    expect(stderr()).toContain('Failed to close devices: stuck')
  })

  it('fails to start when a channel check finds an error, closing everything', async () => {
    const close = vi.spyOn(DeviceRegistry.prototype, 'close')
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: { verifyErrors: ['approval.channels.phone.approvers.alice: no such phone'] }
    pager: {}
`)
    const error = await errorAt(path)

    expect(error.message).toBe(
      `Invalid approval section in ${path}: approval.channels.phone.approvers.alice: no such phone`,
    )
    expect(lifecycle()).toEqual([
      'create phone',
      'create pager',
      'whenReady',
      'verify phone',
      'close phone',
      'close pager',
    ])
    expect(close).toHaveBeenCalled()
  })

  it('joins the errors of the channel checks, in approval.channels order', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    pager: { verifyErrors: ['approval.channels.pager: one'] }
    phone: { verifyErrors: ['approval.channels.phone: two', 'approval.channels.phone: three'] }
`)
    const error = await errorAt(path)

    expect(error.message).toBe(
      `Invalid approval section in ${path}: approval.channels.pager: one; approval.channels.phone: two; approval.channels.phone: three`,
    )
    expect(lifecycle()).not.toContain('start pager')
  })

  it('prints the warnings of the channel checks and starts', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: { verifyWarnings: ['approval.channels.phone: could not check'] }
`)
    const { shutdown, stderr } = await startAt(path)

    expect(stderr()).toContain(
      'Approval warning: approval.channels.phone: could not check',
    )
    expect(lifecycle()).toEqual([
      'create phone',
      'whenReady',
      'verify phone',
      'start phone',
    ])
    await shutdown()
  })

  it('warns and starts when a channel check cannot run', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: { verifyThrows: 'offline' }
`)
    const { shutdown, stderr } = await startAt(path)

    expect(stderr()).toContain(
      'Approval warning: approval.channels.phone: the startup check failed: offline',
    )
    expect(lifecycle()).toContain('start phone')
    await shutdown()
  })

  it('prints a failed approval send on stderr', async () => {
    const path = withChannels(`${DEVICES}approval:
  channels:
    phone: {}
`)
    const { options, shutdown, stderr } = await startAt(path)

    options.approval?.onChannelError?.('phone', new Error('not sent'))
    options.approval?.onChannelError?.('phone', 'plain failure')

    expect(stderr()).toEqual(
      expect.arrayContaining([
        'OpenNest approval channel phone: send failed: not sent',
        'OpenNest approval channel phone: send failed: plain failure',
      ]),
    )
    await shutdown()
  })

  it('creates the Home Assistant channel of the plugin', async () => {
    const path = inventory(`${HA_DRIVER}approval:
  channels:
    homeassistant:
      approvers: { alice: notify.mobile_app_alice }
`)
    const { options, shutdown, stderr } = await startAt(path)

    expect(options.approval?.channels.map(channel => channel.name)).toEqual([
      'homeassistant',
    ])
    expect(stderr()).toContain(
      'OpenNest approval channel homeassistant (out_of_band_code, relayed) from @opennest/plugin-homeassistant',
    )
    expect(stderr().join('\n')).not.toContain('test-token')
    expect(stderr().join('\n')).not.toContain('notify.mobile_app_alice')
    await shutdown()
  })

  it('reports a Home Assistant channel without the homeassistant driver', async () => {
    const path =
      inventory(`${HA_DRIVER.replace('    token: test-token\n', '')}approval:
  channels:
    homeassistant:
      approvers: { alice: notify.mobile_app_alice }
`)
    const error = await errorAt(path)

    expect(error.message).toBe(
      `Invalid approval section in ${path}: approval.channels.homeassistant needs the homeassistant driver (url and token) in drivers`,
    )
  })
})

describe('runCli startup diagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registryFailure.error = undefined
  })

  /** Starts the CLI and returns everything it wrote to stderr. */
  async function stderrOf(path: string): Promise<string[]> {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const shutdown = await runCli({ OPENNEST_YAML: path })
      await shutdown()
      return withoutProvenance(error.mock.calls)
        .map(call => call.map(String).join(' '))
        .filter(
          line =>
            !line.startsWith('OpenNest rule ') &&
            !line.startsWith('OpenNest approval channel '),
        )
    } finally {
      error.mockRestore()
    }
  }

  const NOTICE_DOOR =
    'OpenNest notice: door_1 (door) has no approve rule: the agent can operate it with its own confirmation.'
  const NOTICE_LOCK =
    'OpenNest notice: lock_1 (lock) has no approve rule: the agent can operate it with its own confirmation.'

  describe('notice', () => {
    it('names the devices of a watched type no approve rule covers', async () => {
      expect(await stderrOf(inventory(DEVICES))).toEqual([
        NOTICE_DOOR,
        NOTICE_LOCK,
      ])
    })

    it('is silent for a device an approve rule covers on one write', async () => {
      const lines = await stderrOf(
        withChannels(`${DEVICES}middlewares:
  - use: approve
    when: device.id == lock_1 and method == unlock
    level: out_of_band_code
approval:
  channels:
    phone: { approvers: [bob] }
`),
      )
      expect(lines).toEqual([NOTICE_DOOR])
    })

    it('still names a device whose rules all have level none', async () => {
      const lines = await stderrOf(
        inventory(`${DEVICES}middlewares:
  - use: approve
    when: device.type == lock
    level: none
`),
      )
      expect(lines).toEqual([NOTICE_DOOR, NOTICE_LOCK])
    })

    it('never names a device of another type', async () => {
      const lines = await stderrOf(
        inventory(MOCK_DRIVER.replace('type: door', 'type: light')),
      )
      expect(lines).toEqual([])
    })
  })

  describe('warnings', () => {
    /** The stderr lines other than the notices. */
    async function warningsOf(path: string): Promise<string[]> {
      return (await stderrOf(path)).filter(
        line => !line.startsWith('OpenNest notice: '),
      )
    }

    it('warns once per owner a channel cannot reach', async () => {
      const lines = await warningsOf(
        withChannels(`${DEVICES}${LOCKS}approval:
  channels:
    phone: { approvers: [alice] }
`),
      )
      expect(lines).toEqual([
        'Approval warning: owner "bob" of sensitive devices door_1, lock_1 has no entry in approval.channels.phone.approvers: approvals for these devices cannot be sent to them.',
      ])
    })

    it('counts every channel able to carry the approval', async () => {
      const lines = await warningsOf(
        withChannels(`${DEVICES}${LOCKS}approval:
  channels:
    phone: { approvers: [alice] }
    pager: { approvers: [bob] }
`),
      )
      expect(lines).toEqual([])
    })

    it('warns about covered devices nobody owns when defaultApprovers is not set', async () => {
      const lines = await warningsOf(
        withChannels(`${DEVICES}middlewares:
  - use: approve
    when: device.type == light
    level: out_of_band_code
approval:
  channels:
    phone: { approvers: [alice] }
`),
      )
      expect(lines).toEqual([
        'Approval warning: sensitive device light_1 has no owners and approval.defaultApprovers is not set: approvals for it cannot be sent.',
      ])
    })

    it('warns about a default approver no channel reaches', async () => {
      const lines = await warningsOf(
        withChannels(`${DEVICES}approval:
  defaultApprovers: [alice, zed]
  channels:
    phone: { approvers: [alice] }
`),
      )
      expect(lines).toEqual([
        'Approval warning: default approver "zed" is not reachable by any approval channel.',
      ])
    })

    it('leaves out the devices a level none rule exempts', async () => {
      const lines = await warningsOf(
        withChannels(`${DEVICES}middlewares:
  - use: approve
    when: device.type == lock
    level: none
${LOCKS.replace('middlewares:\n', '')}approval:
  channels:
    phone: { approvers: [alice] }
`),
      )
      expect(lines).toEqual([
        'Approval warning: owner "bob" of sensitive device door_1 has no entry in approval.channels.phone.approvers: approvals for this device cannot be sent to them.',
      ])
    })

    it('warns when covered devices need more than elicitation and no channel is configured', async () => {
      expect(await warningsOf(inventory(`${DEVICES}${LOCKS}`))).toEqual([
        'Approval warning: 2 sensitive devices, no approval channel: their writes will be refused.',
      ])
    })

    it('warns about devices whose level no configured channel can carry', async () => {
      const lines = await warningsOf(
        withChannels(`${DEVICES}middlewares:
  - use: approve
    when: device.type == lock
    level: device_signature
  - use: approve
    when: device.type == door
    level: out_of_band_code
approval:
  channels:
    phone: { approvers: [alice, bob] }
`),
      )
      expect(lines).toEqual([
        'Approval warning: 1 sensitive device needs an approval level no configured channel can carry: its writes will be refused.',
      ])
    })

    it('uses the singular for one device', async () => {
      const lines = await warningsOf(
        inventory(`${DEVICES}middlewares:
  - use: approve
    when: device.type == lock
    level: out_of_band_code
`),
      )
      expect(lines).toEqual([
        'Approval warning: 1 sensitive device, no approval channel: its writes will be refused.',
      ])
    })

    it('says nothing when every covered device can be reached', async () => {
      const lines = await warningsOf(
        withChannels(`${DEVICES}${LOCKS}approval:
  channels:
    phone: { approvers: [alice, bob] }
`),
      )
      expect(lines).toEqual([])
    })
  })
})

describe('toDeviceEntries', () => {
  it('extracts capabilities from driverConfig (record and list forms)', () => {
    const entries = toDeviceEntries([
      {
        id: 'tv_1',
        type: 'tv',
        room: 'living_room',
        name: 'TV',
        driver: {} as never,
        driverConfig: {
          properties: {
            power: { type: 'boolean' },
            volume: { type: 'number' },
          },
          actions: ['play', 'pause'],
        },
        tags: ['media'],
      },
      {
        id: 'l_1',
        type: 'light',
        room: 'living_room',
        name: 'Light',
        driver: {} as never,
        driverConfig: { properties: {}, actions: { dim: {} } },
      },
      {
        id: 'x',
        type: 'x',
        room: 'r',
        name: 'X',
        driver: {} as never,
        driverConfig: {},
      },
    ])
    expect(entries[0]).toEqual({
      id: 'tv_1',
      type: 'tv',
      room: 'living_room',
      name: 'TV',
      tags: ['media'],
      capabilities: {
        properties: ['power', 'volume'],
        actions: ['play', 'pause'],
      },
    })
    expect(entries[1]?.capabilities).toEqual({
      properties: [],
      actions: ['dim'],
    })
    expect(entries[2]).not.toHaveProperty('capabilities')
  })
})

describe('runCli YAML syntax errors', () => {
  it('reports the reason and the position, not the source', async () => {
    const error = await startupError(`drivers:
  homeassistant:
    url: http://127.0.0.1:9
    token: "leaked-token-value
  mock: {}
`)

    expect(error.message).toMatch(
      /^Failed to load inventory .*inventory\.yaml: .+ \(line \d+, column \d+\)$/,
    )
    expect(error.message).not.toContain('leaked-token-value')
    expect(error.message).not.toContain('\n')
  })
})
