import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHAActionSource,
  createHomeAssistantChannel,
} from './approval/homeassistant.js'
import {
  toDeviceEntries,
  CliConfigError,
  resolveConfig,
  runCli,
} from './cli.js'
import { createOpenNestServer } from './server.js'
import { HAWebSocketClient } from '@opennest/plugin-homeassistant'
import type { OpenNestClient } from '@opennest/sdk'

const { ACTION_SOURCE, registryFailure } = vi.hoisted(() => ({
  ACTION_SOURCE: { onAction: () => () => {} },
  registryFailure: { error: undefined as Error | undefined },
}))

// A successful start must neither take over the test process stdio nor open a
// real Home Assistant connection.
vi.mock('./server.js', () => ({
  createOpenNestServer: vi.fn(() => ({
    server: {},
    connect: async () => {},
    close: async () => {},
  })),
}))
vi.mock('./approval/homeassistant.js', () => ({
  createHomeAssistantChannel: vi.fn(() => ({ name: 'Home Assistant' })),
  createHAActionSource: vi.fn(() => ACTION_SOURCE),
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
      if (registryFailure.error) throw registryFailure.error
    }
  }
  return { ...actual, DeviceRegistry: OfflineRegistry }
})
vi.mock('@opennest/plugin-homeassistant', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@opennest/plugin-homeassistant')>()
  /** The approval websocket; the HA driver keeps the real one. */
  const HAWebSocketClient = vi.fn(
    class {
      start = vi.fn()
      close = vi.fn(async () => {})
    },
  )
  return { ...actual, HAWebSocketClient }
})

/** The approval websocket client the CLI created, if any. */
function actionClient() {
  return vi.mocked(HAWebSocketClient).mock.instances[0]!
}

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

/** Starts the CLI and returns what it handed to the server. */
async function start(content: string) {
  const shutdown = await runCli({ OPENNEST_YAML: inventory(content) })
  const options = vi.mocked(createOpenNestServer).mock.lastCall![0]
  const client = options.client as OpenNestClient
  return { options, client, shutdown }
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

describe('runCli approval wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registryFailure.error = undefined
  })

  it('rejects an invalid approval section', async () => {
    const error = await startupError(`${MOCK_DRIVER}approval:
  rules:
    - match: { type: door }
      level: max
`)
    expect(error.message).toContain('approval.rules[0].level')
    expect(createOpenNestServer).not.toHaveBeenCalled()
  })

  it('rejects an empty approval section', async () => {
    const error = await startupError(`${MOCK_DRIVER}approval:\n`)
    expect(error.message).toContain('approval')
    expect(createOpenNestServer).not.toHaveBeenCalled()
  })

  it.each([
    ['no homeassistant driver', MOCK_DRIVER],
    ['no token', HA_DRIVER.replace('    token: test-token\n', '')],
    ['an empty url', HA_DRIVER.replace('http://127.0.0.1:9', "''")],
  ])('requires the HA driver for the HA channel: %s', async (_, base) => {
    const error = await startupError(`${base}approval:
  homeassistant:
    notify: { default: notify.mobile_app_phone }
`)
    expect(error.message).toBe(
      'approval.homeassistant needs the homeassistant driver (url and token) in drivers',
    )
    expect(createOpenNestServer).not.toHaveBeenCalled()
  })

  it('starts with defaults and no section', async () => {
    const { options, client, shutdown } = await start(MOCK_DRIVER)

    expect(options.approval).toEqual({ channels: [], inlineWaitMs: 20_000 })
    expect(createHomeAssistantChannel).not.toHaveBeenCalled()
    await client.runDsl('door[entrance].unlock()')
    expect(client.getPendingInteraction()).toMatchObject({
      type: 'confirmation',
      approval: { level: 'out_of_band_code' },
    })
    await shutdown()
  })

  it('applies the rules and the inline wait of the inventory', async () => {
    const { options, client, shutdown } = await start(`${MOCK_DRIVER}approval:
  inlineWaitSeconds: 5
  rules:
    - match: { device: door_1 }
      level: none
`)

    expect(options.approval?.inlineWaitMs).toBe(5000)
    const result = await client.runDsl('door[entrance].unlock()')
    expect(result.status).toBe('success')
    await shutdown()
  })

  it('builds the HA channel from the homeassistant driver', async () => {
    const { options, shutdown } = await start(`${HA_DRIVER}approval:
  homeassistant:
    notify: { default: notify.mobile_app_phone }
`)

    expect(createHomeAssistantChannel).toHaveBeenCalledExactlyOnceWith({
      url: 'http://127.0.0.1:9',
      token: 'test-token',
      config: {
        notify: { default: 'notify.mobile_app_phone', owners: {} },
        codeTtlSeconds: 300,
        mode: 'code',
      },
    })
    expect(options.approval?.channels).toEqual([{ name: 'Home Assistant' }])
    expect(HAWebSocketClient).not.toHaveBeenCalled()
    expect(createHAActionSource).not.toHaveBeenCalled()
    await shutdown()
  })

  const ACTIONABLE = `${HA_DRIVER}approval:
  homeassistant:
    notify: { default: notify.mobile_app_phone }
    mode: actionable
`

  it('listens for notification actions in actionable mode', async () => {
    const { options, shutdown } = await start(ACTIONABLE)

    expect(HAWebSocketClient).toHaveBeenCalledExactlyOnceWith({
      url: 'ws://127.0.0.1:9/api/websocket',
      token: 'test-token',
    })
    const client = actionClient()
    expect(createHAActionSource).toHaveBeenCalledExactlyOnceWith(client)
    expect(client.start).toHaveBeenCalledOnce()
    // The source subscribes from `onReady`, so it must exist before the start.
    expect(
      vi.mocked(createHAActionSource).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(client.start).mock.invocationCallOrder[0]!)
    expect(createHomeAssistantChannel).toHaveBeenCalledExactlyOnceWith({
      url: 'http://127.0.0.1:9',
      token: 'test-token',
      config: {
        notify: { default: 'notify.mobile_app_phone', owners: {} },
        codeTtlSeconds: 300,
        mode: 'actionable',
      },
      actions: ACTION_SOURCE,
    })
    expect(options.approval?.channels).toEqual([{ name: 'Home Assistant' }])
    expect(client.close).not.toHaveBeenCalled()
    await shutdown()
  })

  it('strips trailing slashes from the websocket url', async () => {
    const { shutdown } = await start(
      ACTIONABLE.replace('http://127.0.0.1:9', 'http://127.0.0.1:9//'),
    )

    expect(HAWebSocketClient).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: 'ws://127.0.0.1:9/api/websocket' }),
    )
    await shutdown()
  })

  it('closes the action client on shutdown, once', async () => {
    const { shutdown } = await start(ACTIONABLE)

    await Promise.all([shutdown(), shutdown()])

    expect(actionClient().close).toHaveBeenCalledOnce()
  })

  it('closes the action client even when the devices fail to close', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client, shutdown } = await start(ACTIONABLE)
    vi.spyOn(client, 'close').mockRejectedValue(new Error('stuck'))

    await shutdown()

    expect(actionClient().close).toHaveBeenCalledOnce()
    expect(withoutProvenance(error.mock.calls)).toEqual([
      ['Failed to close devices: stuck'],
    ])
    error.mockRestore()
  })

  it('opens no action client when the devices fail to initialize', async () => {
    registryFailure.error = new Error('unreachable')

    const error = await startupError(ACTIONABLE)

    expect(error.message).toContain('unreachable')
    expect(HAWebSocketClient).not.toHaveBeenCalled()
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

describe('runCli startup diagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registryFailure.error = undefined
  })

  /** Starts the CLI and returns everything it wrote to stderr. */
  async function stderrOf(content: string): Promise<string[]> {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const shutdown = await runCli({ OPENNEST_YAML: inventory(content) })
      await shutdown()
      return withoutProvenance(error.mock.calls).map(call =>
        call.map(String).join(' '),
      )
    } finally {
      error.mockRestore()
    }
  }

  const OWNED = `plugins: ['${HA_PLUGIN}']
drivers:
  homeassistant:
    url: http://127.0.0.1:9
    token: secret-token-value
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
    properties: {}
    actions: [unlock, lock]
  - id: light_1
    type: light
    room: office
    name: Desk light
    driver: mock
    owners: [carol]
    properties: {}
    actions: [toggle]
`

  it('warns once per owner of a sensitive device that has no notify target', async () => {
    const lines = await stderrOf(`${OWNED}approval:
  homeassistant:
    notify:
      default: notify.mobile_app_phone
      owners:
        alice: notify.mobile_app_alice
`)

    expect(lines).toEqual([
      'Approval warning: owner "bob" of sensitive devices door_1, lock_1 has no entry in approval.homeassistant.notify.owners: approvals for these devices cannot be sent to them.',
    ])
    expect(lines.join('\n')).not.toContain('secret-token-value')
  })

  it('warns about sensitive devices nobody owns when there is no default target', async () => {
    const lines = await stderrOf(`${HA_DRIVER}approval:
  homeassistant:
    notify:
      owners:
        alice: notify.mobile_app_alice
`)

    expect(lines).toEqual([
      'Approval warning: sensitive device door_1 has no owners and approval.homeassistant.notify.default is not set: approvals for it cannot be sent.',
    ])
  })

  it('counts an owner that a rule makes sensitive', async () => {
    const lines = await stderrOf(`${OWNED}approval:
  rules:
    - match: { device: light_1 }
      level: out_of_band_code
  homeassistant:
    notify:
      owners:
        alice: notify.mobile_app_alice
        bob: notify.mobile_app_bob
`)

    expect(lines).toEqual([
      'Approval warning: owner "carol" of sensitive device light_1 has no entry in approval.homeassistant.notify.owners: approvals for this device cannot be sent to them.',
    ])
  })

  it('ignores devices a rule exempts', async () => {
    const lines = await stderrOf(`${OWNED}approval:
  rules:
    - match: { type: lock }
      level: none
  homeassistant:
    notify:
      owners:
        alice: notify.mobile_app_alice
`)

    expect(lines).toEqual([
      'Approval warning: owner "bob" of sensitive device door_1 has no entry in approval.homeassistant.notify.owners: approvals for this device cannot be sent to them.',
    ])
  })

  it('warns when sensitive devices exist but no approval channel is configured', async () => {
    const lines = await stderrOf(OWNED)

    expect(lines).toEqual([
      'Approval warning: 2 sensitive devices, no approval channel: their writes will be refused.',
    ])
    expect(lines.join('\n')).not.toContain('secret-token-value')
  })

  it('uses the singular for one sensitive device', async () => {
    expect(await stderrOf(MOCK_DRIVER)).toEqual([
      'Approval warning: 1 sensitive device, no approval channel: its writes will be refused.',
    ])
  })

  it('says nothing when every sensitive device can be reached', async () => {
    expect(
      await stderrOf(`${OWNED}approval:
  homeassistant:
    notify:
      owners:
        alice: notify.mobile_app_alice
        bob: notify.mobile_app_bob
`),
    ).toEqual([])
  })

  it('says nothing without sensitive devices', async () => {
    expect(
      await stderrOf(`${MOCK_DRIVER}approval:
  defaults: false
`),
    ).toEqual([])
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
