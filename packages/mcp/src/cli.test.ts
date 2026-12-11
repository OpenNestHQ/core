import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  toDeviceEntries,
  CliConfigError,
  resolveConfig,
  runCli,
} from './cli.js'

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
