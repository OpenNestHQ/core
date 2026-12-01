import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PluginLoadError } from './errors.js'
import { packageEntryFile, resolvePluginEntry } from './resolve.js'

let root: string
let yamlDir: string
let coreDir: string
let loosened: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'opennest-plugins-'))
  yamlDir = join(root, 'home')
  coreDir = join(root, 'core', 'dist')
  mkdirSync(yamlDir, { recursive: true })
  mkdirSync(coreDir, { recursive: true })
  writeFile(join(root, 'core', 'package.json'), '{"name":"@opennest/devices"}')
  loosened = []
})

afterEach(() => {
  for (const dir of loosened) chmodSync(dir, 0o755)
  rmSync(root, { recursive: true, force: true })
})

function writeFile(path: string, content = 'export default {}\n'): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

// Writes `<dir>/package.json` plus the given files, returns the package folder.
function writePackage(
  dir: string,
  name: string,
  manifest: Record<string, unknown> = {},
  files: string[] = ['index.js'],
): string {
  writeFile(join(dir, 'package.json'), JSON.stringify({ name, ...manifest }))
  for (const file of files) writeFile(join(dir, file))
  return dir
}

function installIn(
  base: string,
  name: string,
  manifest: Record<string, unknown> = {},
): string {
  return writePackage(join(base, 'node_modules', name), name, manifest)
}

// Makes a directory writable by others; restored before cleanup.
function loosen(dir: string): void {
  chmodSync(dir, 0o777)
  loosened.push(dir)
}

function errorOf(run: () => unknown): Error {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(PluginLoadError)
    return error as Error
  }
  throw new Error('expected a PluginLoadError')
}

const posixOnly = it.skipIf(process.getuid === undefined)

describe('resolvePluginEntry with a path', () => {
  it('resolves a relative .mjs file from the YAML directory', () => {
    writeFile(join(yamlDir, 'p', 'plugin.mjs'))
    expect(resolvePluginEntry('./p/plugin.mjs', yamlDir, coreDir).file).toBe(
      join(yamlDir, 'p', 'plugin.mjs'),
    )
  })

  it('resolves a parent-relative file', () => {
    writeFile(join(root, 'shared', 'plugin.mjs'))
    expect(
      resolvePluginEntry('../shared/plugin.mjs', yamlDir, coreDir).file,
    ).toBe(join(root, 'shared', 'plugin.mjs'))
  })

  it('resolves an absolute file path', () => {
    const file = join(root, 'elsewhere', 'plugin.mjs')
    writeFile(file)
    expect(resolvePluginEntry(file, yamlDir, coreDir).file).toBe(file)
  })

  it('resolves a local folder through exports "." with the import condition', () => {
    const dir = writePackage(
      join(yamlDir, 'local'),
      'local',
      { exports: { '.': { import: './dist/i.js', require: './c.cjs' } } },
      ['dist/i.js', 'c.cjs'],
    )
    expect(resolvePluginEntry('./local', yamlDir, coreDir).file).toBe(
      join(dir, 'dist', 'i.js'),
    )
  })

  it('throws PluginLoadError for a path that does not exist', () => {
    expect(() =>
      resolvePluginEntry('./nope/plugin.mjs', yamlDir, coreDir),
    ).toThrow(PluginLoadError)
    expect(() =>
      resolvePluginEntry('./nope/plugin.mjs', yamlDir, coreDir),
    ).toThrow(join(yamlDir, 'nope', 'plugin.mjs'))
  })

  it('treats a path containing @ as a path', () => {
    writeFile(join(yamlDir, 'plugins', 'x@2.mjs'))
    const resolved = resolvePluginEntry('./plugins/x@2.mjs', yamlDir, coreDir)
    expect(resolved.file).toBe(join(yamlDir, 'plugins', 'x@2.mjs'))
    expect(resolved.version).toBe(undefined)
    expect(resolved.skipped).toEqual([])
  })

  it('returns the version of a local folder', () => {
    writePackage(join(yamlDir, 'local'), 'local', { version: '1.2.3' })
    expect(resolvePluginEntry('./local', yamlDir, coreDir).version).toBe(
      '1.2.3',
    )
  })

  posixOnly('does not check the trust of a path entry', () => {
    const dir = writePackage(join(yamlDir, 'local'), 'local')
    loosen(dir)
    expect(resolvePluginEntry('./local', yamlDir, coreDir).file).toBe(
      join(dir, 'index.js'),
    )
  })

  it('throws PluginLoadError for a folder without package.json', () => {
    writeFile(join(yamlDir, 'bare', 'index.js'))
    expect(() => resolvePluginEntry('./bare', yamlDir, coreDir)).toThrow(
      PluginLoadError,
    )
  })
})

describe('packageEntryFile', () => {
  it('resolves nested conditions in node, import, default order', () => {
    const dir = writePackage(
      join(root, 'pkg'),
      'pkg',
      { exports: { node: { import: './n.js' }, default: './d.js' } },
      ['n.js', 'd.js'],
    )
    expect(packageEntryFile(dir)).toBe(join(dir, 'n.js'))
  })

  it('moves to the next condition when one has no usable target', () => {
    const dir = writePackage(
      join(root, 'pkg'),
      'pkg',
      { exports: { node: { require: './c.cjs' }, default: './d.js' } },
      ['c.cjs', 'd.js'],
    )
    expect(packageEntryFile(dir)).toBe(join(dir, 'd.js'))
  })

  it('resolves exports given as a string', () => {
    const dir = writePackage(
      join(root, 'pkg'),
      'pkg',
      { exports: './s.js', main: './m.js' },
      ['s.js', 'm.js'],
    )
    expect(packageEntryFile(dir)).toBe(join(dir, 's.js'))
  })

  it('falls back to main, then to index.js', () => {
    const withMain = writePackage(
      join(root, 'with-main'),
      'with-main',
      { main: 'lib/m.js' },
      ['lib/m.js', 'index.js'],
    )
    const bare = writePackage(join(root, 'bare'), 'bare')
    expect(packageEntryFile(withMain)).toBe(join(withMain, 'lib', 'm.js'))
    expect(packageEntryFile(bare)).toBe(join(bare, 'index.js'))
  })

  it('throws PluginLoadError when the chosen file does not exist', () => {
    const dir = writePackage(
      join(root, 'pkg'),
      'pkg',
      { main: './dist/missing.js' },
      ['index.js'],
    )
    expect(() => packageEntryFile(dir)).toThrow(PluginLoadError)
    expect(() => packageEntryFile(dir)).toThrow(join(dir, 'dist', 'missing.js'))
  })

  it('throws PluginLoadError for an unreadable package.json', () => {
    const dir = join(root, 'broken')
    writeFile(join(dir, 'package.json'), '{ not json')
    expect(() => packageEntryFile(dir)).toThrow(PluginLoadError)
    expect(() => packageEntryFile(dir)).toThrow(join(dir, 'package.json'))
  })
})

describe('resolvePluginEntry with a package name', () => {
  it('finds a package in .opennest/plugins before the YAML directory', () => {
    const plugins = installIn(join(yamlDir, '.opennest', 'plugins'), 'p')
    installIn(yamlDir, 'p')
    expect(resolvePluginEntry('p', yamlDir, coreDir).file).toBe(
      join(plugins, 'index.js'),
    )
  })

  it('falls through when .opennest/plugins lacks the package', () => {
    installIn(join(yamlDir, '.opennest', 'plugins'), 'other')
    const local = installIn(yamlDir, 'p')
    expect(resolvePluginEntry('p', yamlDir, coreDir).file).toBe(
      join(local, 'index.js'),
    )
  })

  it('does not walk up from .opennest/plugins of a parent directory', () => {
    installIn(join(root, '.opennest', 'plugins'), 'p')
    expect(() => resolvePluginEntry('p', yamlDir, coreDir)).toThrow(
      PluginLoadError,
    )
  })

  it('walks up to the project root', () => {
    writeFile(join(root, 'package.json'), '{}')
    const installed = installIn(root, 'p')
    const nested = join(root, 'a', 'b')
    mkdirSync(nested, { recursive: true })
    expect(resolvePluginEntry('p', nested, coreDir).file).toBe(
      join(installed, 'index.js'),
    )
  })

  it('does not walk above the project root', () => {
    writeFile(join(root, 'proj', 'package.json'), '{}')
    installIn(root, 'p')
    const conf = join(root, 'proj', 'conf')
    mkdirSync(conf, { recursive: true })
    const { message } = errorOf(() => resolvePluginEntry('p', conf, coreDir))
    expect(message).toContain(join(root, 'proj', 'node_modules', 'p'))
    expect(message).not.toContain(`  - ${join(root, 'node_modules', 'p')}`)
  })

  it('tries only the YAML directory without a project root', () => {
    installIn(root, 'p')
    const nested = join(root, 'a')
    mkdirSync(nested, { recursive: true })
    const { message } = errorOf(() => resolvePluginEntry('p', nested, coreDir))
    expect(message).toContain(join(nested, 'node_modules', 'p'))
    expect(message).not.toContain(`  - ${join(root, 'node_modules', 'p')}`)
  })

  it('finds a package in the devices package node_modules', () => {
    const installed = installIn(join(root, 'core'), 'p')
    expect(resolvePluginEntry('p', yamlDir, coreDir).file).toBe(
      join(installed, 'index.js'),
    )
  })

  it('finds a package in the node_modules holding the core', () => {
    const modules = join(root, 'npx', 'node_modules')
    const devices = join(modules, '@opennest', 'devices')
    writeFile(join(devices, 'package.json'), '{"name":"@opennest/devices"}')
    const inCore = join(devices, 'dist', 'plugins')
    mkdirSync(inCore, { recursive: true })
    const installed = installIn(join(root, 'npx'), 'p')
    expect(resolvePluginEntry('p', yamlDir, inCore).file).toBe(
      join(installed, 'index.js'),
    )
  })

  it('does not walk above the node_modules holding the core', () => {
    const devices = join(root, 'npx', 'node_modules', '@opennest', 'devices')
    writeFile(join(devices, 'package.json'), '{"name":"@opennest/devices"}')
    const inCore = join(devices, 'dist', 'plugins')
    mkdirSync(inCore, { recursive: true })
    installIn(root, 'p')
    const { message } = errorOf(() => resolvePluginEntry('p', yamlDir, inCore))
    expect(message).toContain(join(devices, 'node_modules', 'p'))
    expect(message).toContain(join(root, 'npx', 'node_modules', 'p'))
    expect(message).not.toContain(`  - ${join(root, 'node_modules', 'p')}`)
  })

  it('resolves scoped package names', () => {
    const installed = installIn(yamlDir, '@acme/opennest-zigbee')
    expect(
      resolvePluginEntry('@acme/opennest-zigbee', yamlDir, coreDir).file,
    ).toBe(join(installed, 'index.js'))
  })

  it('skips a copy whose version does not satisfy the range', () => {
    installIn(join(yamlDir, '.opennest', 'plugins'), '@acme/x', {
      version: '0.0.3',
    })
    const project = installIn(yamlDir, '@acme/x', { version: '0.1.2' })
    const resolved = resolvePluginEntry('@acme/x@^0.1.0', yamlDir, coreDir)
    expect(resolved.file).toBe(join(project, 'index.js'))
    expect(resolved.skipped).toEqual([
      {
        dir: join(yamlDir, '.opennest', 'plugins', 'node_modules', '@acme/x'),
        reason: 'version 0.0.3 does not satisfy ^0.1.0',
      },
    ])
  })

  it('returns the version of the chosen copy', () => {
    installIn(yamlDir, '@acme/x', { version: '0.1.2' })
    const withRange = resolvePluginEntry('@acme/x@^0.1.0', yamlDir, coreDir)
    const withoutRange = resolvePluginEntry('@acme/x', yamlDir, coreDir)
    expect(withRange.version).toBe('0.1.2')
    expect(withRange.skipped).toEqual([])
    expect(withoutRange.version).toBe('0.1.2')
  })

  it('accepts a copy without a version when no range is given', () => {
    const installed = installIn(yamlDir, 'p')
    const resolved = resolvePluginEntry('p', yamlDir, coreDir)
    expect(resolved.file).toBe(join(installed, 'index.js'))
    expect(resolved.version).toBe(undefined)
  })

  it('skips a copy without a valid version when a range is given', () => {
    installIn(join(yamlDir, '.opennest', 'plugins'), '@acme/x')
    const project = installIn(yamlDir, '@acme/x', { version: '0.1.2' })
    const resolved = resolvePluginEntry('@acme/x@^0.1.0', yamlDir, coreDir)
    expect(resolved.file).toBe(join(project, 'index.js'))
    expect(resolved.skipped).toEqual([
      {
        dir: join(yamlDir, '.opennest', 'plugins', 'node_modules', '@acme/x'),
        reason: 'no valid version in package.json, expected ^0.1.0',
      },
    ])
  })

  it('fails when no copy satisfies the range, listing found versions', () => {
    const stale = installIn(join(yamlDir, '.opennest', 'plugins'), '@acme/x', {
      version: '0.0.3',
    })
    const { message } = errorOf(() =>
      resolvePluginEntry('@acme/x@^0.1.0', yamlDir, coreDir),
    )
    expect(message).toContain('Cannot find plugin "@acme/x@^0.1.0". Tried:')
    expect(message).toContain(
      `  - ${stale} (skipped: version 0.0.3 does not satisfy ^0.1.0)`,
    )
    expect(message).toContain('npm install "@acme/x@^0.1.0"')
    expect(message).toContain(
      'npx -p @opennest/mcp -p "@acme/x@^0.1.0" opennest-mcp',
    )
  })

  posixOnly('skips an untrusted copy and uses the next one', () => {
    const untrusted = installIn(join(yamlDir, '.opennest', 'plugins'), 'p')
    loosen(untrusted)
    const project = installIn(yamlDir, 'p')
    const resolved = resolvePluginEntry('p', yamlDir, coreDir)
    expect(resolved.file).toBe(join(project, 'index.js'))
    expect(resolved.skipped).toEqual([
      { dir: untrusted, reason: `${untrusted} is writable by others` },
    ])
  })

  posixOnly('checks the node_modules and scope directories', () => {
    const scoped = installIn(join(yamlDir, '.opennest', 'plugins'), '@acme/x')
    const scope = join(scoped, '..')
    loosen(scope)
    const project = installIn(yamlDir, '@acme/x')
    const resolved = resolvePluginEntry('@acme/x', yamlDir, coreDir)
    expect(resolved.file).toBe(join(project, 'index.js'))
    expect(resolved.skipped[0]?.reason).toBe(
      `${join(yamlDir, '.opennest', 'plugins', 'node_modules', '@acme')} is writable by others`,
    )

    const modules = join(yamlDir, 'node_modules')
    loosen(modules)
    const { message } = errorOf(() =>
      resolvePluginEntry('@acme/x', yamlDir, coreDir),
    )
    expect(message).toContain(`${modules} is writable by others`)
  })

  posixOnly('reports untrusted copies in the not-found error', () => {
    const untrusted = installIn(yamlDir, 'p')
    loosen(untrusted)
    const { message } = errorOf(() => resolvePluginEntry('p', yamlDir, coreDir))
    expect(message).toContain(
      `  - ${untrusted} (skipped: ${untrusted} is writable by others)`,
    )
  })

  it('rejects an invalid package name', () => {
    const { message } = errorOf(() =>
      resolvePluginEntry('foo/../../bar', yamlDir, coreDir),
    )
    expect(message).toContain('invalid plugin name')
  })

  it('lists every place tried when nothing resolves', () => {
    const { message, name } = errorOf(() =>
      resolvePluginEntry('@acme/missing', yamlDir, coreDir),
    )
    expect(name).toBe('PluginLoadError')
    expect(message.split('\n').slice(0, 4)).toEqual([
      'Cannot find plugin "@acme/missing". Tried:',
      `  - ${join(yamlDir, '.opennest', 'plugins', 'node_modules', '@acme/missing')}`,
      `  - ${join(yamlDir, 'node_modules', '@acme/missing')}`,
      `  - ${join(root, 'core', 'node_modules', '@acme/missing')}`,
    ])
    expect(message).toContain('npm install @acme/missing')
    expect(message).toContain(
      'npx -p @opennest/mcp -p @acme/missing opennest-mcp',
    )
  })
})
