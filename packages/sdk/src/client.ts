import { parseHomeDSL, ParseError, OpenNestPrompt } from '@opennest/lang-core'
import type {
  Program,
  ParseErrorInfo,
  PromptOptions,
} from '@opennest/lang-core'
import type {
  DeviceRegistry,
  OpenNestPlugin,
  PromptDefinitions,
} from '@opennest/devices'
import {
  executeCommand,
  createSession,
  validateProgram,
  checkInputAnswer,
} from '@opennest/vm'
import type {
  Device,
  Middleware,
  Session,
  VMEventBus,
  VMContext,
  VMResult,
  VMCommand,
  UserInteraction,
  UserResponse,
  VMError,
  SuggestionResponse,
} from '@opennest/vm'
import { toRunResult, summarizeSuggestions } from './result.js'
import type { RunResult, SuggestionSummary } from './result.js'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never

/** A `UserResponse` without its `interactionId` — `resumePending` injects it. */
export type ResumeAnswer = DistributiveOmit<UserResponse, 'interactionId'>

export interface OpenNestClientOptions {
  devices: Device[] | DeviceRegistry
  promptDefinitions?: PromptDefinitions
  middleware?: Middleware[]
  eventBus?: VMEventBus
  onInteraction?: (interaction: UserInteraction) => void | Promise<void>
  onInteractionError?: (error: unknown, interaction: UserInteraction) => void
}

export type OpenNestClientFromYamlOptions = Omit<
  OpenNestClientOptions,
  'devices'
> & {
  /** Passed to `DeviceRegistry.load`. */
  plugins?: readonly OpenNestPlugin[]
}

export interface DSLFeedback {
  program: Program | null
  parseErrors: ParseErrorInfo[]
  validationErrors: VMError[]
  ok: boolean
}

export class OpenNestClient {
  private readonly devices: Device[]
  private readonly registry: DeviceRegistry | undefined
  private readonly promptDefinitions: PromptDefinitions | undefined
  private readonly middleware: Middleware[]
  private readonly eventBus: VMEventBus | undefined
  private readonly onInteraction:
    ((interaction: UserInteraction) => void | Promise<void>) | undefined
  private readonly onInteractionError:
    ((error: unknown, interaction: UserInteraction) => void) | undefined
  private session: Session
  private lastInteraction: UserInteraction | null = null

  constructor(options: OpenNestClientOptions) {
    if (Array.isArray(options.devices)) {
      this.devices = options.devices
      this.registry = undefined
    } else {
      this.registry = options.devices
      this.devices = options.devices.getDevices()
    }
    this.promptDefinitions = options.promptDefinitions
    this.middleware = options.middleware ?? []
    this.eventBus = options.eventBus
    this.onInteraction = options.onInteraction
    this.onInteractionError = options.onInteractionError
    this.session = createSession()
  }

  static async fromYaml(
    path: string,
    options: OpenNestClientFromYamlOptions = {},
  ): Promise<OpenNestClient> {
    const { DeviceRegistry } = await import(
      /* webpackIgnore: true */ '@opennest/devices'
    )
    const { plugins, ...clientOptions } = options
    const registry = await DeviceRegistry.load(
      path,
      plugins !== undefined ? { plugins } : {},
    )
    return new OpenNestClient({ devices: registry, ...clientOptions })
  }

  parse(dsl: string): Program {
    const { program, errors } = parseHomeDSL(dsl)
    if (errors.length > 0) {
      const first = errors[0]!
      throw new ParseError(first.message, first.line, first.column)
    }
    return program
  }

  buildPrompt(promptOptions?: PromptOptions): string {
    const defs = this.promptDefinitions ?? this.registry?.getPromptDefinitions()
    if (!defs) {
      throw new Error(
        'buildPrompt needs prompt definitions: construct OpenNestClient with a DeviceRegistry or pass promptDefinitions in options.',
      )
    }
    return new OpenNestPrompt(
      defs.devices,
      defs.rooms,
      defs.owners,
      defs.tags,
    ).prompt(promptOptions)
  }

  analyze(dsl: string): DSLFeedback {
    const { program, errors: parseErrors } = parseHomeDSL(dsl)
    if (parseErrors.length > 0) {
      return { program: null, parseErrors, validationErrors: [], ok: false }
    }
    const validationErrors = validateProgram(
      program,
      this.devices,
      this.session,
    )
    return {
      program,
      parseErrors,
      validationErrors,
      ok: validationErrors.length === 0,
    }
  }

  async execute(program: Program): Promise<RunResult> {
    return this.toResult(await this.run({ kind: 'run_program', program }))
  }

  async runDsl(dsl: string): Promise<RunResult> {
    return this.execute(this.parse(dsl))
  }

  async resume(response: UserResponse): Promise<RunResult> {
    return this.toResult(
      await this.run({ kind: 'resume_interaction', response }),
    )
  }

  async resumePending(response: ResumeAnswer): Promise<RunResult> {
    const pending = this.lastInteraction
    if (pending === null) {
      return failedRunResult(
        'no_pending_interaction',
        'No interaction is pending. Execute a program first.',
      )
    }
    if (response.type !== pending.type) {
      return failedRunResult(
        'interaction_type_mismatch',
        `Pending interaction is ${pending.type}, got ${response.type}.`,
      )
    }
    if (
      pending.type === 'device_selection' &&
      response.type === 'device_selection'
    ) {
      const valid = pending.devices.map(d => d.id)
      if (!valid.includes(response.deviceId)) {
        return failedRunResult(
          'unknown_device_id',
          `Unknown device "${response.deviceId}". Valid choices: ${valid.join(', ')}.`,
        )
      }
    }
    if (
      (pending.type === 'text_input' ||
        pending.type === 'number_input' ||
        pending.type === 'choice') &&
      (response.type === 'text_input' ||
        response.type === 'number_input' ||
        response.type === 'choice')
    ) {
      const check = checkInputAnswer(pending, {
        ...response,
        interactionId: pending.id,
      })
      if (!check.ok) {
        return failedRunResult('invalid_response', check.message)
      }
    }
    return this.resume({ ...response, interactionId: pending.id })
  }

  async cancel(): Promise<RunResult> {
    return this.toResult(await this.run({ kind: 'cancel_execution' }))
  }

  async answerSuggestion(
    id: string,
    answer: SuggestionResponse,
  ): Promise<RunResult> {
    // A pending interaction is rejected by the VM (`interaction_pending`).
    if (this.lastInteraction === null) {
      const suggestion = this.session.suggestions?.find(s => s.id === id)
      if (suggestion === undefined) {
        return failedRunResult(
          'suggestion_not_found',
          `No open suggestion ${id}: it was answered, or dropped by a newer command.`,
        )
      }
      const { question } = suggestion
      if (answer.type !== question.type) {
        return failedRunResult(
          'interaction_type_mismatch',
          `Suggestion expects ${question.type}, got ${answer.type}.`,
        )
      }
      const check = checkInputAnswer(question, {
        ...answer,
        interactionId: suggestion.id,
      })
      if (!check.ok) {
        return failedRunResult('invalid_response', check.message)
      }
    }
    return this.toResult(
      await this.run({
        kind: 'answer_suggestion',
        suggestionId: id,
        response: answer,
      }),
    )
  }

  getSuggestions(): SuggestionSummary[] {
    return summarizeSuggestions(this.session.suggestions ?? [], this.devices)
  }

  /** Drops one open suggestion; returns whether it existed. */
  dismissSuggestion(id: string): boolean {
    const open = this.session.suggestions
    if (open === undefined || !open.some(s => s.id === id)) return false
    const rest = open.filter(s => s.id !== id)
    if (rest.length > 0) this.session.suggestions = rest
    else delete this.session.suggestions
    return true
  }

  getSession(): Session {
    return this.session
  }

  getPendingInteraction(): UserInteraction | null {
    return this.lastInteraction
  }

  async whenReady(): Promise<void> {
    await this.registry?.whenReady()
  }

  async close(): Promise<void> {
    await this.registry?.close()
  }

  private toResult(result: VMResult): RunResult {
    return toRunResult(result, this.devices)
  }

  private async run(command: VMCommand): Promise<VMResult> {
    let result: VMResult
    try {
      result = await executeCommand(command, this.buildContext())
    } catch (error) {
      // The VM mutates the session in place: a throw mid-resume-continuation
      // can leave lastInteraction stale (resume already cleared
      // session.pendingInteraction). Re-sync the cache before rethrowing.
      if (!this.session.pendingInteraction) {
        this.lastInteraction = null
      }
      throw error
    }
    this.session = result.session
    if (
      result.status === 'awaiting_interaction' &&
      result.interaction !== null
    ) {
      this.lastInteraction = result.interaction
      this.notifyInteraction(result.interaction)
    } else if (!result.session.pendingInteraction) {
      // Truly resolved (success/terminal error) or reset (cancel): clear.
      this.lastInteraction = null
    }
    // else the VM session still holds the interaction (blocked run, failed
    // resume) — retain it so getPendingInteraction/resumePending stay usable.
    return result
  }

  private notifyInteraction(interaction: UserInteraction): void {
    const onInteraction = this.onInteraction
    if (onInteraction === undefined) return
    try {
      Promise.resolve(onInteraction(interaction)).catch(error => {
        try {
          this.routeInteractionError(error, interaction)
        } catch {
          // swallow onInteractionError failures
        }
      })
    } catch (error) {
      try {
        this.routeInteractionError(error, interaction)
      } catch {
        // swallow onInteractionError failures
      }
    }
  }

  private routeInteractionError(
    error: unknown,
    interaction: UserInteraction,
  ): void {
    if (this.onInteractionError !== undefined) {
      this.onInteractionError(error, interaction)
    }
  }

  private buildContext(): VMContext {
    const context: VMContext = {
      devices: this.devices,
      session: this.session,
    }
    if (this.middleware.length > 0) {
      context.middleware = this.middleware
    }
    if (this.eventBus !== undefined) {
      context.eventBus = this.eventBus
    }
    return context
  }
}

function failedRunResult(code: string, message: string): RunResult {
  return {
    status: 'error',
    executed: [],
    interaction: null,
    errors: [{ code, message }],
  }
}
