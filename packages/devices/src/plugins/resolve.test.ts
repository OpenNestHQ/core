import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PluginLoadError } from './errors.js'
import { packageEntryFile, resolvePluginEntry } from './resolve.js'

let root: string
let yamlDir: string
let coreDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'opennest-plugins-'))
  yamlDir = join(root, 'home')
  coreDir = join(root, 'core', 'dist')
  mkdirSync(yamlDir, { recursive: true })
  mkdirSync(coreDir, { recursive: true })
})

afterEach(() => {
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

function installIn(base: string, name: string): string {
  return writePackage(join(base, 'node_modules', name), name)
}

describe('resolvePluginEntry with a path', () => {
  it('resolves a relative .mjs file from the YAML directory', () => {
    writeFile(join(yamlDir, 'p', 'plugin.mjs'))
    expect(resolvePluginEntry('./p/plugin.mjs', yamlDir, coreDir)).toBe(
      join(yamlDir, 'p', 'plugin.mjs'),
    )
  })

  it('resolves a parent-relative file', () => {
    writeFile(join(root, 'shared', 'plugin.mjs'))
    expect(resolvePluginEntry('../shared/plugin.mjs', yamlDir, coreDir)).toBe(
      join(root, 'shared', 'plugin.mjs'),
    )
  })

  it('resolves an absolute file path', () => {
    const file = join(root, 'elsewhere', 'plugin.mjs')
    writeFile(file)
    expect(resolvePluginEntry(file, yamlDir, coreDir)).toBe(file)
  })

  it('resolves a local folder through exports "." with the import condition', () => {
    const dir = writePackage(
      join(yamlDir, 'local'),
      'local',
      { exports: { '.': { import: './dist/i.js', require: './c.cjs' } } },
      ['dist/i.js', 'c.cjs'],
    )
    expect(resolvePluginEntry('./local', yamlDir, coreDir)).toBe(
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
    expect(resolvePluginEntry('p', yamlDir, coreDir)).toBe(
      join(plugins, 'index.js'),
    )
  })

  it('falls through when .opennest/plugins lacks the package', () => {
    installIn(join(yamlDir, '.opennest', 'plugins'), 'other')
    const local = installIn(yamlDir, 'p')
    expect(resolvePluginEntry('p', yamlDir, coreDir)).toBe(
      join(local, 'index.js'),
    )
  })

  it('does not walk up from .opennest/plugins of a parent directory', () => {
    installIn(join(root, '.opennest', 'plugins'), 'p')
    expect(() => resolvePluginEntry('p', yamlDir, coreDir)).toThrow(
      PluginLoadError,
    )
  })

  it('walks up parent directories of the YAML file', () => {
    const installed = installIn(root, 'p')
    const nested = join(root, 'a', 'b')
    mkdirSync(nested, { recursive: true })
    expect(resolvePluginEntry('p', nested, coreDir)).toBe(
      join(installed, 'index.js'),
    )
  })

  it('falls back to the core directory', () => {
    const installed = installIn(join(coreDir, '..'), 'p')
    expect(resolvePluginEntry('p', yamlDir, coreDir)).toBe(
      join(installed, 'index.js'),
    )
  })

  it('resolves scoped package names', () => {
    const installed = installIn(yamlDir, '@acme/opennest-zigbee')
    expect(resolvePluginEntry('@acme/opennest-zigbee', yamlDir, coreDir)).toBe(
      join(installed, 'index.js'),
    )
  })

  it('lists every place tried when nothing resolves', () => {
    const error = (() => {
      try {
        resolvePluginEntry('@acme/missing', yamlDir, coreDir)
      } catch (e) {
        return e
      }
    })()
    expect(error).toBeInstanceOf(PluginLoadError)
    const { message, name } = error as Error
    expect(name).toBe('PluginLoadError')
    expect(message).toContain(
      join(yamlDir, '.opennest', 'plugins', 'node_modules', '@acme/missing'),
    )
    expect(message).toContain(join(yamlDir, 'node_modules', '@acme/missing'))
    expect(message).toContain(join(root, 'node_modules', '@acme/missing'))
    expect(message).toContain(join(coreDir, 'node_modules', '@acme/missing'))
    expect(message).toContain('npm install @acme/missing')
    expect(message).toContain(
      'npx -p @opennest/mcp -p @acme/missing opennest-mcp',
    )
  })
})
