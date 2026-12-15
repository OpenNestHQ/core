import type { PlannedAction } from '@opennest/vm'
import { valueToLiteral } from './values.js'

const PLACEHOLDERS = [
  'device',
  'room',
  'type',
  'property',
  'method',
  'value',
] as const

export type Placeholder = (typeof PLACEHOLDERS)[number]

/** A compiled message: text parts and placeholders, in order. */
export interface Template {
  readonly parts: readonly (string | { readonly placeholder: Placeholder })[]
}

function isPlaceholder(name: string): name is Placeholder {
  return (PLACEHOLDERS as readonly string[]).includes(name)
}

/**
 * Compiles a message with `{device}` (device name), `{room}`, `{type}`,
 * `{property}`, `{method}` and `{value}` placeholders. A `{` with no closing
 * `}` is plain text. Throws `Error` on an unknown placeholder.
 */
export function compileTemplate(source: string): Template {
  const parts: (string | { placeholder: Placeholder })[] = []
  let text = ''
  let index = 0
  while (index < source.length) {
    const open = source.indexOf('{', index)
    if (open === -1) break
    const close = source.indexOf('}', open + 1)
    if (close === -1) break
    const name = source.slice(open + 1, close)
    if (!isPlaceholder(name)) {
      throw new Error(
        `Unknown placeholder "{${name}}" in "${source}"; allowed: ${PLACEHOLDERS.map(p => `{${p}}`).join(', ')}`,
      )
    }
    text += source.slice(index, open)
    if (text !== '') parts.push(text)
    text = ''
    parts.push({ placeholder: name })
    index = close + 1
  }
  text += source.slice(index)
  if (text !== '') parts.push(text)
  return { parts }
}

/** Renders `template` for `action`; a placeholder with no value for this action renders as empty text. */
export function renderTemplate(
  template: Template,
  action: PlannedAction,
): string {
  return template.parts
    .map(part =>
      typeof part === 'string'
        ? part
        : placeholderText(part.placeholder, action),
    )
    .join('')
}

function placeholderText(
  placeholder: Placeholder,
  action: PlannedAction,
): string {
  switch (placeholder) {
    case 'device':
      return action.device.name
    case 'room':
      return action.device.room
    case 'type':
      return action.device.type
    case 'property':
      return action.kind === 'invoke_action' ? '' : action.property
    case 'method':
      return action.kind === 'invoke_action' ? action.method : ''
    case 'value':
      return action.kind === 'set_property' ||
        action.kind === 'increment_property'
        ? String(valueToLiteral(action.value))
        : ''
  }
}
