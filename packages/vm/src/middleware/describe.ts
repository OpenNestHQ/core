import type { Value } from '@opennest/lang-core'

/** Human-readable forms of DSL values, as shown to the person who approves. */

export function describeArgs(args?: Record<string, Value>): string {
  if (!args) return ''
  return Object.entries(args)
    .map(([name, value]) => `${name}=${describeValue(value)}`)
    .join(', ')
}

export function describeValue(value: unknown): string {
  if (typeof value !== 'object' || value === null) return String(value)
  const v = value as { kind?: string; value?: unknown }
  if (v.kind === 'power') return v.value as string
  if (v.kind === 'number') return String(v.value)
  if (v.kind === 'string') return `"${v.value as string}"`
  return String(v.value ?? value)
}
