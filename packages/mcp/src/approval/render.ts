import type { ApprovalSubject, ApprovalSubjectAction } from '@opennest/vm'

/**
 * The text shown to the person who approves: one line per action, or the
 * message of a question.
 */
export function renderSubject(subject: ApprovalSubject): string {
  if (subject.kind === 'question') return subject.message
  return subject.actions.map(renderAction).join('\n')
}

/** Control characters and line or paragraph separators. */
const LINE_BREAKING = /[\p{Cc}\u2028\u2029]+/gu

/**
 * Values come from the agent, so they must not be able to add a line that
 * reads as another action.
 */
function renderAction(action: ApprovalSubjectAction): string {
  const target = `${action.deviceName} (${action.deviceType} in ${action.room})`
  return describeAction(action, target).replace(LINE_BREAKING, ' ')
}

function describeAction(
  { operation, name, value = '', args = {} }: ApprovalSubjectAction,
  target: string,
): string {
  switch (operation) {
    case 'set_property':
      return `Set ${name} to ${value} on ${target}`
    case 'increment_property':
      return `Increase ${name} by ${value} on ${target}`
    case 'read_property':
      return `Read ${name} from ${target}`
    case 'invoke_action': {
      const list = Object.entries(args)
        .map(([key, arg]) => `${key}=${arg}`)
        .join(', ')
      return `Run ${name}(${list}) on ${target}`
    }
  }
}
