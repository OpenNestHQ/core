import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { PluginLoadError } from './errors.js'
import { isPathEntry, parsePluginSpec } from './spec.js'
import type { PluginSpec } from './spec.js'
import { checkTrusted } from './trust.js'

const CONDITIONS = ['node', 'import', 'default']

// A candidate folder found but passed over, and why.
export interface SkippedCandidate {
  dir: string
  reason: string
}

export interface ResolvedPlugin {
  // The absolute path of the file to import.
  file: string
  // The `version` of the package.json read, when there is one.
  version?: string
  // Candidates found before this one but skipped (version, trust).
  skipped: SkippedCandidate[]
}

// Resolves a plugin entry: either a path relative to the YAML directory, or a
// package name with an optional npm range, searched in a bounded list of
// `node_modules` directories. `coreDir` is any directory inside the
// `@opennest/devices` package.
export function resolvePluginEntry(
  entry: string,
  yamlDir: string,
  coreDir: string = fileURLToPath(new URL('.', import.meta.url)),
): ResolvedPlugin {
  if (isPathEntry(entry)) return resolvePathEntry(entry, yamlDir)

  const spec = parsePluginSpec(entry)
  const tried = candidateModules(yamlDir, coreDir).map(modules => ({
    modules,
    dir: join(modules, spec.name),
  }))
  const skipped: SkippedCandidate[] = []
  for (const { modules, dir } of tried) {
    if (!isFile(join(dir, 'package.json'))) continue
    const untrusted = checkTrusted(trustedDirs(modules, dir, spec.name))
    if (untrusted !== undefined) {
      skipped.push({ dir, reason: untrusted })
      continue
    }
    const manifest = readManifest(dir)
    const mismatch = versionMismatch(manifest, spec)
    if (mismatch !== undefined) {
      skipped.push({ dir, reason: mismatch })
      continue
    }
    return { ...resolvePackage(dir, manifest), skipped }
  }

  const reasons = new Map(skipped.map(({ dir, reason }) => [dir, reason]))
  const install = spec.range === undefined ? spec.name : `"${entry}"`
  throw new PluginLoadError(
    [
      `Cannot find plugin "${entry}". Tried:`,
      ...tried.map(({ dir }) => {
        const reason = reasons.get(dir)
        return `  - ${dir}${reason === undefined ? '' : ` (skipped: ${reason})`}`
      }),
      'Install it next to your inventory file:',
      `  npm install ${install}`,
      'or run the MCP server with it:',
      `  npx -p @opennest/mcp -p ${install} opennest-mcp`,
    ].join('\n'),
  )
}

// Returns the file a package exposes as its root entry point.
export function packageEntryFile(packageDir: string): string {
  return entryFile(packageDir, readManifest(packageDir))
}

function entryFile(
  packageDir: string,
  manifest: Record<string, unknown>,
): string {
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

// A folder holding a package.json: its entry file and version.
function resolvePackage(
  dir: string,
  manifest: Record<string, unknown> = readManifest(dir),
): Omit<ResolvedPlugin, 'skipped'> {
  const file = entryFile(dir, manifest)
  const version = manifest['version']
  return typeof version === 'string' ? { file, version } : { file }
}

function resolvePathEntry(entry: string, yamlDir: string): ResolvedPlugin {
  const path = resolve(yamlDir, entry)
  if (isFile(path)) return { file: path, skipped: [] }
  if (isFile(join(path, 'package.json'))) {
    return { ...resolvePackage(path), skipped: [] }
  }
  throw new PluginLoadError(
    `Cannot load plugin "${entry}": ${path} is neither a file nor a folder with a package.json`,
  )
}

// The `node_modules` directories searched for a package name, in order:
// 1. `<yamlDir>/.opennest/plugins/node_modules`;
// 2. `<dir>/node_modules` from the YAML directory up to the nearest directory
//    holding a package.json (only the YAML directory when there is none);
// 3. the devices package's own `node_modules`, then the nearest
//    `node_modules` directory containing the devices package.
function candidateModules(yamlDir: string, coreDir: string): string[] {
  const fromYaml = upToProjectRoot(resolve(yamlDir))
  const devicesRoot = nearestPackageRoot(resolve(coreDir))
  const modules = [
    join(resolve(yamlDir), '.opennest', 'plugins', 'node_modules'),
    ...fromYaml.map(dir => join(dir, 'node_modules')),
  ]
  if (devicesRoot !== undefined) {
    modules.push(join(devicesRoot, 'node_modules'))
    const holding = enclosingNodeModules(devicesRoot)
    if (holding !== undefined) modules.push(holding)
  }
  return [...new Set(modules)]
}

// `from` and its parents up to the nearest one holding a package.json, or
// `[from]` when none does.
function upToProjectRoot(from: string): string[] {
  const dirs: string[] = []
  for (let dir = from; ; dir = dirname(dir)) {
    dirs.push(dir)
    if (isFile(join(dir, 'package.json'))) return dirs
    if (dirname(dir) === dir) return [from]
  }
}

function nearestPackageRoot(from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (isFile(join(dir, 'package.json'))) return dir
    if (dirname(dir) === dir) return undefined
  }
}

// The nearest ancestor of `dir` named `node_modules`.
function enclosingNodeModules(dir: string): string | undefined {
  for (let parent = dirname(dir); ; parent = dirname(parent)) {
    if (basename(parent) === 'node_modules') return parent
    if (dirname(parent) === parent) return undefined
  }
}

// The directories that must be trusted for a package-name candidate: the
// `node_modules` directory, the scope directory, the package directory.
function trustedDirs(modules: string, dir: string, name: string): string[] {
  const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : ''
  return scope === '' ? [modules, dir] : [modules, join(modules, scope), dir]
}

function versionMismatch(
  manifest: Record<string, unknown>,
  { range }: PluginSpec,
): string | undefined {
  if (range === undefined) return undefined
  const version = manifest['version']
  if (typeof version !== 'string' || semver.valid(version) === null) {
    return `no valid version in package.json, expected ${range}`
  }
  if (!semver.satisfies(version, range)) {
    return `version ${version} does not satisfy ${range}`
  }
  return undefined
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
