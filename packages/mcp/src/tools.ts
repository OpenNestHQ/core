import type { Session } from '@opennest/sdk'
import { toInteractionPrompt } from './result.js'
import type { ToolResult } from './result.js'
import type {
  GuardedRuntime,
  InteractionClient,
  RuntimeEnv,
  RuntimeResult,
} from './runtime.js'
import type {
  AnswerSuggestionInput,
  RespondInput,
  RunDslInput,
} from './schemas.js'
import { toSessionSummary } from './session.js'
import type { SessionSummary } from './session.js'

export interface ToolDeps {
  client: InteractionClient & { getSession(): Session }
  runtime: GuardedRuntime
}

function coreError(error: unknown): ToolResult {
  const message = (error as Error | null | undefined)?.message
  return {
    status: 'failed',
    error: { code: 'core_error', message: String(message ?? error) },
  }
}

// `env` says what the client declared for this call (elicitation).

export function runDslTool(
  deps: ToolDeps,
  input: RunDslInput,
  env?: RuntimeEnv,
): Promise<RuntimeResult> {
  return input.dryRun === true
    ? deps.runtime.check(input.dsl, env)
    : deps.runtime.runDsl(input.dsl, env)
}

export function respondTool(
  deps: ToolDeps,
  input: RespondInput,
  env?: RuntimeEnv,
): Promise<RuntimeResult> {
  return deps.runtime.respond(input.response, env)
}

export function answerSuggestionTool(
  deps: ToolDeps,
  input: AnswerSuggestionInput,
  env?: RuntimeEnv,
): Promise<RuntimeResult> {
  return deps.runtime.answerSuggestion(input.suggestionId, input.answer, env)
}

export function cancelTool(deps: ToolDeps): Promise<ToolResult> {
  return deps.runtime.cancel()
}

/**
 * What the session is waiting for. An approval is only ever reported as
 * `pendingApproval`, never as an interaction the agent could answer.
 */
function withPending(deps: ToolDeps, session: SessionSummary): SessionSummary {
  const approval = deps.runtime.getPendingApproval()
  if (approval !== null) {
    return { ...session, pendingInteraction: null, pendingApproval: approval }
  }
  const pending = deps.client.getPendingInteraction()
  // The session-context reconstruction stays as the fallback when the client
  // has no interaction.
  if (pending === null) return session
  // Prefer the core's verbatim prompt over that lossy reconstruction.
  const prompt = toInteractionPrompt(pending)
  if (prompt !== null) return { ...session, pendingInteraction: prompt }
  // Approval whose ticket expired: the reconstruction would show it as plain.
  return 'approval' in pending && pending.approval !== undefined
    ? { ...session, pendingInteraction: null }
    : session
}

export function getSessionTool(deps: ToolDeps): ToolResult {
  try {
    const session = toSessionSummary(
      deps.client.getSession(),
      deps.client.getSuggestions(),
    )
    return { status: 'completed', session: withPending(deps, session) }
  } catch (error) {
    return coreError(error)
  }
}
