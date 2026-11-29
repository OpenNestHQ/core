import { randomBytes } from 'node:crypto'
import type {
  DSLFeedback,
  ResumeAnswer,
  RunResult,
  Session,
  SuggestionResponse,
  SuggestionSummary,
  UserInteraction,
} from '@opennest/sdk'
import { compareAssurance } from '@opennest/vm'
import type { ApprovalRequirement } from '@opennest/vm'
import { toToolResult } from './result.js'
import type { ApprovalPrompt, BlockedCode, ToolResult } from './result.js'
import type {
  ApprovalCheck,
  ApprovalRequest,
  ApprovalTicket,
  HumanApprovalChannel,
} from './approval/channel.js'

/** Structural subset of `OpenNestClient` consumed by the guarded runtime. */
export interface InteractionClient {
  runDsl(dsl: string): Promise<RunResult>
  analyze(dsl: string): DSLFeedback
  resumePending(answer: ResumeAnswer): Promise<RunResult>
  getPendingInteraction(): UserInteraction | null
  cancel(): Promise<RunResult>
  getSession(): Session
  getSuggestions(): SuggestionSummary[]
  answerSuggestion(id: string, answer: SuggestionResponse): Promise<RunResult>
  dismissSuggestion(id: string): boolean
}

/** An answer to the pending interaction, or a request to check an approval. */
export type RuntimeAnswer = ResumeAnswer | { type: 'approval'; code?: string }

export interface GuardedRuntime {
  runDsl(dsl: string): Promise<ToolResult>
  check(dsl: string): Promise<ToolResult>
  respond(answer: RuntimeAnswer): Promise<ToolResult>
  answerSuggestion(id: string, answer: SuggestionResponse): Promise<ToolResult>
  /** Releases any approval ticket, then cancels the program. */
  cancel(): Promise<ToolResult>
  /** Where the user must approve, or `null` when no approval is pending. */
  getPendingApproval(): ApprovalPrompt | null
}

export interface ApprovalOptions {
  /** The channels that can reach a human, in any order. */
  channels: HumanApprovalChannel[]
  /** How long a push approval may be waited for inline, in ms. */
  inlineWaitMs?: number
  /** Clock used for ticket expiry, in ms since the epoch. */
  now?: () => number
}

export const DEFAULT_MAX_FAILED_RESUMES = 2
export const DEFAULT_INLINE_WAIT_MS = 20_000
/** Upper bound for the inline wait, so a huge value cannot overflow timers. */
export const MAX_INLINE_WAIT_MS = 60_000

// State-desync codes are retryable on purpose: they escalate to
// interaction_aborted + cancel() and self-heal instead of deadlocking.
const RETRYABLE_CODES = [
  'interaction_id_mismatch',
  'interaction_type_mismatch',
  'unknown_device_id',
  'no_pending_interaction',
  'no_pending_program',
  'invalid_response',
]

// Codes `answerSuggestion` reports as-is: toToolResult would flatten them
// to `execution_failed`. Only `invalid_response` spends the retry budget;
// `interaction_type_mismatch` neither spends nor resets it.
const SUGGESTION_ERROR_CODES = [
  'suggestion_not_found',
  'suggestion_unavailable',
  'interaction_type_mismatch',
  'invalid_response',
]

const SUGGESTION_ABORT_MESSAGE =
  'Too many invalid answers; this suggestion was dismissed. Other suggestions and the session are unchanged.'
const RUN_DSL_BLOCKED_MESSAGE =
  'Resolve the pending interaction with `respond`, or call `cancel`. `run_dsl` is disabled until then.'
const CHECK_BLOCKED_MESSAGE =
  'Resolve the pending interaction with `respond`, or call `cancel`. `run_dsl` (including `dryRun`) is disabled until then.'
const NO_PENDING_MESSAGE = 'No interaction is pending. Execute a program first.'
const ABORT_MESSAGE =
  'Too many invalid answers; the pending interaction was cancelled. Ask the user again from the start.'
const FIX_PROGRAM_HINT = 'Fix the HomeDSL program and call `run_dsl` again.'
const SECRET_QUESTION_MESSAGE =
  'This question needs a secret from the user; no channel in this setup can collect it.'
const NO_CHANNEL_MESSAGE =
  "This action needs the user's approval, and no approval channel can reach them. The program was cancelled."
const DENIED_MESSAGE = 'The user denied the action.'
const EXPIRED_MESSAGE =
  'The approval request expired; the program was cancelled. Run it again to send a new request.'
const INVALID_CODE_MESSAGE =
  'The code is not valid. Ask the user to read it again; never guess it.'
const NO_PENDING_APPROVAL_MESSAGE = 'No approval is pending.'
const RESUME_FAILED_MESSAGE =
  'The approved action could not be resumed; the program was cancelled. Run it again if needed.'
const ANSWER_SUGGESTION_BLOCKED_MESSAGE =
  'Resolve the pending interaction with `respond`, or call `cancel`. `answer_suggestion` is disabled until then.'

/** A ticket the runtime can rely on: a known method and a real expiry. */
function isValidTicket(ticket: unknown): ticket is ApprovalTicket {
  if (typeof ticket !== 'object' || ticket === null) return false
  const { channel, method, expiresAt } = ticket as Partial<ApprovalTicket>
  return (
    typeof channel === 'string' &&
    (method === 'code' || method === 'push') &&
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    !Number.isNaN(new Date(expiresAt).getTime())
  )
}

function approvalPromptCopy(ticket: ApprovalTicket): string {
  return ticket.method === 'code'
    ? `A 6-digit code was sent to the user through ${ticket.channel}. Ask the user for it, then call \`respond\` with { "type": "approval", "code": "<code>" }. Never guess it.`
    : `The user must approve on their phone (${ticket.channel}). Tell them, then call \`respond\` with { "type": "approval" } to check.`
}

function approvalRequiredMessage(channel: string): string {
  return `This action needs the user's approval through ${channel}; answer with { "type": "approval" }.`
}

function clampWaitMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_INLINE_WAIT_MS
  }
  return Math.min(Math.max(0, Math.floor(value)), MAX_INLINE_WAIT_MS)
}

function approvalOf(
  interaction: UserInteraction | null,
): ApprovalRequirement | undefined {
  if (interaction === null) return undefined
  return 'approval' in interaction ? interaction.approval : undefined
}

/** A ticket the runtime holds for the interaction the VM is paused on. */
interface PendingApproval {
  interactionId: string
  interactionType: UserInteraction['type']
  channel: HumanApprovalChannel
  ticket: ApprovalTicket
}

function failedResult(
  code: string,
  message: string,
  hint?: string,
): ToolResult {
  return {
    status: 'failed',
    error: { code, message, ...(hint !== undefined ? { hint } : {}) },
  }
}

function coreErrorResult(error: unknown): ToolResult {
  const message = (error as Error | null | undefined)?.message
  return failedResult('core_error', String(message ?? error))
}

function blockedResult(
  code: BlockedCode,
  message: string,
  interaction: UserInteraction | null,
): ToolResult {
  return {
    status: 'blocked',
    error: {
      code,
      message,
      ...(interaction === null ? {} : { interactionType: interaction.type }),
    },
  }
}

/**
 * Pre-classify a program via `analyze` — `RunResult.errors` carries no
 * provenance, so parse and validation failures can only be told apart before
 * execution. Returns `null` when the program is clean and the run may proceed.
 */
function classifyFeedback(feedback: DSLFeedback): ToolResult | null {
  if (feedback.parseErrors.length > 0) {
    return failedResult(
      'parse_error',
      feedback.parseErrors.map(error => error.message).join('; '),
      FIX_PROGRAM_HINT,
    )
  }
  if (feedback.validationErrors.length > 0) {
    return failedResult(
      'validation_error',
      feedback.validationErrors.map(error => error.message).join('; '),
      FIX_PROGRAM_HINT,
    )
  }
  return null
}

export function createGuardedRuntime(
  client: InteractionClient,
  options?: { maxFailedResumes?: number; approval?: ApprovalOptions },
): GuardedRuntime {
  const maxFailedResumes =
    options?.maxFailedResumes ?? DEFAULT_MAX_FAILED_RESUMES
  const channels = options?.approval?.channels ?? []
  const inlineWaitMs = clampWaitMs(options?.approval?.inlineWaitMs)
  const now = options?.approval?.now ?? Date.now
  let pendingApproval: PendingApproval | null = null
  let failedResumes = 0
  // Invalid-answer counters per suggestion id, separate from `respond`'s.
  const failedSuggestions = new Map<string, number>()
  // Length of `session.history` when the current program started: the SDK's
  // `executed` is the whole history, so results are sliced from here.
  let executedBaseline = 0

  /** Best-effort cancel: the program must not run, whatever else fails. */
  const cancelProgram = async (): Promise<void> => {
    try {
      await client.cancel()
      executedBaseline = client.getSession().history.length
    } catch {
      // fail closed even if the core cannot be reached
    }
  }

  const releasePending = (): void => {
    const held = pendingApproval
    pendingApproval = null
    if (held === null) return
    try {
      held.channel.release(held.ticket)
    } catch {
      // the ticket is forgotten on our side either way
    }
  }

  const promptFor = (held: PendingApproval): ApprovalPrompt => ({
    channel: held.ticket.channel,
    method: held.ticket.method,
    prompt: approvalPromptCopy(held.ticket),
    expiresAt: new Date(held.ticket.expiresAt).toISOString(),
  })

  /**
   * Project a run result. An interaction with `approval` is never handed to
   * the agent: it is routed to a human channel, or the program is cancelled.
   */
  const handleRunResult = async (result: RunResult): Promise<ToolResult> => {
    const interaction = result.interaction
    const requirement = approvalOf(interaction)
    if (interaction === null || requirement === undefined) {
      return toToolResult(result, { executedFrom: executedBaseline })
    }
    releasePending()
    if (requirement.secret === true) {
      await cancelProgram()
      return failedResult('approval_unavailable', SECRET_QUESTION_MESSAGE)
    }
    const request: ApprovalRequest = {
      requestId: randomBytes(16).toString('hex'),
      interactionId: interaction.id,
      requirement,
    }
    const candidates = channels
      .filter(channel => {
        if (compareAssurance(channel.level, requirement.level) < 0) {
          return false
        }
        try {
          return channel.supports(request)
        } catch {
          return false
        }
      })
      // Stable sort: equal levels keep their configured order.
      .sort((a, b) => compareAssurance(b.level, a.level))
    for (const channel of candidates) {
      let ticket: ApprovalTicket
      try {
        ticket = await channel.request(request)
      } catch {
        continue
      }
      if (!isValidTicket(ticket)) {
        // Unusable ticket: treat it like a failed send.
        try {
          channel.release(ticket)
        } catch {
          // nothing more to do for a ticket we will not use
        }
        continue
      }
      pendingApproval = {
        interactionId: interaction.id,
        interactionType: interaction.type,
        channel,
        ticket,
      }
      if (ticket.method === 'push') {
        return checkPending({ waitMs: inlineWaitMs }, true)
      }
      return {
        status: 'waiting_for_approval',
        approval: promptFor(pendingApproval),
      }
    }
    await cancelProgram()
    return failedResult('approval_unavailable', NO_CHANNEL_MESSAGE)
  }

  /**
   * Ask the channel for the decision on the held ticket and act on it. The
   * VM is only resumed from here, with the channel's decision.
   */
  const checkPending = async (
    input: { code?: string; waitMs?: number },
    inline: boolean,
  ): Promise<ToolResult> => {
    const held = pendingApproval
    if (held === null) {
      return blockedResult(
        'no_pending_approval',
        NO_PENDING_APPROVAL_MESSAGE,
        null,
      )
    }
    let decision: ApprovalCheck
    if (now() >= held.ticket.expiresAt) {
      decision = { status: 'expired' }
    } else {
      try {
        decision = await held.channel.check(held.ticket, input)
      } catch {
        decision = { status: 'pending' }
      }
      // The pending state may have changed while the channel was waited on.
      if (pendingApproval !== held) {
        return blockedResult(
          'no_pending_approval',
          NO_PENDING_APPROVAL_MESSAGE,
          null,
        )
      }
    }
    switch (decision.status) {
      case 'approved': {
        releasePending()
        if (held.interactionType !== 'confirmation') {
          // Only confirmations can be answered from a channel decision.
          await cancelProgram()
          return failedResult('approval_unavailable', NO_CHANNEL_MESSAGE)
        }
        let result: RunResult
        try {
          result = await client.resumePending({
            type: 'confirmation',
            confirmed: true,
          })
        } catch (error) {
          await cancelProgram()
          return coreErrorResult(error)
        }
        failedResumes = 0
        if (result.status === 'error' && resumeLeftCoreStuck(result)) {
          // Never leave the core paused with no ticket behind it.
          await cancelProgram()
          return failedResult('interaction_aborted', RESUME_FAILED_MESSAGE)
        }
        return handleRunResult(result)
      }
      case 'denied': {
        releasePending()
        try {
          const result = await client.resumePending({
            type: 'confirmation',
            confirmed: false,
          })
          // A denial ends the program: never let it run on or pause again.
          if (result.status === 'awaiting_interaction') await cancelProgram()
        } catch {
          await cancelProgram()
        }
        failedResumes = 0
        return failedResult('approval_denied', DENIED_MESSAGE)
      }
      case 'expired': {
        releasePending()
        await cancelProgram()
        failedResumes = 0
        return failedResult('approval_expired', EXPIRED_MESSAGE)
      }
      case 'invalid': {
        if (inline) break
        failedResumes += 1
        if (failedResumes > maxFailedResumes) {
          releasePending()
          await cancelProgram()
          failedResumes = 0
          return failedResult('interaction_aborted', ABORT_MESSAGE)
        }
        return failedResult('invalid_code', INVALID_CODE_MESSAGE)
      }
      case 'pending':
        break
    }
    return { status: 'waiting_for_approval', approval: promptFor(held) }
  }

  /**
   * After a failed resume: was the answer refused (retryable code), or is the
   * core still paused? Either way the core must not stay paused.
   */
  const resumeLeftCoreStuck = (result: RunResult): boolean => {
    const code = result.errors[0]?.code
    if (code !== undefined && RETRYABLE_CODES.includes(code)) return true
    try {
      return client.getPendingInteraction() !== null
    } catch {
      return true
    }
  }

  /** Returns a blocked result while an approval ticket is held. */
  const approvalGuard = (message: string): ToolResult | null =>
    pendingApproval === null
      ? null
      : {
          status: 'blocked',
          error: {
            code: 'interaction_pending',
            message,
            interactionType: pendingApproval.interactionType,
          },
        }

  const runDsl = async (dsl: string): Promise<ToolResult> => {
    const held = approvalGuard(RUN_DSL_BLOCKED_MESSAGE)
    if (held !== null) return held
    let pending: UserInteraction | null
    try {
      pending = client.getPendingInteraction()
    } catch (error) {
      return coreErrorResult(error)
    }
    if (pending !== null) {
      return blockedResult(
        'interaction_pending',
        RUN_DSL_BLOCKED_MESSAGE,
        pending,
      )
    }
    let feedback: DSLFeedback
    try {
      feedback = client.analyze(dsl)
    } catch (error) {
      return coreErrorResult(error)
    }
    const preclassified = classifyFeedback(feedback)
    if (preclassified !== null) {
      return preclassified
    }
    let result: RunResult
    try {
      executedBaseline = client.getSession().history.length
      result = await client.runDsl(dsl)
    } catch (error) {
      return coreErrorResult(error)
    }
    failedResumes = 0
    // A new command drops every open suggestion, and their counters.
    failedSuggestions.clear()
    return handleRunResult(result)
  }

  const check = async (dsl: string): Promise<ToolResult> => {
    const held = approvalGuard(CHECK_BLOCKED_MESSAGE)
    if (held !== null) return held
    let pending: UserInteraction | null
    try {
      pending = client.getPendingInteraction()
    } catch (error) {
      return coreErrorResult(error)
    }
    if (pending !== null) {
      return blockedResult(
        'interaction_pending',
        CHECK_BLOCKED_MESSAGE,
        pending,
      )
    }
    let feedback: DSLFeedback
    try {
      feedback = client.analyze(dsl)
    } catch (error) {
      return coreErrorResult(error)
    }
    const preclassified = classifyFeedback(feedback)
    if (preclassified !== null) {
      return preclassified
    }
    failedResumes = 0
    return { status: 'completed' }
  }

  const respond = async (answer: RuntimeAnswer): Promise<ToolResult> => {
    let pending: UserInteraction | null
    try {
      pending = client.getPendingInteraction()
    } catch (error) {
      return coreErrorResult(error)
    }
    // Drop a ticket whose interaction the core is no longer paused on.
    if (
      pendingApproval !== null &&
      pending?.id !== pendingApproval.interactionId
    ) {
      releasePending()
    }
    if (answer.type === 'approval') {
      const input = {
        ...(answer.code !== undefined ? { code: answer.code } : {}),
        waitMs: inlineWaitMs,
      }
      return checkPending(input, false)
    }
    if (pendingApproval !== null) {
      // The agent cannot answer for the human: no budget, no core call.
      return failedResult(
        'approval_required',
        approvalRequiredMessage(pendingApproval.ticket.channel),
      )
    }
    if (pending === null) {
      return blockedResult('no_pending_interaction', NO_PENDING_MESSAGE, null)
    }
    if (approvalOf(pending) !== undefined) {
      // Paused on an approval the runtime holds no ticket for: fail closed.
      await cancelProgram()
      failedResumes = 0
      return failedResult('approval_unavailable', NO_CHANNEL_MESSAGE)
    }
    let result: RunResult
    try {
      result = await client.resumePending(answer)
    } catch (error) {
      return coreErrorResult(error)
    }
    const code = result.errors[0]?.code
    if (
      result.status === 'error' &&
      code !== undefined &&
      RETRYABLE_CODES.includes(code)
    ) {
      failedResumes += 1
      if (failedResumes > maxFailedResumes) {
        try {
          await client.cancel()
          // The core reset the session: re-read rather than assume 0.
          executedBaseline = client.getSession().history.length
        } catch {
          // cancel is best-effort once the retry budget is exhausted
        }
        failedResumes = 0
        return failedResult('interaction_aborted', ABORT_MESSAGE)
      }
      return failedResult(
        code,
        result.errors.map(error => error.message).join('; '),
      )
    }
    failedResumes = 0
    return handleRunResult(result)
  }

  const answerSuggestion = async (
    id: string,
    answer: SuggestionResponse,
  ): Promise<ToolResult> => {
    const held = approvalGuard(ANSWER_SUGGESTION_BLOCKED_MESSAGE)
    if (held !== null) return held
    let pending: UserInteraction | null
    try {
      pending = client.getPendingInteraction()
    } catch (error) {
      return coreErrorResult(error)
    }
    if (pending !== null) {
      return blockedResult(
        'interaction_pending',
        ANSWER_SUGGESTION_BLOCKED_MESSAGE,
        pending,
      )
    }
    let result: RunResult
    try {
      executedBaseline = client.getSession().history.length
      result = await client.answerSuggestion(id, answer)
    } catch (error) {
      return coreErrorResult(error)
    }
    const code = result.errors[0]?.code
    if (
      result.status === 'error' &&
      code !== undefined &&
      SUGGESTION_ERROR_CODES.includes(code)
    ) {
      const message = result.errors.map(error => error.message).join('; ')
      if (code !== 'invalid_response') {
        // A wrong answer type spends no budget and leaves the counter as is.
        if (code !== 'interaction_type_mismatch') failedSuggestions.delete(id)
        return failedResult(code, message)
      }
      const count = (failedSuggestions.get(id) ?? 0) + 1
      if (count > maxFailedResumes) {
        failedSuggestions.delete(id)
        try {
          client.dismissSuggestion(id)
        } catch {
          // dismissal is best-effort once the retry budget is exhausted
        }
        return failedResult('suggestion_aborted', SUGGESTION_ABORT_MESSAGE)
      }
      failedSuggestions.set(id, count)
      return failedResult(code, message)
    }
    failedSuggestions.delete(id)
    return handleRunResult(result)
  }

  const cancel = async (): Promise<ToolResult> => {
    releasePending()
    failedResumes = 0
    try {
      const result = await client.cancel()
      executedBaseline = client.getSession().history.length
      // The VM dropped every open suggestion, so their counters go too.
      failedSuggestions.clear()
      return toToolResult(result)
    } catch (error) {
      return coreErrorResult(error)
    }
  }

  const getPendingApproval = (): ApprovalPrompt | null =>
    pendingApproval === null || now() >= pendingApproval.ticket.expiresAt
      ? null
      : promptFor(pendingApproval)

  return {
    runDsl,
    check,
    respond,
    answerSuggestion,
    cancel,
    getPendingApproval,
  }
}
