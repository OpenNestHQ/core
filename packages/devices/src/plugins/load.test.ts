import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PluginLoadError } from './errors.js'
import { loadPluginEntries } from './load.js'

let yamlDir: string

beforeEach(() => {
  yamlDir = mkdtempSync(join(tmpdir(), 'opennest-plugins-'))
})

afterEach(() => {
  rmSync(yamlDir, { recursive: true, force: true })
})

function writeModule(file: string, source: string): void {
  writeFileSync(join(yamlDir, file), source)
}

function writePlugin(file: string, name: string): void {
  writeModule(file, `export default { apiVersion: 1, name: '${name}' }\n`)
}

// Installs a plugin package in `<base>/node_modules`, returns its folder.
function writePackage(base: string, name: string, version: string): string {
  const dir = join(yamlDir, base, 'node_modules', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version, exports: './index.mjs' }),
  )
  writeFileSync(
    join(dir, 'index.mjs'),
    `export default { apiVersion: 1, name: '${name}' }\n`,
  )
  return dir
}

function load(entries: string[], skipNames: string[] = []) {
  return loadPluginEntries(entries, yamlDir, new Set(skipNames))
}

async function rejection(entry: string): Promise<PluginLoadError> {
  const error: unknown = await load([entry]).then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(PluginLoadError)
  return error as PluginLoadError
}

describe('loadPluginEntries', () => {
  it('imports the default export of a resolved plugin', async () => {
    writePlugin('p.mjs', '@acme/p')
    const [loaded] = await load(['./p.mjs'])
    expect(loaded?.plugin).toEqual({ apiVersion: 1, name: '@acme/p' })
  })

  it('returns the file, version and skipped candidates of each plugin', async () => {
    const old = writePackage('.opennest/plugins', 'acme-plugin', '1.0.0')
    const dir = writePackage('.', 'acme-plugin', '2.1.0')
    writeModule('package.json', '{}')
    writePlugin('p.mjs', '@acme/p')

    await expect(load(['acme-plugin@^2.0.0', './p.mjs'])).resolves.toEqual([
      {
        plugin: { apiVersion: 1, name: 'acme-plugin' },
        entry: 'acme-plugin@^2.0.0',
        file: join(dir, 'index.mjs'),
        version: '2.1.0',
        skipped: [
          { dir: old, reason: 'version 1.0.0 does not satisfy ^2.0.0' },
        ],
      },
      {
        plugin: { apiVersion: 1, name: '@acme/p' },
        entry: './p.mjs',
        file: join(yamlDir, 'p.mjs'),
        skipped: [],
      },
    ])
  })

  it('keeps the order of the entries', async () => {
    writePlugin('b.mjs', 'b')
    writePlugin('a.mjs', 'a')
    const plugins = await load(['./b.mjs', './a.mjs'])
    expect(plugins.map(p => p.plugin.name)).toEqual(['b', 'a'])
  })

  it('rejects a module without default export', async () => {
    writeModule('named-only.mjs', 'export const apiVersion = 1\n')
    const error = await rejection('./named-only.mjs')
    expect(error.message).toContain('./named-only.mjs')
  })

  it('wraps an import failure in PluginLoadError with the cause', async () => {
    writeModule('broken.mjs', "throw new Error('boom')\n")
    const error = await rejection('./broken.mjs')
    expect(error.message).toContain('./broken.mjs')
    expect(error.message).toContain('boom')
    expect(error.cause).toBeInstanceOf(Error)
    expect((error.cause as Error).message).toBe('boom')
  })

  it('lets a resolution failure through', async () => {
    const error = await rejection('./missing.mjs')
    expect(error.message).toContain('./missing.mjs')
  })

  it('does not resolve entries whose name is in skipNames', async () => {
    await expect(
      load(['@acme/not-installed'], ['@acme/not-installed']),
    ).resolves.toEqual([])
  })

  it('never matches path entries against skipNames', async () => {
    writePlugin('p.mjs', '@acme/p')
    const loaded = await load(['./p.mjs'], ['./p.mjs'])
    expect(loaded).toHaveLength(1)
  })

  it('matches skipNames on the name without range', async () => {
    await expect(
      load(['@acme/not-installed@^1.0.0'], ['@acme/not-installed']),
    ).resolves.toEqual([])
  })

  it('rejects an invalid range before importing anything', async () => {
    writeModule('broken.mjs', "throw new Error('imported')\n")
    await expect(
      load(['./broken.mjs', 'acme-plugin@not-a-range']),
    ).rejects.toThrow(
      'invalid version range "not-a-range" in "acme-plugin@not-a-range"',
    )
  })

  it('loads identical entries once', async () => {
    writePlugin('p.mjs', '@acme/p')
    await expect(load(['./p.mjs', './p.mjs'])).resolves.toHaveLength(1)
  })

  it('passes coreDir on to the resolution', async () => {
    const dir = join(yamlDir, 'core', 'node_modules', 'acme-plugin')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'acme-plugin', exports: './index.mjs' }),
    )
    writeFileSync(
      join(dir, 'index.mjs'),
      "export default { apiVersion: 1, name: 'acme-plugin' }\n",
    )
    // The root of the devices package: the nearest folder with a package.json.
    writeFileSync(join(yamlDir, 'core', 'package.json'), '{}')
    const plugins = await loadPluginEntries(
      ['acme-plugin'],
      join(yamlDir, 'home'),
      new Set(),
      join(yamlDir, 'core', 'dist'),
    )
    expect(plugins.map(p => p.plugin.name)).toEqual(['acme-plugin'])
  })
})
