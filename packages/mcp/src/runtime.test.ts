import { afterAll, describe, it, expect, vi } from 'vitest'
import type { Adjustment } from '@opennest/rules'
import type {
  DSLFeedback,
  ExecutedStatementSummary,
  ResumeAnswer,
  RunResult,
  Session,
  SuggestionResponse,
  SuggestionSummary,
  UserInteraction,
} from '@opennest/sdk'
import {
  APPROVAL_REQUEST_WINDOW_MS,
  createGuardedRuntime,
  DEFAULT_MAX_FAILED_RESUMES,
  MAX_APPROVAL_REQUESTS,
} from './runtime.js'
import type { InteractionClient } from './runtime.js'
import type {
  ApprovalRequirement,
  ApprovalSubjectAction,
  AssuranceLevel,
} from '@opennest/vm'
import type {
  ApprovalCheck,
  ApprovalMethod,
  ApprovalRequest,
  ApprovalTicket,
  HumanApprovalChannel,
} from './approval/channel.js'
import { renderSubject } from './approval/render.js'

type Statement = ExecutedStatementSummary['statement']

const RUN_DSL_BLOCKED_MESSAGE =
  'Resolve the pending interaction with `respond`, or call `cancel`. `run_dsl` is disabled until then.'
const CHECK_BLOCKED_MESSAGE =
  'Resolve the pending interaction with `respond`, or call `cancel`. `run_dsl` (including `dryRun`) is disabled until then.'
const NO_PENDING_MESSAGE = 'No interaction is pending. Execute a program first.'
const ABORT_MESSAGE =
  'Too many invalid answers; the pending interaction was cancelled. Ask the user again from the start.'
const FIX_PROGRAM_HINT = 'Fix the HomeDSL program and call `run_dsl` again.'

function runResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    status: 'success',
    executed: [],
    interaction: null,
    errors: [],
    ...overrides,
  }
}

function errorResult(code: string, message: string): RunResult {
  return runResult({ status: 'error', errors: [{ code, message }] })
}

function failed(code: string, message: string, hint?: string) {
  return {
    status: 'failed',
    error: { code, message, ...(hint !== undefined ? { hint } : {}) },
  }
}

function okFeedback(): DSLFeedback {
  return { program: null, parseErrors: [], validationErrors: [], ok: true }
}

function parseErrorFeedback(message: string): DSLFeedback {
  return {
    program: null,
    parseErrors: [{ message, line: 2, column: 7 }],
    validationErrors: [],
    ok: false,
  }
}

function validationErrorFeedback(message: string): DSLFeedback {
  return {
    program: null,
    parseErrors: [],
    validationErrors: [{ message }],
    ok: false,
  }
}

const statement: Statement = {
  kind: 'query',
  path: [{ identifier: 'tv', selectors: [] }],
}

const executed: ExecutedStatementSummary[] = [
  {
    statement,
    resolvedDevices: [
      {
        id: 'tv_living_room',
        type: 'tv',
        room: 'living_room',
        name: 'Living Room TV',
      },
    ],
    changes: [
      {
        deviceId: 'tv_living_room',
        property: 'power',
        oldValue: false,
        newValue: true,
      },
    ],
  },
]

const deviceSelection: UserInteraction = {
  id: 'interaction_1_mufku5cp',
  type: 'device_selection',
  message: 'Multiple "tv" devices found. Please select one:',
  devices: [
    {
      id: 'tv_living_room',
      name: 'Living Room TV',
      type: 'tv',
      room: 'living_room',
    },
    { id: 'tv_kitchen', name: 'Kitchen TV', type: 'tv', room: 'kitchen' },
  ],
}

const secondDeviceSelection: UserInteraction = {
  id: 'interaction_2_k3p9tq7x',
  type: 'device_selection',
  message: 'Multiple "light" devices found. Please select one:',
  devices: [
    {
      id: 'lamp_living_room',
      name: 'Living Room Lamp',
      type: 'light',
      room: 'living_room',
    },
    {
      id: 'lamp_kitchen',
      name: 'Kitchen Lamp',
      type: 'light',
      room: 'kitchen',
    },
  ],
}

const confirmationInteraction: UserInteraction = {
  id: 'confirm_1',
  type: 'confirmation',
  message: 'Set power on Living Room TV (tv in living_room) to on?',
}

const answer: ResumeAnswer = {
  type: 'device_selection',
  deviceId: 'tv_living_room',
}

const wrongTypeAnswer: ResumeAnswer = {
  type: 'text_input',
  text: 'the living room one',
}

function fakeClient(pending: UserInteraction | null) {
  const runDsl = vi.fn<(dsl: string) => Promise<RunResult>>()
  const analyze = vi
    .fn<(dsl: string) => DSLFeedback>()
    .mockReturnValue(okFeedback())
  const resumePending = vi.fn<(answer: ResumeAnswer) => Promise<RunResult>>()
  const getPendingInteraction = vi.fn((): UserInteraction | null => pending)
  const cancel = vi.fn<() => Promise<RunResult>>()
  const getSuggestions = vi.fn((): SuggestionSummary[] => [])
  const answerSuggestion =
    vi.fn<(id: string, answer: SuggestionResponse) => Promise<RunResult>>()
  const dismissSuggestion = vi.fn<(id: string) => boolean>(() => true)
  const session = { history: [] as unknown[], programId: 'prog_1' }
  const getSession = vi.fn(() => session as unknown as Session)
  const client: InteractionClient = {
    getSession,
    runDsl,
    analyze,
    resumePending,
    getPendingInteraction,
    cancel,
    getSuggestions,
    answerSuggestion,
    dismissSuggestion,
  }
  return {
    client,
    runDsl,
    analyze,
    resumePending,
    getPendingInteraction,
    cancel,
    answerSuggestion,
    dismissSuggestion,
    setPending(next: UserInteraction | null) {
      pending = next
    },
    session,
  }
}

describe('createGuardedRuntime', () => {
  describe('adjustments', () => {
    const clamp = {
      deviceId: 'tv_living_room',
      property: 'volume',
      requested: 90,
      applied: 40,
      rule: 'rule:volume-cap',
    }
    const volumeExecuted: ExecutedStatementSummary[] = [
      {
        statement,
        resolvedDevices: [
          {
            id: 'tv_living_room',
            type: 'tv',
            room: 'living_room',
            name: 'Living Room TV',
          },
        ],
        changes: [
          {
            deviceId: 'tv_living_room',
            property: 'volume',
            oldValue: 10,
            newValue: 40,
          },
        ],
      },
    ]

    it('adds adjustments to a completed result when the change was written', async () => {
      const { client, runDsl } = fakeClient(null)
      const takeAdjustments = vi
        .fn<(programId: string) => Adjustment[]>()
        .mockReturnValue([clamp])
      const runtime = createGuardedRuntime(client, { takeAdjustments })
      runDsl.mockResolvedValue(runResult({ executed: volumeExecuted }))

      const result = await runtime.runDsl('tv.volume = 90')

      expect(takeAdjustments).toHaveBeenCalledWith('prog_1')
      expect(result).toMatchObject({
        status: 'completed',
        adjustments: [clamp],
      })
    })

    it('drops adjustments whose value was not written', async () => {
      const { client, runDsl } = fakeClient(null)
      const takeAdjustments = vi
        .fn<(programId: string) => Adjustment[]>()
        .mockReturnValue([
          clamp,
          { ...clamp, applied: 55 },
          { ...clamp, property: 'brightness' },
        ])
      const runtime = createGuardedRuntime(client, { takeAdjustments })
      runDsl.mockResolvedValue(runResult({ executed: volumeExecuted }))

      const result = await runtime.runDsl('tv.volume = 90')

      expect(result).toMatchObject({ adjustments: [clamp] })

      takeAdjustments.mockReturnValue([{ ...clamp, applied: 55 }])
      const none = await runtime.runDsl('tv.volume = 90')
      expect(none.status).toBe('completed')
      expect(none).not.toHaveProperty('adjustments')
    })

    it('keeps adjustments logged before a pause for the completed result', async () => {
      const { client, runDsl, resumePending, setPending } = fakeClient(null)
      const takeAdjustments = vi
        .fn<(programId: string) => Adjustment[]>()
        .mockReturnValue([clamp])
      const runtime = createGuardedRuntime(client, { takeAdjustments })
      runDsl.mockResolvedValue(
        runResult({
          status: 'awaiting_interaction',
          interaction: deviceSelection,
        }),
      )

      const waiting = await runtime.runDsl('tv.volume = 90')
      expect(waiting.status).toBe('waiting_for_user')
      expect(waiting).not.toHaveProperty('adjustments')
      expect(takeAdjustments).not.toHaveBeenCalled()

      setPending(deviceSelection)
      resumePending.mockResolvedValue(runResult({ executed: volumeExecuted }))
      const done = await runtime.respond({
        type: 'device_selection',
        deviceId: 'tv_living_room',
      })
      expect(takeAdjustments).toHaveBeenCalledTimes(1)
      expect(done).toMatchObject({ status: 'completed', adjustments: [clamp] })
    })

    it('does not take adjustments while a retryable answer error keeps the program waiting', async () => {
      const { client, resumePending, setPending } = fakeClient(null)
      const takeAdjustments = vi
        .fn<(programId: string) => Adjustment[]>()
        .mockReturnValue([clamp])
      const runtime = createGuardedRuntime(client, { takeAdjustments })
      setPending(deviceSelection)
      resumePending.mockResolvedValue(errorResult('invalid_response', 'bad'))

      const result = await runtime.respond({
        type: 'device_selection',
        deviceId: 'nope',
      })

      expect(result.status).toBe('failed')
      expect(takeAdjustments).not.toHaveBeenCalled()
    })
  })

  describe('answerSuggestion budget', () => {
    const suggestionAnswer: SuggestionResponse = {
      type: 'number_input',
      value: 500,
    }

    it('still aborts when invalid answers alternate with a wrong type', async () => {
      const { client, answerSuggestion, dismissSuggestion } = fakeClient(null)
      const runtime = createGuardedRuntime(client)
      const invalid = errorResult('invalid_response', 'out of range')
      const mismatch = errorResult('interaction_type_mismatch', 'wrong type')
      answerSuggestion
        .mockResolvedValueOnce(invalid)
        .mockResolvedValueOnce(mismatch)
        .mockResolvedValueOnce(invalid)
        .mockResolvedValueOnce(mismatch)
        .mockResolvedValueOnce(invalid)

      const codes: string[] = []
      for (let i = 0; i < 5; i++) {
        const r = await runtime.answerSuggestion('s1', suggestionAnswer)
        codes.push((r as { error: { code: string } }).error.code)
      }

      expect(codes).toEqual([
        'invalid_response',
        'interaction_type_mismatch',
        'invalid_response',
        'interaction_type_mismatch',
        'suggestion_aborted',
      ])
      expect(dismissSuggestion).toHaveBeenCalledWith('s1')
    })

    it('keeps the suggestion counter separate from respond failures', async () => {
      const fake = fakeClient(deviceSelection)
      const runtime = createGuardedRuntime(fake.client)
      const invalid = errorResult('invalid_response', 'bad')
      fake.resumePending.mockResolvedValue(invalid)
      fake.answerSuggestion.mockResolvedValue(invalid)

      fake.setPending(null)
      for (let i = 0; i < 2; i++) {
        expect(
          await runtime.answerSuggestion('s1', suggestionAnswer),
        ).toMatchObject({ error: { code: 'invalid_response' } })
      }
      // respond's own budget was not spent by the suggestion failures.
      fake.setPending(deviceSelection)
      for (let i = 0; i < 2; i++) {
        expect(await runtime.respond(answer)).toMatchObject({
          error: { code: 'invalid_response' },
        })
      }
      // ...and neither did respond's failures spend the suggestion's.
      fake.setPending(null)
      expect(
        await runtime.answerSuggestion('s1', suggestionAnswer),
      ).toMatchObject({ error: { code: 'suggestion_aborted' } })
    })
  })

  describe('runDsl guard', () => {
    it('blocks run_dsl while an interaction is pending without calling the core', async () => {
      const { client, runDsl, analyze } = fakeClient(deviceSelection)
      const runtime = createGuardedRuntime(client)

      const result = await runtime.runDsl('tv.power=on')

      expect(result).toStrictEqual({
        status: 'blocked',
        error: {
          code: 'interaction_pending',
          message: RUN_DSL_BLOCKED_MESSAGE,
          interactionType: 'device_selection',
        },
      })
      expect(result).not.toHaveProperty('error.interactionId')
      expect(runDsl).not.toHaveBeenCalled()
      expect(analyze).not.toHaveBeenCalled()
    })

    it('fires the pending guard before pre-classification', async () => {
      const { client, analyze, runDsl } = fakeClient(deviceSelection)
      analyze.mockReturnValue(parseErrorFeedback('Expected end of input'))
      const runtime = createGuardedRuntime(client)

      const result = await runtime.runDsl('tv.power=')

      expect(result.status).toBe('blocked')
      expect(analyze).not.toHaveBeenCalled()
      expect(runDsl).not.toHaveBeenCalled()
    })
  })

  describe('runDsl pre-classification', () => {
    it('classifies parse errors as parse_error without executing', async () => {
      const { client, analyze, runDsl } = fakeClient(null)
      analyze.mockReturnValue(parseErrorFeedback('Expected end of input'))
      const runtime = createGuardedRuntime(client)

      const result = await runtime.runDsl('tv.power=')

      expect(result).toStrictEqual(
        failed('parse_error', 'Expected end of input', FIX_PROGRAM_HINT),
      )
      expect(analyze).toHaveBeenCalledWith('tv.power=')
      expect(runDsl).not.toHaveBeenCalled()
    })

    it('classifies validation errors as validation_error without executing', async () => {
      const { client, analyze, runDsl } = fakeClient(null)
      analyze.mockReturnValue(
        validationErrorFeedback("Unknown device type 'camera'"),
      )
      const runtime = createGuardedRuntime(client)

      const result = await runtime.runDsl('camera[living_room].power = on')

      expect(result).toStrictEqual(
        failed(
          'validation_error',
          "Unknown device type 'camera'",
          FIX_PROGRAM_HINT,
        ),
      )
      expect(analyze).toHaveBeenCalledWith('camera[living_room].power = on')
      expect(runDsl).not.toHaveBeenCalled()
    })

    it('executes the program when analyze is clean', async () => {
      const { client, runDsl, analyze } = fakeClient(null)
      runDsl.mockResolvedValue(runResult({ executed }))
      const runtime = createGuardedRuntime(client)

      const result = await runtime.runDsl('tv[living_room].power = on')

      expect(analyze).toHaveBeenCalledWith('tv[living_room].power = on')
      expect(runDsl).toHaveBeenCalledWith('tv[living_room].power = on')
      expect(result).toStrictEqual({
        status: 'completed',
        result: { status: 'success', executed, errors: [] },
      })
    })
  })

  describe('check', () => {
    it('returns a bare completed envelope for a valid program', async () => {
      const { client, analyze, runDsl, resumePending, cancel } =
        fakeClient(null)
      const runtime = createGuardedRuntime(client)

      const result = await runtime.check('tv[living_room].power = on')

      expect(result).toStrictEqual({ status: 'completed' })
      expect(analyze).toHaveBeenCalledWith('tv[living_room].power = on')
      expect(runDsl).not.toHaveBeenCalled()
      expect(resumePending).not.toHaveBeenCalled()
      expect(cancel).not.toHaveBeenCalled()
    })

    it('classifies parse errors as parse_error', async () => {
      const { client, analyze } = fakeClient(null)
      analyze.mockReturnValue(parseErrorFeedback('Expected end of input'))
      const runtime = createGuardedRuntime(client)

      const result = await runtime.check('tv.power=')

      expect(result).toStrictEqual(
        failed('parse_error', 'Expected end of input', FIX_PROGRAM_HINT),
      )
    })

    it('classifies validation errors as validation_error', async () => {
      const { client, analyze } = fakeClient(null)
      analyze.mockReturnValue(
        validationErrorFeedback("Unknown device type 'camera'"),
      )
      const runtime = createGuardedRuntime(client)

      const result = await runtime.check('camera[living_room].power = on')

      expect(result).toStrictEqual(
        failed(
          'validation_error',
          "Unknown device type 'camera'",
          FIX_PROGRAM_HINT,
        ),
      )
    })

    it('is blocked while an interaction is pending, without calling analyze', async () => {
      const { client, analyze, runDsl } = fakeClient(deviceSelection)
      const runtime = createGuardedRuntime(client)

      const result = await runtime.check('tv[living_room].power = on')

      expect(result).toStrictEqual({
        status: 'blocked',
        error: {
          code: 'interaction_pending',
          message: CHECK_BLOCKED_MESSAGE,
          interactionType: 'device_selection',
        },
      })
      expect(analyze).not.toHaveBeenCalled()
      expect(runDsl).not.toHaveBeenCalled()
    })

    it('returns core_error when analyze throws', async () => {
      const { client, analyze } = fakeClient(null)
      analyze.mockImplementation(() => {
        throw new Error('analyze boom')
      })
      const runtime = createGuardedRuntime(client)

      const result = await runtime.check('tv.power=on')

      expect(result).toStrictEqual(failed('core_error', 'analyze boom'))
    })
  })

  describe('respond guard', () => {
    it('is blocked with no_pending_interaction when nothing is pending', async () => {
      const { client, resumePending } = fakeClient(null)
      const runtime = createGuardedRuntime(client)

      const result = await runtime.respond(answer)

      expect(result).toStrictEqual({
        status: 'blocked',
        error: {
          code: 'no_pending_interaction',
          message: NO_PENDING_MESSAGE,
        },
      })
      expect(resumePending).not.toHaveBeenCalled()
    })

    it('maps a successful resume to completed', async () => {
      const { client, resumePending } = fakeClient(deviceSelection)
      resumePending.mockResolvedValue(runResult({ executed }))
      const runtime = createGuardedRuntime(client)

      const result = await runtime.respond(answer)

      expect(resumePending).toHaveBeenCalledWith(answer)
      expect(result).toStrictEqual({
        status: 'completed',
        result: { status: 'success', executed, errors: [] },
      })
    })
  })

  describe('retry budget', () => {
    it('aborts after maxFailedResumes wrong-type answers and cancels the interaction', async () => {
      const { client, resumePending, cancel } = fakeClient(
        confirmationInteraction,
      )
      resumePending.mockResolvedValue(
        errorResult(
          'interaction_type_mismatch',
          'Pending interaction is confirmation, got text_input.',
        ),
      )
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      const first = await runtime.respond(wrongTypeAnswer)
      expect(first).toStrictEqual(
        failed(
          'interaction_type_mismatch',
          'Pending interaction is confirmation, got text_input.',
        ),
      )

      const second = await runtime.respond(wrongTypeAnswer)
      expect(second).toStrictEqual(
        failed(
          'interaction_type_mismatch',
          'Pending interaction is confirmation, got text_input.',
        ),
      )

      const third = await runtime.respond(wrongTypeAnswer)
      expect(third).toStrictEqual(failed('interaction_aborted', ABORT_MESSAGE))
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('defaults the budget to DEFAULT_MAX_FAILED_RESUMES', async () => {
      expect(DEFAULT_MAX_FAILED_RESUMES).toBe(2)

      const { client, resumePending, cancel } = fakeClient(deviceSelection)
      resumePending.mockResolvedValue(
        errorResult('unknown_device_id', 'Unknown device id: tv_unknown'),
      )
      const runtime = createGuardedRuntime(client)

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: tv_unknown'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: tv_unknown'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('interaction_aborted', ABORT_MESSAGE),
      )
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('resets the budget when a resume suspends again on a new interaction', async () => {
      const { client, resumePending, cancel } = fakeClient(deviceSelection)
      resumePending
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: a'),
        )
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: b'),
        )
        .mockResolvedValueOnce(
          runResult({
            status: 'awaiting_interaction',
            interaction: secondDeviceSelection,
          }),
        )
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: c'),
        )
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: d'),
        )
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: a'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: b'),
      )

      const suspended = await runtime.respond(answer)
      if (suspended.status !== 'waiting_for_user') {
        throw new Error('expected waiting_for_user')
      }
      expect(suspended.interaction).toStrictEqual({
        type: 'device_selection',
        prompt: 'Multiple "light" devices found. Please select one:',
        choices: [
          { id: 'lamp_living_room', label: 'Living Room Lamp' },
          { id: 'lamp_kitchen', label: 'Kitchen Lamp' },
        ],
      })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: c'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: d'),
      )
      expect(cancel).not.toHaveBeenCalled()
    })

    it('resets the budget on a non-retryable error result', async () => {
      const { client, resumePending, cancel } = fakeClient(deviceSelection)
      resumePending
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: a'),
        )
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: b'),
        )
        .mockResolvedValueOnce(
          runResult({ status: 'error', errors: [{ message: 'boom' }] }),
        )
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: c'),
        )
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: d'),
        )
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: a'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: b'),
      )

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('execution_failed', 'boom'),
      )

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: c'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: d'),
      )
      expect(cancel).not.toHaveBeenCalled()
    })

    it('resets the budget when runDsl succeeds', async () => {
      const { client, runDsl, resumePending, getPendingInteraction, cancel } =
        fakeClient(deviceSelection)
      resumePending.mockResolvedValue(
        errorResult('unknown_device_id', 'Unknown device id: x'),
      )
      runDsl.mockResolvedValue(runResult({ executed }))
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )

      getPendingInteraction.mockReturnValue(null)
      const run = await runtime.runDsl('tv[living_room].power = on')
      expect(run).toStrictEqual({
        status: 'completed',
        result: { status: 'success', executed, errors: [] },
      })

      getPendingInteraction.mockReturnValue(deviceSelection)
      const third = await runtime.respond(answer)
      expect(third).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )
      expect(cancel).not.toHaveBeenCalled()
    })

    it('leaves the budget unchanged when a check fails', async () => {
      const { client, analyze, resumePending, getPendingInteraction, cancel } =
        fakeClient(deviceSelection)
      resumePending.mockResolvedValue(
        errorResult('unknown_device_id', 'Unknown device id: x'),
      )
      analyze.mockReturnValue(
        validationErrorFeedback("Unknown device type 'camera'"),
      )
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )

      getPendingInteraction.mockReturnValue(null)
      const check = await runtime.check('camera[living_room].power = on')
      expect(check).toStrictEqual(
        failed(
          'validation_error',
          "Unknown device type 'camera'",
          FIX_PROGRAM_HINT,
        ),
      )

      getPendingInteraction.mockReturnValue(deviceSelection)
      const third = await runtime.respond(answer)
      expect(third).toStrictEqual(failed('interaction_aborted', ABORT_MESSAGE))
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('resets the budget when a check succeeds', async () => {
      const { client, resumePending, getPendingInteraction, cancel } =
        fakeClient(deviceSelection)
      resumePending.mockResolvedValue(
        errorResult('unknown_device_id', 'Unknown device id: x'),
      )
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )

      getPendingInteraction.mockReturnValue(null)
      const check = await runtime.check('tv[living_room].power = on')
      expect(check).toStrictEqual({ status: 'completed' })

      getPendingInteraction.mockReturnValue(deviceSelection)
      const third = await runtime.respond(answer)
      expect(third).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )
      expect(cancel).not.toHaveBeenCalled()
    })

    it('leaves the budget unchanged on core_error', async () => {
      const { client, resumePending, cancel } = fakeClient(deviceSelection)
      resumePending
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: a'),
        )
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: b'),
        )
        .mockResolvedValueOnce(
          errorResult('unknown_device_id', 'Unknown device id: c'),
        )
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: a'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('core_error', 'boom'),
      )

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: b'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('interaction_aborted', ABORT_MESSAGE),
      )
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('leaves the budget unchanged when runDsl is blocked by a pending interaction', async () => {
      const { client, resumePending, cancel } = fakeClient(deviceSelection)
      resumePending.mockResolvedValue(
        errorResult('unknown_device_id', 'Unknown device id: x'),
      )
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )
      expect((await runtime.runDsl('tv.power=on')).status).toBe('blocked')
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('interaction_aborted', ABORT_MESSAGE),
      )
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('leaves the budget unchanged when respond is blocked with no pending interaction', async () => {
      const { client, getPendingInteraction, resumePending, cancel } =
        fakeClient(deviceSelection)
      resumePending.mockResolvedValue(
        errorResult('unknown_device_id', 'Unknown device id: x'),
      )
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )

      getPendingInteraction.mockReturnValue(null)
      expect((await runtime.respond(answer)).status).toBe('blocked')
      getPendingInteraction.mockReturnValue(deviceSelection)

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('unknown_device_id', 'Unknown device id: x'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('interaction_aborted', ABORT_MESSAGE),
      )
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('swallows a cancel failure when aborting', async () => {
      const { client, resumePending, cancel } = fakeClient(deviceSelection)
      resumePending.mockResolvedValue(
        errorResult('unknown_device_id', 'Unknown device id: x'),
      )
      cancel.mockRejectedValue(new Error('cancel boom'))
      const runtime = createGuardedRuntime(client, { maxFailedResumes: 2 })

      await runtime.respond(answer)
      await runtime.respond(answer)

      const third = await runtime.respond(answer)
      expect(third).toStrictEqual(failed('interaction_aborted', ABORT_MESSAGE))
    })
  })

  describe('cancel', () => {
    it('resets the invalid-answer counters of suggestions', async () => {
      const fake = fakeClient(null)
      fake.answerSuggestion.mockResolvedValue(
        errorResult('invalid_response', 'out of range'),
      )
      fake.cancel.mockResolvedValue(runResult())
      const runtime = createGuardedRuntime(fake.client, {
        maxFailedResumes: 1,
      })
      const bad = { type: 'number_input' as const, value: 500 }
      await runtime.answerSuggestion('s1', bad)

      await runtime.cancel()

      expect(await runtime.answerSuggestion('s1', bad)).toStrictEqual(
        failed('invalid_response', 'out of range'),
      )
      expect(fake.dismissSuggestion).not.toHaveBeenCalled()
    })
  })

  describe('core_error', () => {
    it('returns core_error when resumePending throws', async () => {
      const { client, resumePending } = fakeClient(deviceSelection)
      resumePending.mockRejectedValue(new Error('boom'))
      const runtime = createGuardedRuntime(client)

      expect(await runtime.respond(answer)).toStrictEqual(
        failed('core_error', 'boom'),
      )
    })

    it('returns core_error when the client runDsl throws', async () => {
      const { client, runDsl } = fakeClient(null)
      runDsl.mockRejectedValue(new Error('boom'))
      const runtime = createGuardedRuntime(client)

      expect(await runtime.runDsl('tv.power=on')).toStrictEqual(
        failed('core_error', 'boom'),
      )
    })

    it('returns core_error when analyze throws during runDsl, without executing', async () => {
      const { client, analyze, runDsl } = fakeClient(null)
      analyze.mockImplementation(() => {
        throw new Error('analyze boom')
      })
      const runtime = createGuardedRuntime(client)

      const result = await runtime.runDsl('tv.power=on')

      expect(result).toStrictEqual(failed('core_error', 'analyze boom'))
      expect(runDsl).not.toHaveBeenCalled()
    })

    it('returns core_error when getPendingInteraction throws, on every entry point', async () => {
      const { client, getPendingInteraction, runDsl, analyze, resumePending } =
        fakeClient(null)
      getPendingInteraction.mockImplementation(() => {
        throw new Error('pending boom')
      })
      const runtime = createGuardedRuntime(client)

      expect(await runtime.runDsl('tv.power=on')).toStrictEqual(
        failed('core_error', 'pending boom'),
      )
      expect(await runtime.check('tv.power=on')).toStrictEqual(
        failed('core_error', 'pending boom'),
      )
      expect(await runtime.respond(answer)).toStrictEqual(
        failed('core_error', 'pending boom'),
      )
      expect(runDsl).not.toHaveBeenCalled()
      expect(analyze).not.toHaveBeenCalled()
      expect(resumePending).not.toHaveBeenCalled()
    })

    it('normalizes a nullish throw to core_error instead of crashing', async () => {
      const nullThrowing = fakeClient(deviceSelection)
      nullThrowing.resumePending.mockRejectedValue(null)
      const nullRuntime = createGuardedRuntime(nullThrowing.client)

      expect(await nullRuntime.respond(answer)).toStrictEqual(
        failed('core_error', 'null'),
      )

      const undefinedThrowing = fakeClient(deviceSelection)
      undefinedThrowing.resumePending.mockRejectedValue(undefined)
      const undefinedRuntime = createGuardedRuntime(undefinedThrowing.client)

      expect(await undefinedRuntime.respond(answer)).toStrictEqual(
        failed('core_error', 'undefined'),
      )
    })
  })
})

describe('approval', () => {
  const ISSUED_CODE = '424242'
  // Codes the agent relays in this block; results must not echo them either.
  const SUBMITTED_CODES = ['123456', '000000']
  const NOW = Date.parse('2026-11-29T10:00:00.000Z')
  const EXPIRES_AT = NOW + 300_000

  const approvalRequirement: ApprovalRequirement = {
    level: 'out_of_band_code',
    subject: {
      kind: 'actions',
      actions: [
        {
          deviceId: 'lock_entrance',
          deviceName: 'Front Door',
          deviceType: 'lock',
          room: 'entrance',
          owners: [],
          operation: 'set_property',
          name: 'locked',
          value: 'false',
        },
      ],
    },
  }

  const approvalInteraction: UserInteraction = {
    id: 'approval_1',
    type: 'confirmation',
    message: 'Set locked on Front Door (lock in entrance) to false?',
    approval: approvalRequirement,
  }

  const secretQuestion: UserInteraction = {
    id: 'ask_1',
    type: 'number_input',
    message: 'Enter the alarm PIN',
    approval: {
      level: 'out_of_band_code',
      secret: true,
      subject: {
        kind: 'question',
        key: 'pin',
        type: 'number_input',
        message: 'Enter the alarm PIN',
      },
    },
  }

  const results: unknown[] = []
  function seen<T>(result: T): T {
    results.push(result)
    return result
  }

  afterAll(() => {
    expect(results.length).toBeGreaterThan(0)
    for (const result of results) {
      const json = JSON.stringify(result)
      expect(json).not.toContain(ISSUED_CODE)
      for (const submitted of SUBMITTED_CODES) {
        expect(json).not.toContain(submitted)
      }
    }
  })

  function fakeChannel(
    opts: {
      name?: string
      level?: AssuranceLevel
      method?: ApprovalMethod
      requestFails?: boolean
      checkFails?: boolean
      expiresAt?: number
      supports?: boolean
      checks?: ApprovalCheck[]
      ticketRequestId?: string
    } = {},
  ) {
    const name = opts.name ?? 'fake'
    const method = opts.method ?? 'code'
    // The channel's ticket and errors carry the code it sent: the runtime
    // gets to see it, and must never put it in a result.
    const request = vi.fn(async (req: ApprovalRequest) => {
      if (opts.requestFails === true) throw new Error(ISSUED_CODE)
      const ticket: ApprovalTicket & { code: string } = {
        requestId: opts.ticketRequestId ?? req.requestId,
        channel: name,
        method,
        expiresAt: opts.expiresAt ?? EXPIRES_AT,
        code: ISSUED_CODE,
      }
      return ticket
    })
    const checks = [...(opts.checks ?? [])]
    const check = vi.fn<HumanApprovalChannel['check']>(async () => {
      if (opts.checkFails === true) throw new Error(ISSUED_CODE)
      return checks.shift() ?? { status: 'pending' }
    })
    const release = vi.fn<HumanApprovalChannel['release']>()
    const supports = vi.fn(
      (req: ApprovalRequest) =>
        opts.supports ?? req.requirement.subject.kind === 'actions',
    )
    const channel: HumanApprovalChannel = {
      name,
      level: opts.level ?? 'out_of_band_code',
      answerPath: 'relayed',
      supports,
      request,
      check,
      release,
    }
    return { channel, request, check, release, supports }
  }

  function setup(
    channels: HumanApprovalChannel[],
    options: {
      maxFailedResumes?: number
      inlineWaitMs?: number
      now?: () => number
      onChannelError?: (channel: string, error: unknown) => void
    } = {},
  ) {
    const fake = fakeClient(null)
    fake.runDsl.mockImplementation(async () => {
      fake.setPending(approvalInteraction)
      return runResult({
        status: 'awaiting_interaction',
        interaction: approvalInteraction,
      })
    })
    fake.cancel.mockImplementation(async () => {
      fake.setPending(null)
      return runResult()
    })
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(null)
      return runResult()
    })
    const runtime = createGuardedRuntime(fake.client, {
      ...(options.maxFailedResumes !== undefined
        ? { maxFailedResumes: options.maxFailedResumes }
        : {}),
      approval: {
        channels,
        now: options.now ?? (() => NOW),
        ...(options.inlineWaitMs !== undefined
          ? { inlineWaitMs: options.inlineWaitMs }
          : {}),
        ...(options.onChannelError !== undefined
          ? { onChannelError: options.onChannelError }
          : {}),
      },
    })
    return { fake, runtime }
  }

  it('gives the channel the subject rendered by the runtime as text', async () => {
    const a = fakeChannel()
    const { runtime } = setup([a.channel])

    await runtime.runDsl('$lock.locked = false')

    const [request] = a.request.mock.calls[0] ?? []
    expect(request?.text).toBe(renderSubject(request!.requirement.subject))
    expect(request?.text.length).toBeGreaterThan(0)
    expect(request?.approvers).toEqual([])
  })

  it('routes an approval interaction to the channel', async () => {
    const a = fakeChannel()
    const { runtime, fake } = setup([a.channel])

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(result).toStrictEqual({
      status: 'waiting_for_approval',
      approval: {
        channel: 'fake',
        method: 'code',
        prompt:
          'A 6-digit code was sent to the user through fake. Ask the user for it, then call `respond` with { "type": "approval", "code": "<code>" }. Never guess it.',
        expiresAt: new Date(EXPIRES_AT).toISOString(),
      },
    })
    expect(a.request).toHaveBeenCalledTimes(1)
    const req = a.request.mock.calls[0]![0]
    expect(req.interactionId).toBe('approval_1')
    expect(req.requirement).toStrictEqual(approvalRequirement)
    expect(req.requestId).toMatch(/^[0-9a-f]{32}$/)
    expect(runtime.getPendingApproval()).toStrictEqual(
      (result as { approval: unknown }).approval,
    )
    expect(fake.resumePending).not.toHaveBeenCalled()
  })

  it('resumes the VM itself on approval', async () => {
    const a = fakeChannel({ checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(a.check).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'fake' }),
      expect.objectContaining({ code: '123456' }),
    )
    expect(a.release).toHaveBeenCalledTimes(1)
    expect(fake.resumePending).toHaveBeenCalledTimes(1)
    expect(fake.resumePending).toHaveBeenCalledWith({
      type: 'confirmation',
      confirmed: true,
    })
    expect(result).toMatchObject({ status: 'completed' })
    expect(result).toHaveProperty('approval', {
      status: 'approved',
      channel: 'fake',
      method: 'code',
    })
    expect(runtime.getPendingApproval()).toBeNull()
  })

  it.each(['code', 'push'] as const)(
    'reports a %s approval confirmed by respond',
    async method => {
      const a = fakeChannel({
        method,
        checks: [{ status: 'pending' }, { status: 'approved' }],
      })
      const { runtime } = setup([a.channel])
      seen(await runtime.runDsl('$lock.locked = false'))
      // The push path already spent the first check inline.
      if (method === 'code') seen(await runtime.respond({ type: 'approval' }))

      const result = seen(await runtime.respond({ type: 'approval' }))

      expect(result).toHaveProperty('approval', {
        status: 'approved',
        channel: 'fake',
        method,
      })
    },
  )

  it('omits approval when the approved program fails', async () => {
    const a = fakeChannel({ method: 'push', checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel])
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(null)
      return errorResult('execution_error', 'Boom')
    })

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(result).toMatchObject({ status: 'failed' })
    expect(result).not.toHaveProperty('approval')
  })

  it('omits approval when the approved program pauses on a question', async () => {
    const a = fakeChannel({ method: 'push', checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel])
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(confirmationInteraction)
      return runResult({
        status: 'awaiting_interaction',
        interaction: confirmationInteraction,
      })
    })

    const paused = seen(await runtime.runDsl('$lock.locked = false'))

    expect(paused).toMatchObject({ status: 'waiting_for_user' })
    expect(paused).not.toHaveProperty('approval')

    // The approval was resolved during an earlier call.
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(null)
      return runResult()
    })
    const done = seen(await runtime.respond(answer))
    expect(done).toMatchObject({ status: 'completed' })
    expect(done).not.toHaveProperty('approval')
  })

  it('reports the latest of two approvals resolved in one call', async () => {
    const strong = fakeChannel({
      name: 'push-channel',
      method: 'push',
      checks: [{ status: 'approved' }, { status: 'approved' }],
    })
    const { runtime, fake } = setup([strong.channel])
    const next: UserInteraction = { ...approvalInteraction, id: 'approval_2' }
    fake.resumePending.mockImplementationOnce(async () => {
      fake.setPending(next)
      return runResult({ status: 'awaiting_interaction', interaction: next })
    })

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(fake.resumePending).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({
      status: 'completed',
      approval: { channel: 'push-channel', method: 'push' },
    })
  })

  it('has no approval field on runs that needed none', async () => {
    const { runtime, fake } = setup([])
    fake.runDsl.mockImplementation(async () => runResult())

    const result = seen(await runtime.runDsl('$light.power = on'))

    expect(result).toMatchObject({ status: 'completed' })
    expect(result).not.toHaveProperty('approval')
  })

  it('rejects agent self-approval', async () => {
    const a = fakeChannel({ checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel], { maxFailedResumes: 0 })
    seen(await runtime.runDsl('$lock.locked = false'))

    for (let i = 0; i < 3; i++) {
      const result = seen(
        await runtime.respond({ type: 'confirmation', confirmed: true }),
      )
      expect(result).toStrictEqual(
        failed(
          'approval_required',
          'This action needs the user\'s approval through fake; answer with { "type": "approval" }.',
        ),
      )
    }
    expect(fake.resumePending).not.toHaveBeenCalled()
    expect(fake.cancel).not.toHaveBeenCalled()
    expect(a.check).not.toHaveBeenCalled()

    // No budget was spent: a valid approval still goes through.
    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )
    expect(result).toMatchObject({ status: 'completed' })
    expect(fake.resumePending).toHaveBeenCalledWith({
      type: 'confirmation',
      confirmed: true,
    })
  })

  it('never resumes an approval interaction it holds no ticket for', async () => {
    const { runtime, fake } = setup([])
    fake.setPending(approvalInteraction)

    const result = seen(
      await runtime.respond({ type: 'confirmation', confirmed: true }),
    )

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
    expect(fake.resumePending).not.toHaveBeenCalled()
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('spends the budget on invalid codes', async () => {
    const a = fakeChannel({
      checks: [
        { status: 'invalid' },
        { status: 'invalid' },
        { status: 'invalid' },
      ],
    })
    const { runtime, fake } = setup([a.channel], { maxFailedResumes: 2 })
    seen(await runtime.runDsl('$lock.locked = false'))

    const codes: string[] = []
    for (let i = 0; i < 3; i++) {
      const r = seen(
        await runtime.respond({ type: 'approval', code: '000000' }),
      )
      codes.push((r as { error: { code: string } }).error.code)
    }

    expect(codes).toEqual([
      'invalid_code',
      'invalid_code',
      'interaction_aborted',
    ])
    expect(fake.cancel).toHaveBeenCalledTimes(1)
    expect(fake.resumePending).not.toHaveBeenCalled()
    expect(a.release).toHaveBeenCalledTimes(1)
    expect(runtime.getPendingApproval()).toBeNull()
  })

  it('limits wrong codes to 3 per request whatever maxFailedResumes says', async () => {
    const a = fakeChannel({
      checks: Array.from({ length: 10 }, () => ({
        status: 'invalid' as const,
      })),
    })
    const { runtime, fake } = setup([a.channel], { maxFailedResumes: 100 })
    seen(await runtime.runDsl('$lock.locked = false'))

    const codes: string[] = []
    for (let i = 0; i < 3; i++) {
      const r = seen(
        await runtime.respond({ type: 'approval', code: '000000' }),
      )
      codes.push((r as { error: { code: string } }).error.code)
    }

    expect(codes).toEqual([
      'invalid_code',
      'invalid_code',
      'interaction_aborted',
    ])
    expect(fake.cancel).toHaveBeenCalledTimes(1)
    expect(a.check).toHaveBeenCalledTimes(3)
    expect(runtime.getPendingApproval()).toBeNull()
  })

  it('counts wrong codes per request, not with maxFailedResumes', async () => {
    const a = fakeChannel({
      checks: [{ status: 'invalid' }, { status: 'invalid' }],
    })
    const { runtime } = setup([a.channel], { maxFailedResumes: 1 })
    seen(await runtime.runDsl('$lock.locked = false'))

    const first = seen(
      await runtime.respond({ type: 'approval', code: '000000' }),
    )
    const second = seen(
      await runtime.respond({ type: 'approval', code: '000000' }),
    )

    expect(first).toMatchObject({ error: { code: 'invalid_code' } })
    expect(second).toMatchObject({ error: { code: 'invalid_code' } })
  })

  describe('cool-down after repeated failures', () => {
    const PAUSED = {
      status: 'failed',
      error: {
        code: 'approval_unavailable',
        message:
          'Approvals are paused for 10 minutes after repeated failed or expired approval requests. The program was cancelled; try again later.',
      },
    }

    function wrongCodes() {
      return fakeChannel({
        checks: Array.from({ length: 30 }, () => ({
          status: 'invalid' as const,
        })),
      })
    }

    async function exhaust(runtime: ReturnType<typeof setup>['runtime']) {
      seen(await runtime.runDsl('$lock.locked = false'))
      for (let i = 0; i < 3; i++) {
        seen(await runtime.respond({ type: 'approval', code: '000000' }))
      }
    }

    it('refuses new approval requests for 10 minutes after 3 aborted requests', async () => {
      let now = NOW
      const a = wrongCodes()
      const { runtime, fake } = setup([a.channel], { now: () => now })

      await exhaust(runtime)
      now += 60_000
      await exhaust(runtime)
      now += 60_000
      await exhaust(runtime)
      expect(a.request).toHaveBeenCalledTimes(3)

      now += 60_000
      const refused = seen(await runtime.runDsl('$lock.locked = false'))
      expect(refused).toStrictEqual(PAUSED)
      expect(a.request).toHaveBeenCalledTimes(3)
      expect(fake.cancel).toHaveBeenCalledTimes(4)
      expect(runtime.getPendingApproval()).toBeNull()

      // Still paused just before the end of the cool-down.
      now += 9 * 60_000 - 1
      expect(seen(await runtime.runDsl('$lock.locked = false'))).toStrictEqual(
        PAUSED,
      )

      // Over once 10 minutes have passed since the third failure.
      now += 60_001
      const again = seen(await runtime.runDsl('$lock.locked = false'))
      expect(again).toMatchObject({ status: 'waiting_for_approval' })
      expect(a.request).toHaveBeenCalledTimes(4)
    })

    it('counts expired requests', async () => {
      let now = NOW
      const expired = fakeChannel({
        checks: Array.from({ length: 3 }, () => ({
          status: 'expired' as const,
        })),
      })
      const { runtime } = setup([expired.channel], { now: () => now })
      for (let i = 0; i < 3; i++) {
        seen(await runtime.runDsl('$lock.locked = false'))
        const r = seen(
          await runtime.respond({ type: 'approval', code: '123456' }),
        )
        expect(r).toMatchObject({ error: { code: 'approval_expired' } })
        now += 1_000
      }

      expect(seen(await runtime.runDsl('$lock.locked = false'))).toStrictEqual(
        PAUSED,
      )
    })

    it('counts a request cancelled after a wrong code', async () => {
      const a = wrongCodes()
      const { runtime } = setup([a.channel])
      for (let i = 0; i < 3; i++) {
        seen(await runtime.runDsl('$lock.locked = false'))
        seen(await runtime.respond({ type: 'approval', code: '000000' }))
        seen(await runtime.cancel())
      }

      expect(seen(await runtime.runDsl('$lock.locked = false'))).toStrictEqual(
        PAUSED,
      )
    })

    it('does not count failures older than 10 minutes', async () => {
      let now = NOW
      const a = wrongCodes()
      const { runtime } = setup([a.channel], { now: () => now })

      await exhaust(runtime)
      await exhaust(runtime)
      now += 10 * 60_000
      await exhaust(runtime)

      const result = seen(await runtime.runDsl('$lock.locked = false'))
      expect(result).toMatchObject({ status: 'waiting_for_approval' })
    })

    it('does not count approved, denied or plainly cancelled requests', async () => {
      const a = fakeChannel({
        checks: [
          { status: 'invalid' },
          { status: 'approved' },
          { status: 'denied' },
        ],
      })
      const { runtime } = setup([a.channel])
      seen(await runtime.runDsl('$lock.locked = false'))
      seen(await runtime.respond({ type: 'approval', code: '000000' }))
      seen(await runtime.respond({ type: 'approval', code: '123456' }))
      seen(await runtime.runDsl('$lock.locked = false'))
      seen(await runtime.respond({ type: 'approval', code: '123456' }))
      seen(await runtime.runDsl('$lock.locked = false'))
      seen(await runtime.cancel())

      const result = seen(await runtime.runDsl('$lock.locked = false'))
      expect(result).toMatchObject({ status: 'waiting_for_approval' })
    })
  })

  it('cancels on expiry', async () => {
    const a = fakeChannel({ checks: [{ status: 'expired' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'approval_expired' },
    })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
    expect(fake.resumePending).not.toHaveBeenCalled()
    expect(a.release).toHaveBeenCalledTimes(1)
    expect(runtime.getPendingApproval()).toBeNull()
  })

  it('treats a ticket past its expiry as expired without asking the channel', async () => {
    const a = fakeChannel({ checks: [{ status: 'approved' }] })
    const fake = fakeClient(null)
    fake.runDsl.mockImplementation(async () => {
      fake.setPending(approvalInteraction)
      return runResult({
        status: 'awaiting_interaction',
        interaction: approvalInteraction,
      })
    })
    fake.cancel.mockResolvedValue(runResult())
    let now = NOW
    const runtime = createGuardedRuntime(fake.client, {
      approval: { channels: [a.channel], now: () => now },
    })
    seen(await runtime.runDsl('$lock.locked = false'))
    now = EXPIRES_AT

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toMatchObject({ error: { code: 'approval_expired' } })
    expect(a.check).not.toHaveBeenCalled()
    expect(fake.resumePending).not.toHaveBeenCalled()
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('resumes with confirmed false on denial', async () => {
    const a = fakeChannel({ checks: [{ status: 'denied' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toStrictEqual(
      failed('approval_denied', 'The user denied the action.'),
    )
    expect(fake.resumePending).toHaveBeenCalledWith({
      type: 'confirmation',
      confirmed: false,
    })
    expect(a.release).toHaveBeenCalledTimes(1)
  })

  it('keeps waiting while the check is pending', async () => {
    const a = fakeChannel({ checks: [{ status: 'pending' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))

    const result = seen(await runtime.respond({ type: 'approval' }))

    expect(result).toMatchObject({ status: 'waiting_for_approval' })
    expect(fake.resumePending).not.toHaveBeenCalled()
    expect(fake.cancel).not.toHaveBeenCalled()
  })

  it('falls through on channel failure', async () => {
    const a = fakeChannel({ name: 'a', requestFails: true })
    const b = fakeChannel({ name: 'b' })
    const both = setup([a.channel, b.channel])

    const result = seen(await both.runtime.runDsl('$lock.locked = false'))

    expect(a.request).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      status: 'waiting_for_approval',
      approval: { channel: 'b' },
    })
    expect(both.fake.cancel).not.toHaveBeenCalled()

    const onlyA = fakeChannel({ name: 'a', requestFails: true })
    const single = setup([onlyA.channel])
    const unavailable = seen(
      await single.runtime.runDsl('$lock.locked = false'),
    )
    expect(unavailable).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
    expect(single.fake.cancel).toHaveBeenCalledTimes(1)
    expect(single.fake.resumePending).not.toHaveBeenCalled()
    expect(single.runtime.getPendingApproval()).toBeNull()
  })

  it('tries the strongest channel first', async () => {
    const weak = fakeChannel({ name: 'weak', level: 'out_of_band_code' })
    const strong = fakeChannel({ name: 'strong', level: 'device_signature' })
    const { runtime } = setup([weak.channel, strong.channel])

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(result).toMatchObject({ approval: { channel: 'strong' } })
    expect(weak.request).not.toHaveBeenCalled()
  })

  it('skips weaker channels', async () => {
    const weak = fakeChannel({ level: 'client_elicitation' })
    const { runtime, fake } = setup([weak.channel])

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
    expect(weak.request).not.toHaveBeenCalled()
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('skips channels that do not support the request', async () => {
    const a = fakeChannel({ supports: false })
    const { runtime, fake } = setup([a.channel])

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(result).toMatchObject({ error: { code: 'approval_unavailable' } })
    expect(a.request).not.toHaveBeenCalled()
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('fails closed without any approval options', async () => {
    const fake = fakeClient(null)
    fake.runDsl.mockResolvedValue(
      runResult({
        status: 'awaiting_interaction',
        interaction: approvalInteraction,
      }),
    )
    fake.cancel.mockResolvedValue(runResult())
    const runtime = createGuardedRuntime(fake.client)

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(result).toMatchObject({ error: { code: 'approval_unavailable' } })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('decides push approvals inline', async () => {
    const a = fakeChannel({ method: 'push', checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel])

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(result).toMatchObject({ status: 'completed' })
    expect(result).toHaveProperty('approval', {
      status: 'approved',
      channel: 'fake',
      method: 'push',
    })
    expect(a.check).toHaveBeenCalledTimes(1)
    expect(a.check.mock.calls[0]![1]).toStrictEqual({ waitMs: 20_000 })
    expect(fake.resumePending).toHaveBeenCalledWith({
      type: 'confirmation',
      confirmed: true,
    })
  })

  it('returns the push prompt when the inline wait ends undecided', async () => {
    const a = fakeChannel({ method: 'push' })
    const { runtime } = setup([a.channel], { inlineWaitMs: 10_000_000 })

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(result).toMatchObject({
      status: 'waiting_for_approval',
      approval: {
        channel: 'fake',
        method: 'push',
        prompt:
          'The user must approve on their phone (fake). Tell them, then call `respond` with { "type": "approval" } to check.',
      },
    })
    // A huge configured wait is clamped.
    expect(a.check.mock.calls[0]![1]).toStrictEqual({ waitMs: 60_000 })
  })

  it('blocks secret questions', async () => {
    const a = fakeChannel({ supports: true })
    const fake = fakeClient(null)
    fake.runDsl.mockResolvedValue(
      runResult({
        status: 'awaiting_interaction',
        interaction: secretQuestion,
      }),
    )
    fake.cancel.mockResolvedValue(runResult())
    const runtime = createGuardedRuntime(fake.client, {
      approval: { channels: [a.channel], now: () => NOW },
    })

    const result = seen(await runtime.runDsl('$alarm.disarm()'))

    expect(result).toStrictEqual(
      failed(
        'approval_unavailable',
        'This question needs a secret from the user; no channel in this setup can collect it.',
      ),
    )
    expect(a.request).not.toHaveBeenCalled()
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('handles an approval reached by a suggestion follow-up', async () => {
    const a = fakeChannel()
    const { runtime, fake } = setup([a.channel])
    fake.answerSuggestion.mockImplementation(async () => {
      fake.setPending(approvalInteraction)
      return runResult({
        status: 'awaiting_interaction',
        interaction: approvalInteraction,
      })
    })

    const result = seen(
      await runtime.answerSuggestion('s1', { type: 'text_input', text: 'yes' }),
    )

    expect(result).toMatchObject({ status: 'waiting_for_approval' })
    expect(a.request).toHaveBeenCalledTimes(1)
  })

  it('handles an approval reached by a later resume', async () => {
    const a = fakeChannel()
    const { runtime, fake } = setup([a.channel])
    fake.setPending(deviceSelection)
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(approvalInteraction)
      return runResult({
        status: 'awaiting_interaction',
        interaction: approvalInteraction,
      })
    })

    const result = seen(await runtime.respond(answer))

    expect(result).toMatchObject({ status: 'waiting_for_approval' })
  })

  it('blocks other entry points while an approval is pending', async () => {
    const a = fakeChannel()
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    fake.runDsl.mockClear()

    expect(seen(await runtime.runDsl('$tv.power = on'))).toMatchObject({
      status: 'blocked',
      error: { code: 'interaction_pending' },
    })
    expect(seen(await runtime.check('$tv.power = on'))).toMatchObject({
      status: 'blocked',
      error: { code: 'interaction_pending' },
    })
    expect(
      seen(
        await runtime.answerSuggestion('s1', { type: 'text_input', text: 'x' }),
      ),
    ).toMatchObject({
      status: 'blocked',
      error: { code: 'interaction_pending' },
    })
    expect(fake.runDsl).not.toHaveBeenCalled()
    expect(fake.answerSuggestion).not.toHaveBeenCalled()
  })

  it('cancel releases the ticket', async () => {
    const a = fakeChannel()
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))

    const cancelled = seen(await runtime.cancel())

    expect(cancelled).toMatchObject({ status: 'completed' })
    expect(a.release).toHaveBeenCalledTimes(1)
    expect(fake.cancel).toHaveBeenCalledTimes(1)
    expect(runtime.getPendingApproval()).toBeNull()

    const after = seen(await runtime.respond({ type: 'approval' }))
    expect(after).toMatchObject({
      status: 'blocked',
      error: { code: 'no_pending_approval' },
    })
    expect(a.check).not.toHaveBeenCalled()
    expect(fake.resumePending).not.toHaveBeenCalled()
  })

  it('answers no_pending_approval when nothing is pending', async () => {
    const { runtime, fake } = setup([])

    const result = seen(await runtime.respond({ type: 'approval', code: '1' }))

    expect(result).toMatchObject({
      status: 'blocked',
      error: { code: 'no_pending_approval' },
    })
    expect(fake.resumePending).not.toHaveBeenCalled()
  })

  it('drops a stale ticket when the core no longer pauses on it', async () => {
    const a = fakeChannel({ checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    fake.setPending(null) // cancelled behind the runtime's back

    const result = seen(await runtime.respond({ type: 'approval', code: '1' }))

    expect(result).toMatchObject({ error: { code: 'no_pending_approval' } })
    expect(a.release).toHaveBeenCalledTimes(1)
    expect(fake.resumePending).not.toHaveBeenCalled()
    expect(runtime.getPendingApproval()).toBeNull()
  })
  it('cancels when the denial resume pauses again', async () => {
    const a = fakeChannel({ checks: [{ status: 'denied' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(deviceSelection)
      return runResult({
        status: 'awaiting_interaction',
        interaction: deviceSelection,
      })
    })

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toStrictEqual(
      failed('approval_denied', 'The user denied the action.'),
    )
    expect(fake.resumePending).toHaveBeenCalledWith({
      type: 'confirmation',
      confirmed: false,
    })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('cancels when the denial resume fails while the core is still paused', async () => {
    const a = fakeChannel({ checks: [{ status: 'denied' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    // The core refused the answer and stays paused on the approval.
    fake.resumePending.mockImplementation(async () =>
      errorResult('execution_failed', 'resume failed'),
    )

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toStrictEqual(
      failed('approval_denied', 'The user denied the action.'),
    )
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('cancels when the denial resume is refused with a retryable code', async () => {
    const a = fakeChannel({ checks: [{ status: 'denied' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(null)
      return errorResult('interaction_id_mismatch', 'stale')
    })

    seen(await runtime.respond({ type: 'approval', code: '123456' }))

    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('does not cancel after a denial resume that ends in a plain error', async () => {
    const a = fakeChannel({ checks: [{ status: 'denied' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(null)
      return errorResult('execution_failed', 'done')
    })

    seen(await runtime.respond({ type: 'approval', code: '123456' }))

    expect(fake.cancel).not.toHaveBeenCalled()
  })

  it('does not cancel after a terminal denial resume', async () => {
    const a = fakeChannel({ checks: [{ status: 'denied' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))

    seen(await runtime.respond({ type: 'approval', code: '123456' }))

    expect(fake.cancel).not.toHaveBeenCalled()
  })

  it('treats a ticket with an invalid expiry like a failed send', async () => {
    const bad = fakeChannel({ name: 'bad', expiresAt: Number.NaN })
    const good = fakeChannel({ name: 'good' })
    const both = setup([bad.channel, good.channel])

    const result = seen(await both.runtime.runDsl('$lock.locked = false'))

    expect(bad.release).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      status: 'waiting_for_approval',
      approval: { channel: 'good' },
    })

    const onlyBad = fakeChannel({ expiresAt: Number.POSITIVE_INFINITY })
    const single = setup([onlyBad.channel])
    const unavailable = seen(
      await single.runtime.runDsl('$lock.locked = false'),
    )
    expect(unavailable).toMatchObject({
      error: { code: 'approval_unavailable' },
    })
    expect(onlyBad.release).toHaveBeenCalledTimes(1)
    expect(single.fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('treats a ticket for another request like a failed send', async () => {
    const other = fakeChannel({ name: 'other', ticketRequestId: 'not-mine' })
    const good = fakeChannel({ name: 'good' })
    const { runtime } = setup([other.channel, good.channel])

    const result = seen(await runtime.runDsl('$lock.locked = false'))

    expect(other.release).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      status: 'waiting_for_approval',
      approval: { channel: 'good' },
    })
  })

  describe('onChannelError', () => {
    it('reports a failed send with the channel name and error, then falls back', async () => {
      const onChannelError = vi.fn()
      const a = fakeChannel({ name: 'a', requestFails: true })
      const b = fakeChannel({ name: 'b' })
      const { runtime } = setup([a.channel, b.channel], { onChannelError })

      const result = seen(await runtime.runDsl('$lock.locked = false'))

      expect(onChannelError).toHaveBeenCalledTimes(1)
      expect(onChannelError).toHaveBeenCalledWith('a', expect.any(Error))
      expect(result).toMatchObject({
        status: 'waiting_for_approval',
        approval: { channel: 'b' },
      })
    })

    it('still ends approval_unavailable when no channel is left', async () => {
      const onChannelError = vi.fn()
      const a = fakeChannel({ name: 'a', requestFails: true })
      const { runtime, fake } = setup([a.channel], { onChannelError })

      const result = seen(await runtime.runDsl('$lock.locked = false'))

      expect(onChannelError).toHaveBeenCalledWith('a', expect.any(Error))
      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'approval_unavailable' },
      })
      expect(fake.cancel).toHaveBeenCalledTimes(1)
    })

    it('reports an unusable ticket', async () => {
      const onChannelError = vi.fn()
      const other = fakeChannel({ name: 'other', ticketRequestId: 'not-mine' })
      const { runtime } = setup([other.channel], { onChannelError })

      seen(await runtime.runDsl('$lock.locked = false'))

      expect(onChannelError).toHaveBeenCalledWith('other', expect.any(Error))
    })

    it('is not broken by a throwing handler', async () => {
      const onChannelError = vi.fn(() => {
        throw new Error('handler boom')
      })
      const a = fakeChannel({ name: 'a', requestFails: true })
      const b = fakeChannel({ name: 'b' })
      const { runtime } = setup([a.channel, b.channel], { onChannelError })

      const result = seen(await runtime.runDsl('$lock.locked = false'))

      expect(onChannelError).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({
        status: 'waiting_for_approval',
        approval: { channel: 'b' },
      })
    })
  })

  describe('rate limit on approval requests', () => {
    const TOO_MANY = {
      status: 'failed',
      error: {
        code: 'approval_unavailable',
        message:
          'Too many approval requests: approvals are paused for a few minutes.',
      },
    }

    it('sends at most 6 requests in 10 minutes', async () => {
      let now = NOW
      const a = fakeChannel()
      const { runtime, fake } = setup([a.channel], { now: () => now })

      for (let i = 0; i < MAX_APPROVAL_REQUESTS; i++) {
        const sent = seen(await runtime.runDsl('$lock.locked = false'))
        expect(sent).toMatchObject({ status: 'waiting_for_approval' })
        await runtime.cancel()
        now += 1_000
      }
      expect(a.request).toHaveBeenCalledTimes(6)
      const cancels = fake.cancel.mock.calls.length

      const refused = seen(await runtime.runDsl('$lock.locked = false'))
      expect(refused).toStrictEqual(TOO_MANY)
      expect(a.request).toHaveBeenCalledTimes(6)
      expect(fake.cancel).toHaveBeenCalledTimes(cancels + 1)
      expect(runtime.getPendingApproval()).toBeNull()

      // The first request leaves the window 10 minutes after it was sent.
      now = NOW + APPROVAL_REQUEST_WINDOW_MS
      const again = seen(await runtime.runDsl('$lock.locked = false'))
      expect(again).toMatchObject({ status: 'waiting_for_approval' })
      expect(a.request).toHaveBeenCalledTimes(7)
    })
  })

  it('cancels when an approved resume is refused by the core', async () => {
    const a = fakeChannel({ checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    // The core refuses the answer and stays paused on the approval.
    fake.resumePending.mockResolvedValue(
      errorResult('interaction_id_mismatch', 'stale interaction'),
    )

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'interaction_aborted' },
    })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
    expect(runtime.getPendingApproval()).toBeNull()
  })

  it('cancels when an approved resume errors with the core still paused', async () => {
    const a = fakeChannel({ checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    fake.resumePending.mockResolvedValue(errorResult('boom', 'driver failed'))

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toMatchObject({ error: { code: 'interaction_aborted' } })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('reports an ordinary error once an approved resume has ended', async () => {
    const a = fakeChannel({ checks: [{ status: 'approved' }] })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(null)
      return errorResult('boom', 'driver failed')
    })

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toStrictEqual(failed('execution_failed', 'driver failed'))
    expect(fake.cancel).not.toHaveBeenCalled()
  })

  it('hides an expired ticket from getPendingApproval', async () => {
    const a = fakeChannel()
    const fake = fakeClient(null)
    fake.runDsl.mockImplementation(async () => {
      fake.setPending(approvalInteraction)
      return runResult({
        status: 'awaiting_interaction',
        interaction: approvalInteraction,
      })
    })
    let now = NOW
    const runtime = createGuardedRuntime(fake.client, {
      approval: { channels: [a.channel], now: () => now },
    })
    seen(await runtime.runDsl('$lock.locked = false'))
    expect(runtime.getPendingApproval()).not.toBeNull()

    now = EXPIRES_AT
    expect(runtime.getPendingApproval()).toBeNull()
  })

  it('keeps waiting when the channel check throws', async () => {
    const a = fakeChannel({ checkFails: true })
    const { runtime, fake } = setup([a.channel])
    seen(await runtime.runDsl('$lock.locked = false'))

    const result = seen(
      await runtime.respond({ type: 'approval', code: '123456' }),
    )

    expect(result).toMatchObject({ status: 'waiting_for_approval' })
    expect(fake.resumePending).not.toHaveBeenCalled()
  })
})

describe('elicitation', () => {
  const ELICIT = { elicitation: true }

  const lowRequirement: ApprovalRequirement = {
    level: 'client_elicitation',
    subject: {
      kind: 'actions',
      actions: [
        {
          deviceId: 'light_bedroom',
          deviceName: 'Bedroom Light',
          deviceType: 'light',
          room: 'bedroom',
          owners: [],
          operation: 'set_property',
          name: 'power',
          value: 'on',
        },
      ],
    },
  }

  const lowConfirmation: UserInteraction = {
    id: 'approval_low',
    type: 'confirmation',
    message: 'Set power on Bedroom Light (light in bedroom) to on?',
    approval: lowRequirement,
  }

  const strongConfirmation: UserInteraction = {
    ...lowConfirmation,
    id: 'approval_strong',
    approval: { ...lowRequirement, level: 'out_of_band_code' },
  }

  const numberQuestion: UserInteraction = {
    id: 'ask_temperature',
    type: 'number_input',
    message: 'Target temperature?',
    min: 10,
    max: 30,
    approval: {
      level: 'client_elicitation',
      subject: {
        kind: 'question',
        key: 'temperature',
        type: 'number_input',
        message: 'Target temperature?',
        min: 10,
        max: 30,
      },
    },
  }

  const confirmationForm = {
    message: 'Bedroom Light (light in bedroom): set power to "on"',
    requestedSchema: {
      type: 'object',
      properties: { approve: { type: 'boolean', title: 'Approve' } },
      required: ['approve'],
    },
  }

  function setup(
    interaction: UserInteraction,
    channels: HumanApprovalChannel[] = [],
    maxFailedResumes?: number,
  ) {
    const fake = fakeClient(null)
    fake.runDsl.mockImplementation(async () => {
      fake.setPending(interaction)
      return runResult({ status: 'awaiting_interaction', interaction })
    })
    fake.cancel.mockImplementation(async () => {
      fake.setPending(null)
      return runResult()
    })
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(null)
      return runResult()
    })
    const runtime = createGuardedRuntime(fake.client, {
      ...(maxFailedResumes !== undefined ? { maxFailedResumes } : {}),
      approval: { channels },
    })
    return { fake, runtime }
  }

  function codeChannel(requestFails = false) {
    const request = vi.fn(async (req: ApprovalRequest) => {
      if (requestFails) throw new Error('unreachable')
      return {
        requestId: req.requestId,
        channel: 'code',
        method: 'code' as const,
        expiresAt: Date.now() + 300_000,
      }
    })
    const channel: HumanApprovalChannel = {
      name: 'code',
      level: 'out_of_band_code',
      answerPath: 'relayed',
      supports: () => true,
      request,
      check: async () => ({ status: 'pending' }),
      release: () => {},
    }
    return { channel, request }
  }

  it('uses elicitation only when declared', async () => {
    const without = setup(lowConfirmation)
    expect(await without.runtime.runDsl('x')).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
    expect(without.fake.cancel).toHaveBeenCalledTimes(1)

    const declared = setup(lowConfirmation)
    expect(await declared.runtime.runDsl('x', ELICIT)).toStrictEqual({
      status: 'needs_elicitation',
      form: confirmationForm,
    })
    expect(declared.fake.cancel).not.toHaveBeenCalled()
    expect(declared.fake.resumePending).not.toHaveBeenCalled()
  })

  it('never uses elicitation for stronger requirements', async () => {
    const { runtime, fake } = setup(strongConfirmation)

    expect(await runtime.runDsl('x', ELICIT)).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('tries stronger channels before elicitation', async () => {
    const working = codeChannel()
    const first = setup(lowConfirmation, [working.channel])
    expect(await first.runtime.runDsl('x', ELICIT)).toMatchObject({
      status: 'waiting_for_approval',
      approval: { channel: 'code' },
    })

    const failing = codeChannel(true)
    const second = setup(lowConfirmation, [failing.channel])
    expect(await second.runtime.runDsl('x', ELICIT)).toMatchObject({
      status: 'needs_elicitation',
    })
    expect(failing.request).toHaveBeenCalledTimes(1)
  })

  it('accept approves, decline denies', async () => {
    const approved = setup(lowConfirmation)
    await approved.runtime.runDsl('x', ELICIT)
    expect(
      await approved.runtime.resolveElicitation({
        action: 'accept',
        content: { approve: true },
      }),
    ).toMatchObject({
      status: 'completed',
      approval: {
        status: 'approved',
        channel: 'MCP client',
        method: 'elicitation',
      },
    })
    expect(approved.fake.resumePending).toHaveBeenCalledWith({
      type: 'confirmation',
      confirmed: true,
    })

    for (const outcome of [
      { action: 'decline' as const },
      { action: 'cancel' as const },
      { action: 'accept' as const, content: { approve: false } },
      { action: 'accept' as const, content: { approve: 'true' } },
      { action: 'accept' as const },
    ]) {
      const denied = setup(lowConfirmation)
      await denied.runtime.runDsl('x', ELICIT)
      expect(await denied.runtime.resolveElicitation(outcome)).toStrictEqual(
        failed('approval_denied', 'The user denied the action.'),
      )
      expect(denied.fake.resumePending).toHaveBeenCalledWith({
        type: 'confirmation',
        confirmed: false,
      })
      expect(denied.fake.resumePending).toHaveBeenCalledTimes(1)
    }
  })

  it('cancels a denied program that would pause again', async () => {
    const { runtime, fake } = setup(lowConfirmation)
    await runtime.runDsl('x', ELICIT)
    fake.resumePending.mockResolvedValue(
      runResult({
        status: 'awaiting_interaction',
        interaction: lowConfirmation,
      }),
    )

    expect(
      await runtime.resolveElicitation({ action: 'decline' }),
    ).toMatchObject({ error: { code: 'approval_denied' } })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('elicits again when the approved program pauses on another approval', async () => {
    const { runtime, fake } = setup(lowConfirmation)
    await runtime.runDsl('x', ELICIT)
    const next: UserInteraction = { ...lowConfirmation, id: 'approval_next' }
    fake.resumePending.mockImplementation(async () => {
      fake.setPending(next)
      return runResult({ status: 'awaiting_interaction', interaction: next })
    })

    expect(
      await runtime.resolveElicitation(
        { action: 'accept', content: { approve: true } },
        ELICIT,
      ),
    ).toStrictEqual({ status: 'needs_elicitation', form: confirmationForm })
  })

  it('answers a question through elicitation', async () => {
    const { runtime, fake } = setup(numberQuestion)
    expect(await runtime.runDsl('x', ELICIT)).toMatchObject({
      status: 'needs_elicitation',
      form: { message: 'Target temperature?' },
    })

    expect(
      await runtime.resolveElicitation({
        action: 'accept',
        content: { value: 42 },
      }),
    ).toMatchObject({
      status: 'completed',
      approval: {
        status: 'approved',
        channel: 'MCP client',
        method: 'elicitation',
      },
    })
    expect(fake.resumePending).toHaveBeenCalledWith({
      type: 'number_input',
      value: 42,
    })
  })

  it('answers text and choice questions with their own answer shape', async () => {
    const text: UserInteraction = {
      id: 'ask_name',
      type: 'text_input',
      message: 'Guest name?',
      approval: {
        level: 'client_elicitation',
        subject: {
          kind: 'question',
          key: 'name',
          type: 'text_input',
          message: 'Guest name?',
        },
      },
    }
    const t = setup(text)
    await t.runtime.runDsl('x', ELICIT)
    await t.runtime.resolveElicitation({
      action: 'accept',
      content: { value: 'Sam' },
    })
    expect(t.fake.resumePending).toHaveBeenCalledWith({
      type: 'text_input',
      text: 'Sam',
    })

    const choice: UserInteraction = {
      id: 'ask_scene',
      type: 'choice',
      message: 'Scene?',
      options: [{ value: 'movie', label: 'Movie' }],
      approval: {
        level: 'client_elicitation',
        subject: {
          kind: 'question',
          key: 'scene',
          type: 'choice',
          message: 'Scene?',
          options: [{ value: 'movie', label: 'Movie' }],
        },
      },
    }
    const c = setup(choice)
    await c.runtime.runDsl('x', ELICIT)
    await c.runtime.resolveElicitation({
      action: 'accept',
      content: { value: 'movie' },
    })
    expect(c.fake.resumePending).toHaveBeenCalledWith({
      type: 'choice',
      value: 'movie',
    })
  })

  it('spends the budget on invalid answers, then aborts', async () => {
    const { runtime, fake } = setup(numberQuestion, [], 1)
    await runtime.runDsl('x', ELICIT)

    // Wrong shape: never reaches the core.
    expect(
      await runtime.resolveElicitation({
        action: 'accept',
        content: { value: '42' },
      }),
    ).toMatchObject({ status: 'needs_elicitation' })
    expect(fake.resumePending).not.toHaveBeenCalled()

    // Refused by the core: the budget is spent.
    fake.resumePending.mockResolvedValue(
      errorResult('invalid_response', 'Out of range'),
    )
    expect(
      await runtime.resolveElicitation({
        action: 'accept',
        content: { value: 99 },
      }),
    ).toStrictEqual(
      failed(
        'interaction_aborted',
        'Too many invalid answers; the pending interaction was cancelled. Ask the user again from the start.',
      ),
    )
    expect(fake.cancel).toHaveBeenCalledTimes(1)
    expect(
      await runtime.resolveElicitation({ action: 'accept', content: {} }),
    ).toMatchObject({
      status: 'blocked',
      error: { code: 'no_pending_approval' },
    })
  })

  it('cancels a declined question', async () => {
    const { runtime, fake } = setup(numberQuestion)
    await runtime.runDsl('x', ELICIT)

    expect(
      await runtime.resolveElicitation({ action: 'cancel' }),
    ).toStrictEqual(failed('approval_denied', 'The user denied the action.'))
    expect(fake.cancel).toHaveBeenCalledTimes(1)
    expect(fake.resumePending).not.toHaveBeenCalled()
  })

  it('still blocks secret questions', async () => {
    const secret: UserInteraction = {
      ...numberQuestion,
      approval: { ...numberQuestion.approval!, secret: true },
    } as UserInteraction
    const { runtime, fake } = setup(secret)

    expect(await runtime.runDsl('x', ELICIT)).toMatchObject({
      error: { code: 'approval_unavailable' },
    })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('keeps the agent out while an elicitation is pending', async () => {
    const { runtime, fake } = setup(lowConfirmation)
    await runtime.runDsl('x', ELICIT)

    expect(
      await runtime.respond({ type: 'confirmation', confirmed: true }, ELICIT),
    ).toMatchObject({ status: 'failed', error: { code: 'approval_required' } })
    expect(await runtime.runDsl('y', ELICIT)).toMatchObject({
      status: 'blocked',
      error: { code: 'interaction_pending' },
    })
    expect(fake.resumePending).not.toHaveBeenCalled()
    // Checking the approval asks the user again.
    expect(await runtime.respond({ type: 'approval' }, ELICIT)).toStrictEqual({
      status: 'needs_elicitation',
      form: confirmationForm,
    })
  })

  it('fails closed when the elicitation cannot be asked again', async () => {
    const { runtime, fake } = setup(lowConfirmation)
    await runtime.runDsl('x', ELICIT)

    expect(await runtime.respond({ type: 'approval' })).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
    expect(fake.cancel).toHaveBeenCalledTimes(1)
    expect(fake.resumePending).not.toHaveBeenCalled()
  })

  it('forgets the elicitation on cancel', async () => {
    const { runtime, fake } = setup(lowConfirmation)
    await runtime.runDsl('x', ELICIT)
    await runtime.cancel()

    expect(
      await runtime.resolveElicitation({
        action: 'accept',
        content: { approve: true },
      }),
    ).toMatchObject({
      status: 'blocked',
      error: { code: 'no_pending_approval' },
    })
    expect(fake.resumePending).not.toHaveBeenCalled()
  })

  it('never resumes an interaction the core is no longer paused on', async () => {
    const { runtime, fake } = setup(lowConfirmation)
    await runtime.runDsl('x', ELICIT)
    fake.setPending({ ...lowConfirmation, id: 'approval_other' })

    expect(
      await runtime.resolveElicitation({
        action: 'accept',
        content: { approve: true },
      }),
    ).toMatchObject({
      status: 'blocked',
      error: { code: 'no_pending_approval' },
    })
    expect(fake.resumePending).not.toHaveBeenCalled()
  })
})

describe('approval routing', () => {
  const NOW = Date.parse('2026-12-14T10:00:00.000Z')

  function lockAction(owners: string[]): ApprovalSubjectAction {
    return {
      deviceId: 'lock_entrance',
      deviceName: 'Front Door',
      deviceType: 'lock',
      room: 'entrance',
      owners,
      operation: 'invoke_action',
      name: 'unlock',
    }
  }

  function confirmation(
    requirement: Partial<ApprovalRequirement> = {},
  ): UserInteraction {
    return {
      id: 'approval_1',
      type: 'confirmation',
      message: 'Unlock Front Door?',
      approval: {
        level: 'client_elicitation',
        subject: { kind: 'actions', actions: [lockAction(['alice'])] },
        ...requirement,
      },
    }
  }

  const question: UserInteraction = {
    id: 'ask_1',
    type: 'text_input',
    message: 'Which code?',
    approval: {
      level: 'out_of_band_code',
      subject: {
        kind: 'question',
        key: 'code',
        type: 'text_input',
        message: 'Which code?',
      },
    },
  }

  /** A channel that reaches people: it supports a request with approvers. */
  function peopleChannel(
    name: string,
    level: AssuranceLevel,
    checks: ApprovalCheck[] = [],
  ) {
    const request = vi.fn(async (req: ApprovalRequest) => ({
      requestId: req.requestId,
      channel: name,
      method: 'code' as const,
      expiresAt: NOW + 300_000,
    }))
    const queue = [...checks]
    const channel: HumanApprovalChannel = {
      name,
      level,
      answerPath: 'relayed',
      supports: req => (req.approvers ?? []).length > 0,
      request,
      check: async () => queue.shift() ?? { status: 'pending' },
      release: () => {},
    }
    return { channel, request }
  }

  function setup(
    interaction: UserInteraction,
    channels: HumanApprovalChannel[],
    options: {
      defaultApprovers?: string[]
      takeAdjustments?: (programId: string) => Adjustment[]
      executed?: ExecutedStatementSummary[]
    } = {},
  ) {
    const fake = fakeClient(null)
    fake.runDsl.mockImplementation(async () => {
      fake.setPending(interaction)
      fake.session.history = options.executed ?? []
      return runResult({
        status: 'awaiting_interaction',
        interaction,
        executed: options.executed ?? [],
      })
    })
    fake.cancel.mockImplementation(async () => {
      fake.setPending(null)
      fake.session.programId = 'prog_2'
      return runResult()
    })
    fake.resumePending.mockImplementation(async answer => {
      fake.setPending(null)
      const denied = 'confirmed' in answer && answer.confirmed === false
      return runResult({
        status: denied ? 'error' : 'success',
        executed: options.executed ?? [],
        ...(denied
          ? { errors: [{ code: 'blocked', message: 'Blocked' }] }
          : {}),
      })
    })
    const runtime = createGuardedRuntime(fake.client, {
      approval: {
        channels,
        now: () => NOW,
        ...(options.defaultApprovers !== undefined
          ? { defaultApprovers: options.defaultApprovers }
          : {}),
      },
      ...(options.takeAdjustments !== undefined
        ? { takeAdjustments: options.takeAdjustments }
        : {}),
    })
    return { fake, runtime }
  }

  it('gives the channel the approvers it resolved', async () => {
    const a = peopleChannel('phone', 'out_of_band_code')
    const { runtime } = setup(
      confirmation({
        subject: { kind: 'actions', actions: [lockAction([])] },
      }),
      [a.channel],
      { defaultApprovers: ['carol'] },
    )

    await runtime.runDsl('x')

    expect(a.request.mock.calls[0]?.[0].approvers).toEqual(['carol'])
  })

  it('passes the approvers of the route as is', async () => {
    const a = peopleChannel('phone', 'out_of_band_code')
    const { runtime } = setup(
      confirmation({ route: { approvers: ['bob', 'dave'] } }),
      [a.channel],
      { defaultApprovers: ['carol'] },
    )

    await runtime.runDsl('x')

    expect(a.request.mock.calls[0]?.[0].approvers).toEqual(['bob', 'dave'])
  })

  it('refuses a question nobody is designated for when channels reach people', async () => {
    const a = peopleChannel('phone', 'out_of_band_code')
    const { runtime, fake } = setup(question, [a.channel])

    const result = await runtime.runDsl('x')

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
    expect(a.request).not.toHaveBeenCalled()
    expect(fake.cancel).toHaveBeenCalledTimes(1)
  })

  it('never sends a question to a plugin channel', async () => {
    const a = peopleChannel('phone', 'out_of_band_code')
    a.channel.supports = () => true
    const low: UserInteraction = {
      ...question,
      approval: { ...question.approval!, level: 'client_elicitation' },
    }
    const { runtime, fake } = setup(low, [a.channel], {
      defaultApprovers: ['carol'],
    })

    const refused = await runtime.runDsl('x')
    expect(refused).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
    expect(fake.cancel).toHaveBeenCalledTimes(1)

    const elicited = await runtime.runDsl('x', { elicitation: true })
    expect(elicited.status).toBe('needs_elicitation')
    expect(a.request).not.toHaveBeenCalled()
  })

  it('counts elicitations against the approval request limit', async () => {
    const { runtime } = setup(confirmation(), [])

    for (let i = 0; i < 6; i++) {
      const elicited = await runtime.runDsl('x', { elicitation: true })
      expect(elicited.status).toBe('needs_elicitation')
      await runtime.cancel()
    }

    expect(await runtime.runDsl('x', { elicitation: true })).toStrictEqual({
      status: 'failed',
      error: {
        code: 'approval_unavailable',
        message:
          'Too many approval requests: approvals are paused for a few minutes.',
      },
    })
  })

  it('keeps the order of the channels for equal levels', async () => {
    const first = peopleChannel('first', 'out_of_band_code')
    const second = peopleChannel('second', 'out_of_band_code')
    const { runtime } = setup(confirmation(), [first.channel, second.channel])

    const result = await runtime.runDsl('x')

    expect(result).toMatchObject({ approval: { channel: 'first' } })
    expect(second.request).not.toHaveBeenCalled()
  })

  it('only uses the channels named by the route', async () => {
    const strong = peopleChannel('signature', 'device_signature')
    const named = peopleChannel('homeassistant', 'out_of_band_code')
    const { runtime } = setup(
      confirmation({ route: { channels: ['homeassistant'] } }),
      [strong.channel, named.channel],
    )

    const result = await runtime.runDsl('x')

    expect(result).toMatchObject({ approval: { channel: 'homeassistant' } })
    expect(strong.request).not.toHaveBeenCalled()
  })

  it('never elicits when the route leaves elicitation out', async () => {
    const { runtime } = setup(
      confirmation({ route: { channels: ['homeassistant'] } }),
      [],
    )

    const result = await runtime.runDsl('x', { elicitation: true })

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'approval_unavailable' },
    })
  })

  it('only elicits when the route names elicitation alone', async () => {
    const a = peopleChannel('phone', 'out_of_band_code')
    const { runtime } = setup(
      confirmation({ route: { channels: ['elicitation'] } }),
      [a.channel],
    )

    const result = await runtime.runDsl('x', { elicitation: true })

    expect(result.status).toBe('needs_elicitation')
    expect(a.request).not.toHaveBeenCalled()
  })

  it('reports the rule that required the approval', async () => {
    const a = peopleChannel('phone', 'out_of_band_code', [
      { status: 'approved' },
    ])
    const { runtime } = setup(confirmation({ rule: 'rule:locks' }), [a.channel])
    await runtime.runDsl('x')

    const result = await runtime.respond({ type: 'approval', code: '111111' })

    expect(result).toMatchObject({
      status: 'completed',
      approval: { channel: 'phone', rule: 'rule:locks' },
    })
  })

  it('reports no rule when the requirement names none', async () => {
    const a = peopleChannel('phone', 'out_of_band_code', [
      { status: 'approved' },
    ])
    const { runtime } = setup(confirmation(), [a.channel])
    await runtime.runDsl('x')

    const result = await runtime.respond({ type: 'approval', code: '111111' })

    expect(result).toMatchObject({ status: 'completed' })
    expect((result as { approval: object }).approval).not.toHaveProperty('rule')
  })

  it('reports the rule of an elicited approval', async () => {
    const { runtime } = setup(confirmation({ rule: 'rule:locks' }), [])
    await runtime.runDsl('x', { elicitation: true })

    const result = await runtime.resolveElicitation({
      action: 'accept',
      content: { approve: true },
    })

    expect(result).toMatchObject({
      status: 'completed',
      approval: { method: 'elicitation', rule: 'rule:locks' },
    })
  })

  describe('adjustments', () => {
    const clamp: Adjustment = {
      deviceId: 'thermostat_1',
      property: 'temperature',
      requested: 30,
      applied: 22,
      rule: 'rule:night-cap',
    }
    const written: ExecutedStatementSummary[] = [
      {
        statement,
        resolvedDevices: [],
        changes: [
          {
            deviceId: 'thermostat_1',
            property: 'temperature',
            oldValue: 19,
            newValue: 22,
          },
        ],
      },
    ]

    it('reports a rewrite and the approval on the completed result', async () => {
      const a = peopleChannel('phone', 'out_of_band_code', [
        { status: 'approved' },
      ])
      const takeAdjustments = vi.fn(() => [clamp])
      const { runtime } = setup(confirmation(), [a.channel], {
        takeAdjustments,
        executed: written,
      })
      await runtime.runDsl('x')

      const result = await runtime.respond({
        type: 'approval',
        code: '111111',
      })

      expect(result).toMatchObject({
        status: 'completed',
        adjustments: [clamp],
        approval: { status: 'approved', channel: 'phone' },
      })
    })

    it('reports a rewrite written before a denied approval', async () => {
      const a = peopleChannel('phone', 'out_of_band_code', [
        { status: 'denied' },
      ])
      const takeAdjustments = vi.fn(() => [clamp])
      const { runtime } = setup(confirmation(), [a.channel], {
        takeAdjustments,
        executed: written,
      })
      await runtime.runDsl('x')

      const result = await runtime.respond({ type: 'approval' })

      expect(takeAdjustments).toHaveBeenCalledWith('prog_1')
      expect(result).toEqual({
        status: 'failed',
        error: {
          code: 'approval_denied',
          message: 'The user denied the action.',
        },
        adjustments: [clamp],
      })
    })

    it('reports a rewrite written before an approval no channel can carry', async () => {
      const takeAdjustments = vi.fn(() => [clamp])
      const { runtime } = setup(confirmation(), [], {
        takeAdjustments,
        executed: written,
      })

      const result = await runtime.runDsl('x')

      expect(takeAdjustments).toHaveBeenCalledWith('prog_1')
      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'approval_unavailable' },
        adjustments: [clamp],
      })
    })

    it('drops a rewrite that was not written', async () => {
      const takeAdjustments = vi.fn(() => [{ ...clamp, applied: 18 }])
      const { runtime } = setup(confirmation(), [], {
        takeAdjustments,
        executed: written,
      })

      const result = await runtime.runDsl('x')

      expect(result).toMatchObject({ status: 'failed' })
      expect(result).not.toHaveProperty('adjustments')
    })
  })
})
