import { pathToFileURL } from 'node:url'
import { assertPlugin } from './check.js'
import { PluginLoadError } from './errors.js'
import { resolvePluginEntry } from './resolve.js'
import type { OpenNestPlugin } from './types.js'

// Imports and checks the plugins declared in an inventory, in order. Entries
// naming a plugin in `skipNames` (already provided in code) are left alone.
export async function loadPluginEntries(
  entries: readonly string[],
  yamlDir: string,
  skipNames: ReadonlySet<string>,
  coreDir?: string,
): Promise<OpenNestPlugin[]> {
  const plugins: OpenNestPlugin[] = []
  // One at a time, so that the first failing entry is the one reported.
  for (const entry of new Set(entries)) {
    if (skipNames.has(entry)) continue
    const { file } = resolvePluginEntry(entry, yamlDir, coreDir)
    const module = await importPlugin(file, entry)
    plugins.push(assertPlugin(module['default'], entry))
  }
  return plugins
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
