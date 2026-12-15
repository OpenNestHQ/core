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
import type { Adjustment } from '@opennest/rules'
import { resolveApprovers } from './approval/approvers.js'
import { renderSubject } from './approval/render.js'
import { toToolResult, writtenAdjustments } from './result.js'
import type {
  ApprovalPrompt,
  ApprovalReceipt,
  BlockedCode,
  ToolResult,
} from './result.js'
import type {
  ApprovalCheck,
  ApprovalRequest,
  ApprovalTicket,
  HumanApprovalChannel,
} from './approval/channel.js'
import {
  isApproval,
  isElicitable,
  toElicitationForm,
  toQuestionAnswer,
} from './approval/elicitation.js'
import type {
  ElicitableInteraction,
  ElicitationForm,
  ElicitationOutcome,
} from './approval/elicitation.js'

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

/** What the MCP client declared for the current call. */
export interface RuntimeEnv {
  /** The client accepts form-mode elicitation on this call. */
  elicitation?: boolean
}

/**
 * A tool result, or a request for the server to elicit the user. The second
 * one is internal: the server resolves it and it never reaches the agent.
 */
export type RuntimeResult =
  ToolResult | { status: 'needs_elicitation'; form: ElicitationForm }

export interface GuardedRuntime {
  runDsl(dsl: string, env?: RuntimeEnv): Promise<RuntimeResult>
  check(dsl: string, env?: RuntimeEnv): Promise<RuntimeResult>
  respond(answer: RuntimeAnswer, env?: RuntimeEnv): Promise<RuntimeResult>
  answerSuggestion(
    id: string,
    answer: SuggestionResponse,
    env?: RuntimeEnv,
  ): Promise<RuntimeResult>
  /** Releases any approval ticket, then cancels the program. */
  cancel(env?: RuntimeEnv): Promise<ToolResult>
  /** Where the user must approve, or `null` when no approval is pending. */
  getPendingApproval(env?: RuntimeEnv): ApprovalPrompt | null
  /** Whether a `needs_elicitation` result is waiting for the client's answer. */
  hasPendingElicitation(env?: RuntimeEnv): boolean
  /** Acts on the client's answer to the pending elicitation. */
  resolveElicitation(
    outcome: ElicitationOutcome,
    env?: RuntimeEnv,
  ): Promise<RuntimeResult>
}

export interface ApprovalOptions {
  /**
   * The channels that can reach a human. The strongest level is tried first;
   * equal levels keep this order.
   */
  channels: HumanApprovalChannel[]
  /** Who approves for a device without owners. */
  defaultApprovers?: string[]
  /** How long a push approval may be waited for inline, in ms. */
  inlineWaitMs?: number
  /** Clock used for ticket expiry, in ms since the epoch. */
  now?: () => number
  /**
   * Called when a channel fails to send a request (it threw, or returned an
   * unusable ticket), before the next channel is tried. Diagnostics only: it
   * changes no result, and an error it throws is ignored.
   */
  onChannelError?: (channel: string, error: unknown) => void
}

export const DEFAULT_MAX_FAILED_RESUMES = 2
/** Wrong codes accepted per approval request, whatever the retry budget. */
export const MAX_WRONG_CODES = 3
/** Failed approval requests (aborted or expired) that start a cool-down. */
export const MAX_FAILED_APPROVALS = 3
/** The window those failures are counted in, and the cool-down length. */
export const APPROVAL_COOLDOWN_MS = 10 * 60_000
/** Approval requests sent to a human (push fatigue) per sliding window. */
export const MAX_APPROVAL_REQUESTS = 6
/** The window those requests are counted in. */
export const APPROVAL_REQUEST_WINDOW_MS = 10 * 60_000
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
const COOLDOWN_MESSAGE =
  'Approvals are paused for 10 minutes after repeated failed or expired approval requests. The program was cancelled; try again later.'
const TOO_MANY_REQUESTS_MESSAGE =
  'Too many approval requests: approvals are paused for a few minutes.'
const WRONG_CODES_MESSAGE =
  'Too many wrong codes; the approval request was cancelled. Run the program again to send a new code.'
const RESUME_FAILED_MESSAGE =
  'The approved action could not be resumed; the program was cancelled. Run it again if needed.'
const ANSWER_SUGGESTION_BLOCKED_MESSAGE =
  'Resolve the pending interaction with `respond`, or call `cancel`. `answer_suggestion` is disabled until then.'

/**
 * A ticket the runtime can rely on: for this request, with a known method and
 * a real expiry.
 */
function isValidTicket(
  ticket: unknown,
  request: ApprovalRequest,
): ticket is ApprovalTicket {
  if (typeof ticket !== 'object' || ticket === null) return false
  const { requestId, channel, method, expiresAt } =
    ticket as Partial<ApprovalTicket>
  return (
    requestId === request.requestId &&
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

/** Shown where an elicitation is pending: the user answers in the client. */
const ELICITATION_CHANNEL = 'the MCP client'
/** The route name of MCP elicitation, reserved among channel names. */
const ELICITATION_ROUTE = 'elicitation'

/** Says the user approved through `channel`, naming the deciding rule. */
function receiptOf(
  channel: string,
  method: ApprovalReceipt['method'],
  requirement: ApprovalRequirement | undefined,
): ApprovalReceipt {
  const rule = requirement?.rule
  return {
    status: 'approved',
    channel,
    method,
    ...(rule === undefined ? {} : { rule }),
  }
}

function elicitationReceipt(interaction: UserInteraction): ApprovalReceipt {
  return receiptOf('MCP client', 'elicitation', approvalOf(interaction))
}

/** Whether the route lets the request go through the channel named `name`. */
function routeAllows(requirement: ApprovalRequirement, name: string): boolean {
  const names = requirement.route?.channels
  return names === undefined || names.includes(name)
}

function approvalRequiredMessage(channel: string): string {
  return `This action needs the user's approval through ${channel}; answer with { "type": "approval" }.`
}

/** The inline wait actually used for `inlineWaitMs`, in ms. */
export function clampWaitMs(value: number | undefined): number {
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
  requirement: ApprovalRequirement
  channel: HumanApprovalChannel
  ticket: ApprovalTicket
  /** Wrong codes submitted for this request. */
  wrongCodes: number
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
  options?: {
    maxFailedResumes?: number
    approval?: ApprovalOptions
    takeAdjustments?: (programId: string) => Adjustment[]
  },
): GuardedRuntime {
  const maxFailedResumes =
    options?.maxFailedResumes ?? DEFAULT_MAX_FAILED_RESUMES
  const channels = options?.approval?.channels ?? []
  const defaultApprovers = options?.approval?.defaultApprovers ?? []
  const inlineWaitMs = clampWaitMs(options?.approval?.inlineWaitMs)
  const now = options?.approval?.now ?? Date.now
  const onChannelError = options?.approval?.onChannelError
  const reportChannelError = (channel: string, error: unknown): void => {
    try {
      onChannelError?.(channel, error)
    } catch {
      // A diagnostic must not change the outcome of the request.
    }
  }
  let pendingApproval: PendingApproval | null = null
  // The interaction a `needs_elicitation` result asked the client about.
  let pendingElicitation: ElicitableInteraction | null = null
  const takeAdjustments = options?.takeAdjustments

  // Take the rewrites once the program is over (completed or in error), so a
  // later result never reports a finished program's. While it waits for the
  // user they stay in the log: the completed result after `respond` reports
  // them, so no rewrite is silent.
  const projectResult = (
    result: RunResult,
    executedFrom: number,
  ): ToolResult => {
    if (
      result.status === 'awaiting_interaction' ||
      takeAdjustments === undefined
    ) {
      return toToolResult(result, { executedFrom })
    }
    let adjustments: Adjustment[] = []
    try {
      adjustments = takeAdjustments(client.getSession().programId)
    } catch {
      // Adjustments are informational: a failure here must not turn an
      // executed program into an error result.
    }
    return toToolResult(result, { executedFrom, adjustments })
  }
  let failedResumes = 0
  // When recent approval requests failed, and until when approvals pause.
  let failedApprovals: number[] = []
  let pausedUntil = -Infinity
  // When the approval requests of the current window reached a human.
  let sentRequests: number[] = []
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

  /**
   * The rewrites this program wrote so far, taken from the log. Read before
   * the program is cancelled: cancelling resets the session.
   */
  const takeWrittenAdjustments = (): Adjustment[] => {
    if (takeAdjustments === undefined) return []
    try {
      const session = client.getSession()
      const executed = session.history.slice(executedBaseline)
      return writtenAdjustments(executed, takeAdjustments(session.programId))
    } catch {
      // Adjustments are informational: the failure is reported regardless.
      return []
    }
  }

  /** Adds the rewrites written so far to a failure that ends the program. */
  const withAdjustments = (
    result: ToolResult,
    adjustments: Adjustment[],
  ): ToolResult =>
    result.status === 'failed' && adjustments.length > 0
      ? { ...result, adjustments }
      : result

  /** Cancels the program, reporting the rewrites it wrote before. */
  const endProgram = async (result: ToolResult): Promise<ToolResult> => {
    const adjustments = takeWrittenAdjustments()
    await cancelProgram()
    return withAdjustments(result, adjustments)
  }

  /** Counts a failed approval request; enough of them pause approvals. */
  const recordFailedApproval = (): void => {
    const at = now()
    failedApprovals = failedApprovals.filter(
      time => at - time < APPROVAL_COOLDOWN_MS,
    )
    failedApprovals.push(at)
    if (failedApprovals.length >= MAX_FAILED_APPROVALS) {
      pausedUntil = at + APPROVAL_COOLDOWN_MS
      failedApprovals = []
    }
  }

  /** Requests sent in the current window, oldest first. */
  const recentRequests = (): number[] => {
    const at = now()
    sentRequests = sentRequests.filter(
      time => at - time < APPROVAL_REQUEST_WINDOW_MS,
    )
    return sentRequests
  }

  /** Whether one more request may reach a human (fail closed on a bad clock). */
  const mayRequest = (): boolean =>
    Number.isFinite(now()) && recentRequests().length < MAX_APPROVAL_REQUESTS

  const recordRequest = (): void => {
    sentRequests.push(now())
  }

  /** Asks the client to elicit the user, within the request limit. */
  const offerElicitation = (
    interaction: ElicitableInteraction,
  ): RuntimeResult | null => {
    if (!mayRequest()) return null
    recordRequest()
    pendingElicitation = interaction
    return { status: 'needs_elicitation', form: toElicitationForm(interaction) }
  }

  /** Approvals stay paused until the cool-down is over (fail closed). */
  const approvalsPaused = (): boolean => !(now() >= pausedUntil)

  /**
   * Forgets the held ticket. By default a request that saw a wrong code or
   * ran past its expiry counts as failed; the human's decision never does.
   */
  const releasePending = (failed?: boolean): void => {
    const held = pendingApproval
    pendingApproval = null
    if (held === null) return
    const counts =
      failed ?? (held.wrongCodes > 0 || !(now() < held.ticket.expiresAt))
    if (counts) recordFailedApproval()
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
  const handleRunResult = async (
    result: RunResult,
    env: RuntimeEnv | undefined,
  ): Promise<RuntimeResult> => {
    const interaction = result.interaction
    const requirement = approvalOf(interaction)
    if (interaction === null || requirement === undefined) {
      return projectResult(result, executedBaseline)
    }
    releasePending()
    pendingElicitation = null
    if (requirement.secret === true) {
      return endProgram(
        failedResult('approval_unavailable', SECRET_QUESTION_MESSAGE),
      )
    }
    if (approvalsPaused()) {
      return endProgram(failedResult('approval_unavailable', COOLDOWN_MESSAGE))
    }
    if (!mayRequest()) {
      return endProgram(
        failedResult('approval_unavailable', TOO_MANY_REQUESTS_MESSAGE),
      )
    }
    const request: ApprovalRequest = {
      requestId: randomBytes(16).toString('hex'),
      interactionId: interaction.id,
      requirement,
      text: renderSubject(requirement.subject),
      approvers: resolveApprovers(requirement, defaultApprovers),
    }
    // Only an action approval can be answered from a channel: a question
    // needs a value, which only elicitation carries.
    const pluginChannels =
      requirement.subject.kind === 'actions' ? channels : []
    const candidates = pluginChannels
      .filter(channel => {
        if (compareAssurance(channel.level, requirement.level) < 0) {
          return false
        }
        if (!routeAllows(requirement, channel.name)) return false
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
      } catch (error) {
        reportChannelError(channel.name, error)
        continue
      }
      // The channel answered: a human was reached, whatever the ticket.
      recordRequest()
      if (!isValidTicket(ticket, request)) {
        // Unusable ticket: treat it like a failed send.
        reportChannelError(
          channel.name,
          new Error('the channel returned an unusable ticket'),
        )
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
        requirement,
        channel,
        ticket,
        wrongCodes: 0,
      }
      if (ticket.method === 'push') {
        return checkPending({ waitMs: inlineWaitMs }, true, env)
      }
      return {
        status: 'waiting_for_approval',
        approval: promptFor(pendingApproval),
      }
    }
    // The weakest channel, last: only when the client declared it and the
    // requirement (level and route) accepts it.
    if (
      env?.elicitation === true &&
      compareAssurance('client_elicitation', requirement.level) >= 0 &&
      routeAllows(requirement, ELICITATION_ROUTE) &&
      isElicitable(interaction)
    ) {
      const offered = offerElicitation(interaction)
      if (offered !== null) return offered
      return endProgram(
        failedResult('approval_unavailable', TOO_MANY_REQUESTS_MESSAGE),
      )
    }
    return endProgram(failedResult('approval_unavailable', NO_CHANNEL_MESSAGE))
  }

  /**
   * Projects the run resumed by a human approval: if it completes, the agent
   * is told the user approved. A later approval resolved in the same call has
   * already been reported, and is kept.
   */
  const handleApprovedRun = async (
    result: RunResult,
    receipt: ApprovalReceipt,
    env: RuntimeEnv | undefined,
  ): Promise<RuntimeResult> => {
    const outcome = await handleRunResult(result, env)
    if (outcome.status !== 'completed' || outcome.approval !== undefined) {
      return outcome
    }
    return { ...outcome, approval: { ...receipt } }
  }

  /** Resumes a confirmation the human approved; fails closed on errors. */
  const resumeApproved = async (
    receipt: ApprovalReceipt,
    env: RuntimeEnv | undefined,
  ): Promise<RuntimeResult> => {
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
      return endProgram(
        failedResult('interaction_aborted', RESUME_FAILED_MESSAGE),
      )
    }
    return handleApprovedRun(result, receipt, env)
  }

  /** Resumes a confirmation the human denied, and ends the program. */
  const resumeDenied = async (): Promise<ToolResult> => {
    let adjustments: Adjustment[]
    try {
      const result = await client.resumePending({
        type: 'confirmation',
        confirmed: false,
      })
      adjustments = takeWrittenAdjustments()
      // A denial ends the program: never let it run on or pause again, and
      // never leave the core paused after a failed resume.
      if (
        result.status === 'awaiting_interaction' ||
        (result.status === 'error' && resumeLeftCoreStuck(result))
      ) {
        await cancelProgram()
      }
    } catch {
      adjustments = takeWrittenAdjustments()
      await cancelProgram()
    }
    failedResumes = 0
    return withAdjustments(
      failedResult('approval_denied', DENIED_MESSAGE),
      adjustments,
    )
  }

  /**
   * Ask the channel for the decision on the held ticket and act on it. The
   * VM is only resumed from here, with the channel's decision.
   */
  const checkPending = async (
    input: { code?: string; waitMs?: number },
    inline: boolean,
    env: RuntimeEnv | undefined,
  ): Promise<RuntimeResult> => {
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
        releasePending(false)
        if (held.interactionType !== 'confirmation') {
          // Only confirmations can be answered from a channel decision.
          return endProgram(
            failedResult('approval_unavailable', NO_CHANNEL_MESSAGE),
          )
        }
        const { channel, method } = held.ticket
        return resumeApproved(receiptOf(channel, method, held.requirement), env)
      }
      case 'denied': {
        releasePending(false)
        return resumeDenied()
      }
      case 'expired': {
        releasePending(true)
        failedResumes = 0
        return endProgram(failedResult('approval_expired', EXPIRED_MESSAGE))
      }
      case 'invalid': {
        if (inline) break
        held.wrongCodes += 1
        if (held.wrongCodes >= MAX_WRONG_CODES) {
          releasePending(true)
          failedResumes = 0
          return endProgram(
            failedResult('interaction_aborted', WRONG_CODES_MESSAGE),
          )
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

  /** Returns a blocked result while an approval is pending. */
  const approvalGuard = (message: string): ToolResult | null => {
    const interactionType =
      pendingApproval?.interactionType ?? pendingElicitation?.type
    return interactionType === undefined
      ? null
      : {
          status: 'blocked',
          error: { code: 'interaction_pending', message, interactionType },
        }
  }

  /** Ends the program behind the pending elicitation. */
  const abandonElicitation = async (
    result: ToolResult,
  ): Promise<ToolResult> => {
    pendingElicitation = null
    failedResumes = 0
    return endProgram(result)
  }

  /** An unusable answer to an elicited question: ask again, within budget. */
  const reaskQuestion = async (
    interaction: ElicitableInteraction,
  ): Promise<RuntimeResult> => {
    failedResumes += 1
    if (failedResumes > maxFailedResumes) {
      return abandonElicitation(
        failedResult('interaction_aborted', ABORT_MESSAGE),
      )
    }
    return (
      offerElicitation(interaction) ??
      abandonElicitation(
        failedResult('approval_unavailable', TOO_MANY_REQUESTS_MESSAGE),
      )
    )
  }

  const resolveElicitation = async (
    outcome: ElicitationOutcome,
    env?: RuntimeEnv,
  ): Promise<RuntimeResult> => {
    const held = pendingElicitation
    if (held === null) {
      return blockedResult(
        'no_pending_approval',
        NO_PENDING_APPROVAL_MESSAGE,
        null,
      )
    }
    let pending: UserInteraction | null
    try {
      pending = client.getPendingInteraction()
    } catch (error) {
      return abandonElicitation(coreErrorResult(error))
    }
    if (pending?.id !== held.id) {
      pendingElicitation = null
      // Paused on an approval nothing was asked for: fail closed.
      if (approvalOf(pending) !== undefined) await cancelProgram()
      return blockedResult(
        'no_pending_approval',
        NO_PENDING_APPROVAL_MESSAGE,
        null,
      )
    }
    if (held.type === 'confirmation') {
      pendingElicitation = null
      return isApproval(outcome)
        ? resumeApproved(elicitationReceipt(held), env)
        : resumeDenied()
    }
    if (outcome.action !== 'accept') {
      return abandonElicitation(failedResult('approval_denied', DENIED_MESSAGE))
    }
    const answer = toQuestionAnswer(held, outcome)
    if (answer === null) return reaskQuestion(held)
    let result: RunResult
    try {
      result = await client.resumePending(answer)
    } catch (error) {
      return abandonElicitation(coreErrorResult(error))
    }
    const code = result.errors[0]?.code
    if (result.status === 'error' && code === 'invalid_response') {
      return reaskQuestion(held)
    }
    pendingElicitation = null
    failedResumes = 0
    if (result.status === 'error' && resumeLeftCoreStuck(result)) {
      return endProgram(
        failedResult('interaction_aborted', RESUME_FAILED_MESSAGE),
      )
    }
    return handleApprovedRun(result, elicitationReceipt(held), env)
  }

  const runDsl = async (
    dsl: string,
    env?: RuntimeEnv,
  ): Promise<RuntimeResult> => {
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
    return handleRunResult(result, env)
  }

  const check = async (dsl: string): Promise<RuntimeResult> => {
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

  const respond = async (
    answer: RuntimeAnswer,
    env?: RuntimeEnv,
  ): Promise<RuntimeResult> => {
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
    if (pendingElicitation !== null && pending?.id !== pendingElicitation.id) {
      pendingElicitation = null
    }
    if (answer.type === 'approval') {
      if (pendingElicitation !== null) {
        // Checking an elicited approval asks the user again, if possible.
        if (env?.elicitation === true) {
          return (
            offerElicitation(pendingElicitation) ??
            abandonElicitation(
              failedResult('approval_unavailable', TOO_MANY_REQUESTS_MESSAGE),
            )
          )
        }
        return abandonElicitation(
          failedResult('approval_unavailable', NO_CHANNEL_MESSAGE),
        )
      }
      const input = {
        ...(answer.code !== undefined ? { code: answer.code } : {}),
        waitMs: inlineWaitMs,
      }
      return checkPending(input, false, env)
    }
    const channel = pendingApproval?.ticket.channel
    if (channel !== undefined || pendingElicitation !== null) {
      // The agent cannot answer for the human: no budget, no core call.
      return failedResult(
        'approval_required',
        approvalRequiredMessage(channel ?? ELICITATION_CHANNEL),
      )
    }
    if (pending === null) {
      return blockedResult('no_pending_interaction', NO_PENDING_MESSAGE, null)
    }
    if (approvalOf(pending) !== undefined) {
      // Paused on an approval the runtime holds no ticket for: fail closed.
      failedResumes = 0
      return endProgram(
        failedResult('approval_unavailable', NO_CHANNEL_MESSAGE),
      )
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
    return handleRunResult(result, env)
  }

  const answerSuggestion = async (
    id: string,
    answer: SuggestionResponse,
    env?: RuntimeEnv,
  ): Promise<RuntimeResult> => {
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
    return handleRunResult(result, env)
  }

  const cancel = async (): Promise<ToolResult> => {
    releasePending()
    pendingElicitation = null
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
    hasPendingElicitation: () => pendingElicitation !== null,
    resolveElicitation,
  }
}
