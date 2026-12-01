import { realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const CONDITIONS = ['node', 'import', 'default']

// The entry point of a package folder, following Node's rules for the root
// export, or why it has none.
export type PackageEntry =
  | {
      // The file to import, under the package folder as given.
      file: string
      // The real path of the package folder and of the entry file.
      realDir: string
      realFile: string
    }
  | { error: string }

// `exports` wins over `main` (no fallback to `main` when `exports` exists);
// `main`, then `index.js`, only without `exports`. The real path of the file
// must be inside the real path of the package folder.
export function packageEntry(
  packageDir: string,
  manifest: Record<string, unknown>,
): PackageEntry {
  const exports = manifest['exports']
  let target: string
  if (exports !== undefined) {
    const found = exportsTarget(exports)
    const where = join(packageDir, 'package.json')
    if (found === undefined) {
      return {
        error: `no entry for the conditions ${CONDITIONS.join(', ')} in the exports of ${where}`,
      }
    }
    if ('invalid' in found) {
      return { error: `invalid exports target "${found.invalid}" in ${where}` }
    }
    target = found.valid
  } else {
    const main = manifest['main']
    target = typeof main === 'string' ? main : 'index.js'
  }

  const file = resolve(packageDir, target)
  if (!isFile(file)) {
    return {
      error: `no entry point for the plugin in ${packageDir}: ${file} is not a file`,
    }
  }
  const realDir = realpathSync(packageDir)
  const realFile = realpathSync(file)
  if (!isInside(realFile, realDir)) {
    return { error: `entry ${file} is outside the package ${packageDir}` }
  }
  return { file, realDir, realFile }
}

// The directories from the real package folder down to the folder of the
// entry, then the entry file: what must be trusted besides the package.
export function entryChain(realDir: string, realFile: string): string[] {
  const dirs: string[] = []
  for (let dir = dirname(realFile); dir !== realDir; dir = dirname(dir)) {
    dirs.unshift(dir)
  }
  return [realDir, ...dirs, realFile]
}

// An existence probe: a path that cannot be stat-ed is just absent.
export function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
  } catch {
    return false
  }
}

type Target = { valid: string } | { invalid: string } | undefined

// The target of the "." export, or undefined when `exports` defines none.
function exportsTarget(exports: unknown): Target {
  const isSubpathMap =
    isObject(exports) && Object.keys(exports).some(key => key.startsWith('.'))
  return conditionTarget(isSubpathMap ? exports['.'] : exports)
}

function conditionTarget(value: unknown): Target {
  if (typeof value === 'string') {
    return isValidTarget(value) ? { valid: value } : { invalid: value }
  }
  if (Array.isArray(value)) {
    // A fallback list: the first element yielding a valid target.
    let invalid: Target
    for (const item of value) {
      const target = conditionTarget(item)
      if (target !== undefined && 'valid' in target) return target
      invalid ??= target
    }
    return invalid
  }
  if (!isObject(value)) return undefined
  for (const condition of CONDITIONS) {
    const target = conditionTarget(value[condition])
    if (target !== undefined) return target
  }
  return undefined
}

// Node's rule: starts with `./`, no `..` nor `node_modules` segment.
function isValidTarget(target: string): boolean {
  if (!target.startsWith('./')) return false
  const segments = target.slice(2).split(/[\\/]/)
  return !segments.some(
    segment => segment === '..' || segment.toLowerCase() === 'node_modules',
  )
}

function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path)
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  )
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
