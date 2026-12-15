import { randomBytes } from 'node:crypto'
import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  inputRequired,
  inputResponse,
} from '@modelcontextprotocol/server'
import type {
  ClientCapabilities,
  ElicitRequestFormParams,
  ElicitResult,
  ServerContext,
} from '@modelcontextprotocol/server'
import type { z } from 'zod'
import type { Adjustment } from '@opennest/rules'
import type { Session } from '@opennest/sdk'
import { buildInstructions } from './instructions.js'
import type { ElicitationOutcome } from './approval/elicitation.js'
import type { ToolResult } from './result.js'
import { clampWaitMs, createGuardedRuntime } from './runtime.js'
import type {
  ApprovalOptions,
  GuardedRuntime,
  InteractionClient,
  RuntimeEnv,
  RuntimeResult,
} from './runtime.js'
import {
  answerSuggestionInputSchema,
  emptyInputSchema,
  respondInputSchema,
  respondResponseSchema,
  runDslInputSchema,
} from './schemas.js'
import type { RespondAnswer } from './schemas.js'
import {
  answerSuggestionTool,
  cancelTool,
  getSessionTool,
  respondTool,
  runDslTool,
} from './tools.js'

export interface DeviceResourceEntry {
  id: string
  type: string
  room: string
  name: string
  owners?: string[]
  tags?: string[]
  capabilities?: { properties: string[]; actions: string[] }
}

export interface OpenNestServerOptions {
  client: InteractionClient & { getSession(): Session; buildPrompt(): string }
  devices: DeviceResourceEntry[]
  maxFailedResumes?: number
  /** The channels that can reach a human for actions needing approval. */
  approval?: ApprovalOptions
  /** Drains the rewrites made by operator rules during a program run. */
  takeAdjustments?: (programId: string) => Adjustment[]
}

/** Tells the agent how long a push approval is waited for inline. */
function pushWaitNote(inlineWaitMs: number | undefined): string {
  const seconds = Math.ceil(clampWaitMs(inlineWaitMs) / 1000)
  return seconds === 0
    ? 'A push approval is checked without waiting inline.'
    : `A push approval may wait up to ${seconds} s inline (other tools wait meanwhile).`
}

/** Drop an `undefined` code: optional properties must be absent. */
function toRespondAnswer(
  response: z.infer<typeof respondResponseSchema>,
): RespondAnswer {
  if (response.type !== 'approval') return response
  return {
    type: 'approval',
    ...(response.code !== undefined ? { code: response.code } : {}),
  }
}

// Single-flight queue: OpenNestClient is non-reentrant. A rejected handler
// must not poison the chain, so the next call still runs.
function createQueue() {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = chain.then(fn)
    chain = next.catch(() => {})
    return next
  }
}

function toMcpResult(result: ToolResult) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    structuredContent: result as unknown as Record<string, unknown>,
  }
}

/** The `inputRequests` key of the approval elicitation (2026-07-28). */
export const ELICITATION_INPUT_KEY = 'opennest_approval'
/** How long a 2025-era client may take to answer an elicitation, in ms. */
export const ELICITATION_TIMEOUT_MS = 300_000

const NO_PENDING_APPROVAL_MESSAGE = 'No approval is pending.'
const ELICITATION_LOST_MESSAGE =
  "This action needs the user's approval, and the MCP client can no longer be asked. The program was cancelled."

/** `elicitation: {}` means form mode; a URL-only client cannot show a form. */
function supportsFormElicitation(
  capabilities: ClientCapabilities | undefined,
): boolean {
  const elicitation: unknown = capabilities?.elicitation
  if (typeof elicitation !== 'object' || elicitation === null) return false
  return 'form' in elicitation || !('url' in elicitation)
}

/**
 * The protocol era of the call and what the client declared for it: the
 * per-request envelope on 2026-07-28, the `initialize` capabilities before.
 */
function callEnv(
  server: McpServer,
  ctx: ServerContext,
): { modern: boolean; env: RuntimeEnv } {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined
  if (envelope !== undefined) {
    const capabilities = envelope[CLIENT_CAPABILITIES_META_KEY] as
      ClientCapabilities | undefined
    return {
      modern: true,
      env: { elicitation: supportsFormElicitation(capabilities) },
    }
  }
  // 2025-era connection: the deprecated accessor is the only source there.
  const capabilities = server.server.getClientCapabilities()
  return {
    modern: false,
    env: { elicitation: supportsFormElicitation(capabilities) },
  }
}

/** The client's answer, checked: anything unexpected reads as `cancel`. */
export function toElicitationOutcome(answer: unknown): ElicitationOutcome {
  if (typeof answer !== 'object' || answer === null) return { action: 'cancel' }
  const { action, content } = answer as Partial<ElicitResult>
  if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
    return { action: 'cancel' }
  }
  return typeof content === 'object' &&
    content !== null &&
    !Array.isArray(content)
    ? { action, content: { ...content } }
    : { action }
}

function toFormParams(
  form: Extract<RuntimeResult, { status: 'needs_elicitation' }>['form'],
): ElicitRequestFormParams {
  return {
    mode: 'form',
    message: form.message,
    requestedSchema:
      form.requestedSchema as ElicitRequestFormParams['requestedSchema'],
  }
}

/** The elicitation a 2026-07-28 call is waiting on, bound to that call. */
interface ExpectedRetry {
  tool: string
  state: string
}

/**
 * Wraps a tool so a `needs_elicitation` result is resolved with the client
 * and never reaches the agent.
 */
function createElicitingTool(
  server: McpServer,
  runtime: GuardedRuntime,
  enqueue: <T>(fn: () => T | Promise<T>) => Promise<T>,
) {
  let expected: ExpectedRetry | null = null

  /** Defensive: a request to elicit a client that cannot be asked. */
  const unavailable = async (): Promise<ToolResult> => {
    expected = null
    await runtime.cancel()
    return {
      status: 'failed',
      error: {
        code: 'approval_unavailable',
        message: ELICITATION_LOST_MESSAGE,
      },
    }
  }

  return (
    tool: string,
    ctx: ServerContext,
    run: (env: RuntimeEnv) => Promise<RuntimeResult>,
  ) => {
    const { modern, env } = callEnv(server, ctx)
    if (!modern) {
      return enqueue(async () => {
        let result = await run(env)
        // Each round resumes the program or spends the retry budget.
        while (result.status === 'needs_elicitation') {
          if (env.elicitation !== true) return toMcpResult(await unavailable())
          let outcome: ElicitationOutcome
          try {
            const answer = await ctx.mcpReq.elicitInput(
              toFormParams(result.form),
              { signal: ctx.mcpReq.signal, timeout: ELICITATION_TIMEOUT_MS },
            )
            outcome = toElicitationOutcome(answer)
          } catch {
            outcome = { action: 'cancel' }
          }
          result = await runtime.resolveElicitation(outcome, env)
        }
        return toMcpResult(result)
      })
    }
    const response = inputResponse(
      ctx.mcpReq.inputResponses,
      ELICITATION_INPUT_KEY,
    )
    const state = ctx.mcpReq.requestState()
    return enqueue(async () => {
      let result: RuntimeResult
      const held = expected
      const isRetry =
        response.kind === 'elicit' &&
        held !== null &&
        held.tool === tool &&
        typeof state === 'string' &&
        state === held.state
      if (isRetry && !runtime.hasPendingElicitation()) {
        // The retry of a call whose elicitation is gone (cancelled meanwhile):
        // never re-run the tool with the user's answer attached.
        expected = null
        return toMcpResult({
          status: 'blocked',
          error: {
            code: 'no_pending_approval',
            message: NO_PENDING_APPROVAL_MESSAGE,
          },
        })
      }
      if (isRetry) {
        // The retry of the call that asked: answer it, do not re-run it.
        expected = null
        result = await runtime.resolveElicitation(
          toElicitationOutcome(response),
          env,
        )
      } else {
        result = await run(env)
      }
      if (result.status !== 'needs_elicitation') return toMcpResult(result)
      if (env.elicitation !== true) return toMcpResult(await unavailable())
      const requestState = randomBytes(16).toString('hex')
      expected = { tool, state: requestState }
      return inputRequired({
        inputRequests: {
          [ELICITATION_INPUT_KEY]: inputRequired.elicit(
            toFormParams(result.form),
          ),
        },
        requestState,
      })
    })
  }
}

export function createOpenNestServer(
  options: OpenNestServerOptions,
): McpServer {
  const { client, devices, maxFailedResumes, approval, takeAdjustments } =
    options
  const reference = client.buildPrompt()
  const deps = {
    client,
    runtime: createGuardedRuntime(client, {
      ...(maxFailedResumes !== undefined ? { maxFailedResumes } : {}),
      ...(approval !== undefined ? { approval } : {}),
      ...(takeAdjustments !== undefined ? { takeAdjustments } : {}),
    }),
  }
  const enqueue = createQueue()
  const pushWait = pushWaitNote(approval?.inlineWaitMs)

  const server = new McpServer(
    { name: 'opennest', version: '0.1.0' },
    {
      capabilities: { tools: {}, resources: {} },
      instructions: buildInstructions(reference),
    },
  )
  const eliciting = createElicitingTool(server, deps.runtime, enqueue)

  server.registerTool(
    'run_dsl',
    {
      title: 'Run HomeDSL',
      description: `Parse, validate and execute a HomeDSL program. Set dryRun to only check it. If the result is \`waiting_for_user\`, ask the user and answer with \`respond\`. ${pushWait}`,
      inputSchema: runDslInputSchema,
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    ({ dsl, dryRun }, ctx) =>
      eliciting('run_dsl', ctx, env =>
        runDslTool(
          deps,
          { dsl, ...(dryRun !== undefined ? { dryRun } : {}) },
          env,
        ),
      ),
  )
  server.registerTool(
    'respond',
    {
      title: 'Respond to interaction',
      description: `Answer the pending interaction of a \`waiting_for_user\` result, or pass the user's approval code for a \`waiting_for_approval\` result ({ "type": "approval", "code" }). The \`type\` must match; no id is needed. ${pushWait}`,
      inputSchema: respondInputSchema,
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    ({ response }, ctx) =>
      eliciting('respond', ctx, env =>
        respondTool(deps, { response: toRespondAnswer(response) }, env),
      ),
  )
  server.registerTool(
    'answer_suggestion',
    {
      title: 'Answer a suggestion',
      description: `Answer an optional follow-up \`suggestions[]\` entry of a completed result, with the user's own answer. The \`type\` must match the suggestion. ${pushWait}`,
      inputSchema: answerSuggestionInputSchema,
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    (input, ctx) =>
      eliciting('answer_suggestion', ctx, env =>
        answerSuggestionTool(deps, input, env),
      ),
  )
  server.registerTool(
    'cancel',
    {
      title: 'Cancel execution',
      description:
        'Cancel the pending program and reset the session. Safe to call when nothing is pending.',
      inputSchema: emptyInputSchema,
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    () => enqueue(() => cancelTool(deps)).then(toMcpResult),
  )
  server.registerTool(
    'get_session',
    {
      title: 'Get session',
      description:
        'Read-only summary of the current session: variables, `$it`, pending interaction.',
      inputSchema: emptyInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    () => enqueue(() => getSessionTool(deps)).then(toMcpResult),
  )

  server.registerResource(
    'dsl-reference',
    'opennest://dsl-reference',
    { title: 'HomeDSL reference', mimeType: 'text/markdown' },
    async uri => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: reference }],
    }),
  )
  server.registerResource(
    'devices',
    'opennest://devices',
    { title: 'Device inventory', mimeType: 'application/json' },
    async uri => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(devices),
        },
      ],
    }),
  )

  return server
}
