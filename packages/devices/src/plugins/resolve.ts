import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PluginLoadError } from './errors.js'

const CONDITIONS = ['node', 'import', 'default']

// Returns the absolute path of the file to import for a plugin entry: either a
// path relative to the YAML directory, or a package name.
export function resolvePluginEntry(
  entry: string,
  yamlDir: string,
  coreDir: string = fileURLToPath(new URL('.', import.meta.url)),
): string {
  if (isPathEntry(entry)) return resolvePathEntry(entry, yamlDir)

  const candidates = [
    join(resolve(yamlDir), '.opennest', 'plugins', 'node_modules', entry),
    ...nodeModulesCandidates(yamlDir, entry),
    ...nodeModulesCandidates(coreDir, entry),
  ]
  const tried = [...new Set(candidates)]
  const found = tried.find(dir => isFile(join(dir, 'package.json')))
  if (found) return packageEntryFile(found)

  throw new PluginLoadError(
    [
      `Cannot find plugin "${entry}". Tried:`,
      ...tried.map(dir => `  - ${dir}`),
      'Install it next to your inventory file:',
      `  npm install ${entry}`,
      'or run the MCP server with it:',
      `  npx -p @opennest/mcp -p ${entry} opennest-mcp`,
    ].join('\n'),
  )
}

// Returns the file a package exposes as its root entry point.
export function packageEntryFile(packageDir: string): string {
  const manifest = readManifest(packageDir)
  const target =
    exportsTarget(manifest['exports']) ??
    (typeof manifest['main'] === 'string' ? manifest['main'] : 'index.js')
  const file = resolve(packageDir, target)
  if (!isFile(file)) {
    throw new PluginLoadError(
      `No entry point for the plugin in ${packageDir}: ${file} is not a file`,
    )
  }
  return file
}

function isPathEntry(entry: string): boolean {
  return ['./', '../', '/'].some(prefix => entry.startsWith(prefix))
}

function resolvePathEntry(entry: string, yamlDir: string): string {
  const path = resolve(yamlDir, entry)
  if (isFile(path)) return path
  if (isFile(join(path, 'package.json'))) return packageEntryFile(path)
  throw new PluginLoadError(
    `Cannot load plugin "${entry}": ${path} is neither a file nor a folder with a package.json`,
  )
}

// `<dir>/node_modules/<name>` for `from` and each of its parents.
function nodeModulesCandidates(from: string, name: string): string[] {
  const candidates: string[] = []
  let dir = resolve(from)
  for (;;) {
    candidates.push(join(dir, 'node_modules', name))
    const parent = dirname(dir)
    if (parent === dir) return candidates
    dir = parent
  }
}

function readManifest(packageDir: string): Record<string, unknown> {
  const path = join(packageDir, 'package.json')
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (cause) {
    throw new PluginLoadError(`Cannot read ${path}`, { cause })
  }
  if (!isObject(manifest)) {
    throw new PluginLoadError(`Cannot read ${path}: not a JSON object`)
  }
  return manifest
}

// The target of the "." export, or undefined when `exports` defines none.
function exportsTarget(exports: unknown): string | undefined {
  const isSubpathMap =
    isObject(exports) && Object.keys(exports).some(key => key.startsWith('.'))
  return conditionTarget(isSubpathMap ? exports['.'] : exports)
}

function conditionTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!isObject(value)) return undefined
  for (const condition of CONDITIONS) {
    const target = conditionTarget(value[condition])
    if (target !== undefined) return target
  }
  return undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile()
}
