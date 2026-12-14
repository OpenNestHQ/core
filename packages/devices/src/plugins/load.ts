import { pathToFileURL } from 'node:url'
import { assertPlugin } from './check.js'
import { PluginLoadError } from './errors.js'
import { resolvePluginEntry } from './resolve.js'
import type { SkippedCandidate } from './resolve.js'
import { isPathEntry, parsePluginSpec } from './spec.js'
import type { OpenNestPlugin } from './types.js'

// A plugin imported from an inventory entry, and where it came from.
export interface LoadedPlugin {
  plugin: OpenNestPlugin
  // The `plugins:` entry, as written.
  entry: string
  // The absolute path of the imported file.
  file: string
  // The `version` of the package.json read, when there is one.
  version?: string
  // Candidates found before this one but skipped (version, trust).
  skipped: SkippedCandidate[]
}

// Imports and checks the plugins declared in an inventory, in order. Package
// entries naming a plugin in `skipNames` (already provided in code) are left
// alone, whatever their version range.
export async function loadPluginEntries(
  entries: readonly string[],
  yamlDir: string,
  skipNames: ReadonlySet<string>,
  coreDir?: string,
): Promise<LoadedPlugin[]> {
  // Every name and range is checked here, before anything is imported.
  const wanted = [...new Set(entries)].filter(
    entry => isPathEntry(entry) || !skipNames.has(parsePluginSpec(entry).name),
  )
  const loaded: LoadedPlugin[] = []
  // One at a time, so that the first failing entry is the one reported.
  for (const entry of wanted) {
    const resolved = resolvePluginEntry(entry, yamlDir, coreDir)
    const module = await importPlugin(resolved.file, entry)
    const plugin = assertPlugin(module['default'], entry)
    loaded.push({ plugin, entry, ...resolved })
  }
  return loaded
}

async function importPlugin(
  file: string,
  entry: string,
): Promise<Record<string, unknown>> {
  try {
    return (await import(pathToFileURL(file).href)) as Record<string, unknown>
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw new PluginLoadError(`Cannot load plugin "${entry}": ${reason}`, {
      cause,
    })
  }
}
