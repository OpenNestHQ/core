import semver from 'semver'
import { PluginLoadError } from './errors.js'

// A package-name entry of `plugins:`: the npm name and an optional npm range.
export interface PluginSpec {
  name: string
  range?: string
}

const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const MAX_NAME_LENGTH = 214
// `C:\x`, `C:/x`, `.\x`, `..\x`: a path written the Windows way.
const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\.\.?\\)/

// A path entry is resolved relative to the YAML file; anything else is a
// package name.
export function isPathEntry(entry: string): boolean {
  return ['./', '../', '/'].some(prefix => entry.startsWith(prefix))
}

// Splits `name@range` on the last `@` that is not at index 0, and checks both
// parts. For package-name entries only.
export function parsePluginSpec(entry: string): PluginSpec {
  if (WINDOWS_PATH.test(entry)) {
    throw new PluginLoadError(
      `plugin path "${entry}" must use forward slashes and start with ./, ../ or /`,
    )
  }
  const at = entry.lastIndexOf('@')
  const name = at > 0 ? entry.slice(0, at) : entry
  if (!NAME.test(name) || name.length > MAX_NAME_LENGTH) {
    throw new PluginLoadError(`invalid plugin name "${name}" in "${entry}"`)
  }
  if (at <= 0) return { name }
  const range = entry.slice(at + 1)
  if (range === '' || semver.validRange(range) === null) {
    throw new PluginLoadError(`invalid version range "${range}" in "${entry}"`)
  }
  return { name, range }
}
