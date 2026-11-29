import type { ResumeAnswer, UserInteraction } from '@opennest/sdk'
import { renderSubject } from './render.js'

/** A form-mode elicitation, ready for `elicitation/create`. */
export interface ElicitationForm {
  message: string
  requestedSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required: string[]
  }
}

/** What the MCP client answered. Client-provided, so untrusted. */
export type ElicitationOutcome = {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, unknown>
}

/** The interactions an elicitation form can collect an answer for. */
export type ElicitableInteraction = Extract<
  UserInteraction,
  { type: 'confirmation' | 'text_input' | 'number_input' | 'choice' }
>

export function isElicitable(
  interaction: UserInteraction,
): interaction is ElicitableInteraction {
  return (
    interaction.type === 'confirmation' ||
    interaction.type === 'text_input' ||
    interaction.type === 'number_input' ||
    interaction.type === 'choice'
  )
}

function form(message: string, key: string, schema: unknown): ElicitationForm {
  return {
    message,
    requestedSchema: {
      type: 'object',
      properties: { [key]: schema },
      required: [key],
    },
  }
}

/**
 * The form shown to the user. The message comes from the VM's subject, never
 * from the agent's wording.
 */
export function toElicitationForm(
  interaction: UserInteraction,
): ElicitationForm {
  if (!isElicitable(interaction)) {
    throw new TypeError(
      `A ${interaction.type} interaction cannot be asked through elicitation`,
    )
  }
  const message =
    interaction.approval !== undefined
      ? renderSubject(interaction.approval.subject)
      : interaction.message
  switch (interaction.type) {
    case 'confirmation':
      return form(message, 'approve', { type: 'boolean', title: 'Approve' })
    case 'number_input':
      return form(message, 'value', {
        type: 'number',
        ...(interaction.min !== undefined ? { minimum: interaction.min } : {}),
        ...(interaction.max !== undefined ? { maximum: interaction.max } : {}),
      })
    case 'text_input':
      return form(message, 'value', { type: 'string' })
    case 'choice':
      return form(message, 'value', {
        type: 'string',
        oneOf: interaction.options.map(option => ({
          const: option.value,
          title: option.label,
        })),
      })
  }
}

function contentOf(outcome: ElicitationOutcome): Record<string, unknown> {
  const { content } = outcome
  return typeof content === 'object' && content !== null ? content : {}
}

/** Only an accepted form with `approve` set to the boolean `true` approves. */
export function isApproval(outcome: ElicitationOutcome): boolean {
  return outcome.action === 'accept' && contentOf(outcome)['approve'] === true
}

/**
 * The answer to resume a question with, or `null` when the accepted content
 * does not have the shape the form asked for.
 */
export function toQuestionAnswer(
  interaction: Exclude<ElicitableInteraction, { type: 'confirmation' }>,
  outcome: ElicitationOutcome,
): ResumeAnswer | null {
  const value = contentOf(outcome)['value']
  switch (interaction.type) {
    case 'number_input':
      return typeof value === 'number' && Number.isFinite(value)
        ? { type: 'number_input', value }
        : null
    case 'text_input':
      return typeof value === 'string'
        ? { type: 'text_input', text: value }
        : null
    case 'choice':
      return typeof value === 'string' &&
        interaction.options.some(option => option.value === value)
        ? { type: 'choice', value }
        : null
  }
}
