import type { Middleware, PlannedAction } from '@opennest/vm'
import { block, PauseSignal } from '@opennest/vm'
import type { RuleBase } from './outcome.js'
import { applies, named } from './outcome.js'
import type { Template } from '../template.js'
import { compileTemplate, renderTemplate } from '../template.js'

/** Decisions beyond which those of other program runs are dropped. */
const MAX_DECISIONS = 256

const DEFAULT_MESSAGES: Record<PlannedAction['kind'], Template> = {
  set_property: compileTemplate('Set {property} on {device} to {value}?'),
  increment_property: compileTemplate(
    'Change {property} on {device} by {value}?',
  ),
  read_property: compileTemplate('Read {property} on {device}?'),
  invoke_action: compileTemplate('Run {method} on {device}?'),
}

let nextId = 0

/**
 * `use: confirm` — pauses with a `confirmation` interaction; no → blocked.
 * The answer covers one program run, statement, device and action (the
 * pipeline is replayed on resume and then finds it).
 *
 * Statements nested in one `@if` share a cursor (the same limitation as the
 * VM's `ask()`), so an identical confirm (same device, action and target)
 * met again in the same `@if` reuses the first answer.
 */
export function confirmRule(
  base: RuleBase,
  config: { message?: Template },
): Middleware {
  // Structurally the VM's `ConfirmationResumeContext`: its confirmation
  // handler stores the answer with `decisions.set(fingerprint, confirmed)`.
  const decisions = new Map<string, boolean>()

  return named(base, async (ctx, next) => {
    if (!applies(base, ctx)) return next()
    const { action, session } = ctx
    const target =
      action.kind === 'invoke_action' ? action.method : action.property
    const fingerprint = `${session.programId}::${session.cursor}::${action.device.id}::${action.kind}::${target}`

    const decision = decisions.get(fingerprint)
    if (decision === true) return next()
    if (decision === false) return block('Action denied by user')

    if (decisions.size > MAX_DECISIONS) {
      const current = `${session.programId}::`
      for (const key of decisions.keys()) {
        if (!key.startsWith(current)) decisions.delete(key)
      }
    }
    const message = renderTemplate(
      config.message ?? DEFAULT_MESSAGES[action.kind],
      action,
    )
    throw new PauseSignal(
      {
        id: `rule_confirm_${++nextId}_${Date.now().toString(36)}`,
        type: 'confirmation',
        message,
      },
      { fingerprint, decisions },
    )
  })
}
