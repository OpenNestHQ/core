import type { ApprovalSubject, ApprovalSubjectAction } from '@opennest/vm'

/**
 * The text shown to the person who approves: one line per action, or the
 * message of a question.
 *
 * Each line starts with the target (from the inventory) so the agent cannot
 * push it out of view, and every value the agent chose is quoted and capped.
 */
export function renderSubject(subject: ApprovalSubject): string {
  if (subject.kind === 'question') return clean(subject.message)
  return subject.actions.map(renderAction).join('\n')
}

/** The longest value shown, in characters; longer values end with `…`. */
export const MAX_VALUE_LENGTH = 40

/** Control characters and line or paragraph separators. */
const LINE_BREAKING = /[\p{Cc}\u2028\u2029]+/gu
/** Format characters (zero-width, bidi overrides and isolates...). */
const INVISIBLE = /[\p{Cf}\p{Bidi_Control}]/gu

/**
 * Removes what could hide or reorder text, or start a line that reads as
 * another action.
 */
function clean(text: string): string {
  return text.replace(INVISIBLE, '').replace(LINE_BREAKING, ' ')
}

function field(text: string): string {
  return clean(text).trim()
}

/**
 * A value as described by the VM: strings arrive wrapped in double quotes,
 * other values (numbers, power states) as they are. Either way the result is
 * one JSON string, so quotes inside cannot close it early.
 */
function quote(described: string): string {
  const raw =
    described.length >= 2 &&
    described.startsWith('"') &&
    described.endsWith('"')
      ? described.slice(1, -1)
      : described
  const chars = [...clean(raw)]
  const capped =
    chars.length > MAX_VALUE_LENGTH
      ? `${chars.slice(0, MAX_VALUE_LENGTH).join('')}…`
      : chars.join('')
  return JSON.stringify(capped)
}

function renderAction(action: ApprovalSubjectAction): string {
  const target = `${field(action.deviceName)} (${field(action.deviceType)} in ${field(action.room)})`
  return `${target}: ${describeAction(action)}`
}

function describeAction({
  operation,
  name,
  value = '',
  args = {},
}: ApprovalSubjectAction): string {
  const shown = field(name)
  switch (operation) {
    case 'set_property':
      return `set ${shown} to ${quote(value)}`
    case 'increment_property':
      return `increase ${shown} by ${quote(value)}`
    case 'read_property':
      return `read ${shown}`
    case 'invoke_action': {
      const list = Object.entries(args)
        .map(([key, arg]) => `${field(key)}=${quote(arg)}`)
        .join(', ')
      return `run ${shown}(${list})`
    }
  }
}
