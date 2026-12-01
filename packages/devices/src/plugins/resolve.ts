import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { entryChain, isFile, isObject, packageEntry } from './entry.js'
import { PluginLoadError } from './errors.js'
import { isPathEntry, parsePluginSpec } from './spec.js'
import type { PluginSpec } from './spec.js'
import { checkTrusted } from './trust.js'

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
  let refusedByTrust = false
  for (const { modules, dir } of tried) {
    if (!isFile(join(dir, 'package.json'))) continue
    const outcome = checkCandidate(modules, dir, spec)
    if ('file' in outcome) return { ...outcome, skipped }
    skipped.push({ dir, reason: outcome.reason })
    if (outcome.trust) refusedByTrust = true
  }

  const reasons = new Map(skipped.map(({ dir, reason }) => [dir, reason]))
  const install = spec.range === undefined ? spec.name : `"${entry}"`
  const prefix = join(resolve(yamlDir), '.opennest', 'plugins')
  throw new PluginLoadError(
    [
      `Cannot find plugin "${entry}". Tried:`,
      ...tried.map(({ dir }) => {
        const reason = reasons.get(dir)
        return `  - ${dir}${reason === undefined ? '' : ` (skipped: ${reason})`}`
      }),
      ...(refusedByTrust ? [TRUST_HINT] : []),
      'Install it next to your inventory file:',
      `  npm install --prefix "${prefix}" --ignore-scripts ${install}`,
      'or run the MCP server with it:',
      `  npx -p @opennest/mcp -p ${install} opennest-mcp`,
    ].join('\n'),
  )
}

const TRUST_HINT =
  'Some copies were refused by the trust rule: fix their owner (chown) or permissions (chmod o-w), or reinstall them.'

// Returns the file a package exposes as its root entry point.
export function packageEntryFile(packageDir: string): string {
  const found = packageEntry(packageDir, readManifest(packageDir))
  if ('error' in found) throw new PluginLoadError(found.error)
  return found.file
}

// A package-name candidate holding a package.json: the plugin it provides,
// or why it is skipped (and whether the trust rule refused it). The trust
// of package.json is checked before it is read, the trust of the folders
// down to the entry and of the entry once the entry is known.
function checkCandidate(
  modules: string,
  dir: string,
  spec: PluginSpec,
): Omit<ResolvedPlugin, 'skipped'> | { reason: string; trust: boolean } {
  const untrusted = checkTrusted([
    ...trustedDirs(modules, dir, spec.name),
    join(dir, 'package.json'),
  ])
  if (untrusted !== undefined) return { reason: untrusted, trust: true }
  const manifest = readManifest(dir)
  const mismatch = versionMismatch(manifest, spec)
  if (mismatch !== undefined) return { reason: mismatch, trust: false }
  const found = packageEntry(dir, manifest)
  if ('error' in found) return { reason: found.error, trust: false }
  const untrustedEntry = checkTrusted(entryChain(found.realDir, found.realFile))
  if (untrustedEntry !== undefined) {
    return { reason: untrustedEntry, trust: true }
  }
  return withVersion(found.file, manifest)
}

function withVersion(
  file: string,
  manifest: Record<string, unknown>,
): Omit<ResolvedPlugin, 'skipped'> {
  const version = manifest['version']
  return typeof version === 'string' ? { file, version } : { file }
}

// A path entry: a file, or a folder holding a package.json (its entry must
// follow Node's rules and stay inside it). The trust rule does not apply.
function resolvePathEntry(entry: string, yamlDir: string): ResolvedPlugin {
  const path = resolve(yamlDir, entry)
  if (isFile(path)) return { file: path, skipped: [] }
  if (isFile(join(path, 'package.json'))) {
    const manifest = readManifest(path)
    const found = packageEntry(path, manifest)
    if ('error' in found) {
      throw new PluginLoadError(`Cannot load plugin "${entry}": ${found.error}`)
    }
    return { ...withVersion(found.file, manifest), skipped: [] }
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
