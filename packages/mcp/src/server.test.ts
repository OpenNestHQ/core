import { describe, expect, it } from 'vitest'
import {
  InMemoryTransport,
  LATEST_PROTOCOL_VERSION,
} from '@modelcontextprotocol/server'
import type { JSONRPCMessage } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import type { ResumeAnswer } from '@opennest/sdk'
import type { RunResult, Session, UserInteraction } from '@opennest/sdk'
import { createOpenNestServer } from './server.js'
import type { OpenNestServerOptions } from './server.js'

const REFERENCE = '# HomeDSL reference\n@all(light[living_room])'

const OK: RunResult = {
  status: 'success',
  executed: [],
  errors: [],
  interaction: null,
} as unknown as RunResult

function stubClient(
  runDsl: (dsl: string) => Promise<RunResult> = async () => OK,
  buildPrompt: () => string = () => REFERENCE,
): OpenNestServerOptions['client'] {
  return {
    runDsl,
    analyze: () => ({ parseErrors: [], validationErrors: [] }),
    resumePending: async () => OK,
    getPendingInteraction: () => null,
    cancel: async () => OK,
    getSuggestions: () => [],
    answerSuggestion: async () => OK,
    dismissSuggestion: () => false,
    getSession: () =>
      ({
        programId: 'p',
        variables: {},
        argVariables: {},
        it: null,
        history: [],
        cursor: 0,
        resolvedIds: {},
        variableResolvedIds: {},
        variableModifiers: {},
        pendingInteraction: null,
      }) as unknown as Session,
    buildPrompt,
  } as unknown as OpenNestServerOptions['client']
}

// Untyped JSON-RPC payloads: the test client is deliberately minimal.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rpc = any

const DEVICES = [
  { id: 'tv_living_room', type: 'tv', room: 'living_room', name: 'TV' },
]

// Minimal JSON-RPC client: the library is server-only.
async function connect(
  options: OpenNestServerOptions,
  client: {
    capabilities?: object
    // Answers a request the server sends to the client.
    onServerRequest?: (request: Rpc) => object
  } = {},
) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const server = createOpenNestServer(options)
  await server.connect(serverSide)
  const pending = new Map<number, (message: Rpc) => void>()
  clientSide.onmessage = (message: JSONRPCMessage) => {
    const rpc = message as Rpc
    if (rpc.method !== undefined && rpc.id !== undefined) {
      const result = client.onServerRequest?.(rpc)
      void clientSide.send(
        result === undefined
          ? {
              jsonrpc: '2.0',
              id: rpc.id,
              error: { code: -32601, message: 'unsupported' },
            }
          : { jsonrpc: '2.0', id: rpc.id, result },
      )
      return
    }
    const id = (message as { id?: number }).id
    if (id !== undefined) pending.get(id)?.(message)
  }
  await clientSide.start()
  let nextId = 1
  const request = (method: string, params: object = {}) =>
    new Promise<Rpc>(resolve => {
      const id = nextId++
      pending.set(id, resolve)
      void clientSide.send({ jsonrpc: '2.0', id, method, params })
    })
  const init = await request('initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: client.capabilities ?? {},
    clientInfo: { name: 'test', version: '0' },
  })
  await clientSide.send({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  })
  return {
    init: init.result,
    request,
    close: async () => {
      await clientSide.close()
      await server.close()
    },
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

describe('createOpenNestServer', () => {
  it('lists exactly the five tools with input schemas and annotations', async () => {
    const c = await connect({ client: stubClient(), devices: DEVICES })
    const { result } = await c.request('tools/list')
    expect(result.tools.map((t: Rpc) => t.name)).toEqual([
      'run_dsl',
      'respond',
      'answer_suggestion',
      'cancel',
      'get_session',
    ])
    for (const tool of result.tools) {
      expect(tool.inputSchema.type).toBe('object')
    }
    const byName = Object.fromEntries(result.tools.map((t: Rpc) => [t.name, t]))
    expect(byName.get_session.annotations.readOnlyHint).toBe(true)
    expect(byName.cancel.annotations.idempotentHint).toBe(true)
    expect(byName.run_dsl.annotations.destructiveHint).toBe(true)
    for (const name of ['run_dsl', 'respond', 'answer_suggestion']) {
      expect(byName[name].description).toContain(
        'A push approval may wait up to 20 s inline',
      )
    }
    await c.close()
  })

  it('advertises the reference in instructions and calls buildPrompt once', async () => {
    let calls = 0
    const c = await connect({
      client: stubClient(undefined, () => {
        calls++
        return REFERENCE
      }),
      devices: DEVICES,
    })
    expect(c.init.instructions).toContain(REFERENCE)
    await c.request('resources/read', { uri: 'opennest://dsl-reference' })
    expect(calls).toBe(1)
    await c.close()
  })

  it('serves both resources', async () => {
    const c = await connect({ client: stubClient(), devices: DEVICES })
    const ref = await c.request('resources/read', {
      uri: 'opennest://dsl-reference',
    })
    expect(ref.result.contents[0].text).toBe(REFERENCE)
    const dev = await c.request('resources/read', {
      uri: 'opennest://devices',
    })
    expect(JSON.parse(dev.result.contents[0].text)).toEqual(DEVICES)
    await c.close()
  })

  it('round-trips run_dsl as structuredContent without interactionId, never isError', async () => {
    const c = await connect({ client: stubClient(), devices: DEVICES })
    const calls = [
      await c.request('tools/call', {
        name: 'run_dsl',
        arguments: { dsl: 'light[living_room].power = on' },
      }),
      await c.request('tools/call', {
        name: 'run_dsl',
        arguments: { dsl: 'light[living_room].power = on', dryRun: true },
      }),
      await c.request('tools/call', { name: 'get_session', arguments: {} }),
      await c.request('tools/call', {
        name: 'respond',
        arguments: { response: { type: 'confirmation', confirmed: true } },
      }),
    ]
    expect(calls[0].result.structuredContent.status).toBe('completed')
    expect(calls[1].result.structuredContent).toEqual({ status: 'completed' })
    expect(calls[2].result.structuredContent.session).toBeDefined()
    expect(calls[3].result.structuredContent.status).toBe('blocked')
    for (const call of calls) {
      expect(call.result.isError).toBeUndefined()
      expect(JSON.parse(call.result.content[0].text)).toEqual(
        call.result.structuredContent,
      )
    }
    expect(JSON.stringify(calls)).not.toContain('interactionId')
    await c.close()
  })

  it.each([
    [
      5_000,
      'A push approval may wait up to 5 s inline (other tools wait meanwhile).',
    ],
    [
      1_500,
      'A push approval may wait up to 2 s inline (other tools wait meanwhile).',
    ],
    [0, 'A push approval is checked without waiting inline.'],
    [
      600_000,
      'A push approval may wait up to 60 s inline (other tools wait meanwhile).',
    ],
  ])(
    'describes the configured inline wait of %i ms',
    async (inlineWaitMs, note) => {
      const c = await connect({
        client: stubClient(),
        devices: DEVICES,
        approval: { channels: [], inlineWaitMs },
      })
      const { result } = await c.request('tools/list')
      for (const tool of result.tools.filter((t: Rpc) =>
        ['run_dsl', 'respond', 'answer_suggestion'].includes(t.name),
      )) {
        expect(tool.description).toContain(note)
      }
      await c.close()
    },
  )

  it('describes the approval answer and the inline push wait', async () => {
    const c = await connect({ client: stubClient(), devices: DEVICES })
    const { result } = await c.request('tools/list')
    const byName = Object.fromEntries(result.tools.map((t: Rpc) => [t.name, t]))
    const wait =
      'A push approval may wait up to 20 s inline (other tools wait meanwhile).'
    expect(byName.respond.description).toBe(
      'Answer the pending interaction of a `waiting_for_user` result, or pass the user\'s approval code for a `waiting_for_approval` result ({ "type": "approval", "code" }). The `type` must match; no id is needed. ' +
        wait,
    )
    expect(byName.run_dsl.description).toContain(wait)
    await c.close()
  })

  it('passes the approval options to the runtime', async () => {
    const interaction: UserInteraction = {
      id: 'approval_1',
      type: 'confirmation',
      message: 'Unlock?',
      approval: {
        level: 'out_of_band_code',
        subject: {
          kind: 'actions',
          actions: [
            {
              deviceId: 'lock_1',
              deviceName: 'Lock',
              deviceType: 'lock',
              room: 'entrance',
              owners: [],
              operation: 'set_property',
              name: 'locked',
              value: 'off',
            },
          ],
        },
      },
    }
    let paused = false
    const client = stubClient(async () => {
      paused = true
      return { ...OK, status: 'awaiting_interaction', interaction }
    })
    client.getPendingInteraction = () => (paused ? interaction : null)
    const codes: (string | undefined)[] = []
    const approvers: (string[] | undefined)[] = []
    const c = await connect({
      client,
      devices: DEVICES,
      approval: {
        defaultApprovers: ['alice'],
        channels: [
          {
            name: 'fake',
            level: 'out_of_band_code',
            answerPath: 'relayed',
            supports: () => true,
            request: async request => {
              approvers.push(request.approvers)
              return {
                requestId: request.requestId,
                channel: 'fake',
                method: 'code',
                expiresAt: Date.now() + 300_000,
              }
            },
            check: async (_ticket, { code }) => {
              codes.push(code)
              return { status: 'pending' }
            },
            release: () => {},
          },
        ],
      },
    })
    const run = await c.request('tools/call', {
      name: 'run_dsl',
      arguments: { dsl: 'lock[entrance].locked = off' },
    })
    expect(run.result.structuredContent.status).toBe('waiting_for_approval')
    expect(approvers).toEqual([['alice']])
    for (const response of [
      { type: 'approval', code: '012345' },
      { type: 'approval' },
    ]) {
      const check = await c.request('tools/call', {
        name: 'respond',
        arguments: { response },
      })
      expect(check.result.structuredContent.status).toBe('waiting_for_approval')
    }
    expect(codes).toEqual(['012345', undefined])

    // A malformed code is rejected by the schema, without being echoed.
    const bad = await c.request('tools/call', {
      name: 'respond',
      arguments: { response: { type: 'approval', code: '98765x' } },
    })
    expect(JSON.stringify(bad)).not.toContain('98765x')
    expect(codes).toHaveLength(2)
    await c.close()
  })

  it('serializes tool calls (second starts only after first resolves)', async () => {
    const events: string[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let n = 0
    const client = stubClient(async dsl => {
      events.push(`start:${dsl}`)
      if (n++ === 0) await gate
      events.push(`end:${dsl}`)
      return OK
    })
    const c = await connect({ client, devices: DEVICES })
    const first = c.request('tools/call', {
      name: 'run_dsl',
      arguments: { dsl: 'a' },
    })
    const second = c.request('tools/call', {
      name: 'run_dsl',
      arguments: { dsl: 'b' },
    })
    await tick()
    expect(events).toEqual(['start:a'])
    release()
    const [r1, r2] = await Promise.all([first, second])
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b'])
    expect(r1.result.structuredContent.status).toBe('completed')
    expect(r2.result.structuredContent.status).toBe('completed')
    await c.close()
  })

  it('keeps serving after a handler throws', async () => {
    let n = 0
    const client = stubClient()
    client.getSession = () => {
      if (n++ === 0) throw new Error('boom')
      return stubClient().getSession()
    }
    const c = await connect({ client, devices: DEVICES })
    const a = await c.request('tools/call', {
      name: 'get_session',
      arguments: {},
    })
    expect(a.result.structuredContent.error.code).toBe('core_error')
    const b = await c.request('tools/call', {
      name: 'get_session',
      arguments: {},
    })
    expect(b.result.structuredContent.status).toBe('completed')
    await c.close()
  })
})

const LOW_APPROVAL: UserInteraction = {
  id: 'approval_low',
  type: 'confirmation',
  message: 'Turn on Bedroom Light?',
  approval: {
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
  },
}

const APPROVAL_FORM = {
  message: 'Bedroom Light (light in bedroom): set power to "on"',
  requestedSchema: {
    type: 'object',
    properties: { approve: { type: 'boolean', title: 'Approve' } },
    required: ['approve'],
  },
}

/** A client whose program pauses once on a `client_elicitation` approval. */
function pausingClient() {
  let paused: UserInteraction | null = null
  const answers: ResumeAnswer[] = []
  let runs = 0
  const client = stubClient(async () => {
    runs++
    paused = LOW_APPROVAL
    return { ...OK, status: 'awaiting_interaction', interaction: LOW_APPROVAL }
  })
  client.getPendingInteraction = () => paused
  client.resumePending = async answer => {
    answers.push(answer)
    paused = null
    return OK
  }
  client.cancel = async () => {
    paused = null
    return OK
  }
  return { client, answers, runs: () => runs }
}

describe('elicitation', () => {
  it('asks a 2025-era client through elicitation/create', async () => {
    const { client, answers } = pausingClient()
    const asked: Rpc[] = []
    const c = await connect(
      { client, devices: DEVICES },
      {
        capabilities: { elicitation: {} },
        onServerRequest: request => {
          asked.push(request)
          return { action: 'accept', content: { approve: true } }
        },
      },
    )

    const run = await c.request('tools/call', {
      name: 'run_dsl',
      arguments: { dsl: 'light[bedroom].power = on' },
    })

    expect(asked).toHaveLength(1)
    expect(asked[0].method).toBe('elicitation/create')
    expect(asked[0].params).toMatchObject({ mode: 'form', ...APPROVAL_FORM })
    expect(answers).toEqual([{ type: 'confirmation', confirmed: true }])
    expect(run.result.structuredContent).toMatchObject({ status: 'completed' })
    expect(JSON.stringify(run)).not.toContain('needs_elicitation')
    await c.close()
  })

  it('treats a declined elicitation as a denial', async () => {
    const { client, answers } = pausingClient()
    const c = await connect(
      { client, devices: DEVICES },
      {
        capabilities: { elicitation: {} },
        onServerRequest: () => ({ action: 'decline' }),
      },
    )

    const run = await c.request('tools/call', {
      name: 'run_dsl',
      arguments: { dsl: 'light[bedroom].power = on' },
    })

    expect(answers).toEqual([{ type: 'confirmation', confirmed: false }])
    expect(run.result.structuredContent).toMatchObject({
      status: 'failed',
      error: { code: 'approval_denied' },
    })
    await c.close()
  })

  it('never elicits a client that did not declare elicitation', async () => {
    const { client, answers } = pausingClient()
    const asked: Rpc[] = []
    const c = await connect(
      { client, devices: DEVICES },
      {
        onServerRequest: request => {
          asked.push(request)
          return { action: 'accept', content: { approve: true } }
        },
      },
    )

    const run = await c.request('tools/call', {
      name: 'run_dsl',
      arguments: { dsl: 'light[bedroom].power = on' },
    })

    expect(asked).toEqual([])
    expect(answers).toEqual([])
    expect(run.result.structuredContent).toMatchObject({
      error: { code: 'approval_unavailable' },
    })
    await c.close()
  })

  it('never elicits a client that only declared URL mode', async () => {
    const { client } = pausingClient()
    const asked: Rpc[] = []
    const c = await connect(
      { client, devices: DEVICES },
      {
        capabilities: { elicitation: { url: {} } },
        onServerRequest: request => {
          asked.push(request)
          return { action: 'accept', content: { approve: true } }
        },
      },
    )

    const run = await c.request('tools/call', {
      name: 'run_dsl',
      arguments: { dsl: 'light[bedroom].power = on' },
    })

    expect(asked).toEqual([])
    expect(run.result.structuredContent).toMatchObject({
      error: { code: 'approval_unavailable' },
    })
    await c.close()
  })

  it('denies when the elicitation request fails', async () => {
    const { client, answers } = pausingClient()
    const c = await connect(
      { client, devices: DEVICES },
      { capabilities: { elicitation: {} } },
    )

    const run = await c.request('tools/call', {
      name: 'run_dsl',
      arguments: { dsl: 'light[bedroom].power = on' },
    })

    expect(answers).toEqual([{ type: 'confirmation', confirmed: false }])
    expect(run.result.structuredContent).toMatchObject({
      error: { code: 'approval_denied' },
    })
    await c.close()
  })

  describe('2026-07-28', () => {
    const MODERN = '2026-07-28'

    async function connectModern(options: OpenNestServerOptions) {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      const handle = serveStdio(() => createOpenNestServer(options), {
        transport: serverSide,
      })
      const pending = new Map<number, (message: Rpc) => void>()
      clientSide.onmessage = (message: JSONRPCMessage) => {
        const id = (message as { id?: number }).id
        if (id !== undefined) pending.get(id)?.(message)
      }
      await clientSide.start()
      let nextId = 1
      const call = (params: object, capabilities: object) =>
        new Promise<Rpc>(resolve => {
          const id = nextId++
          pending.set(id, resolve)
          void clientSide.send({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: {
              ...params,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': MODERN,
                'io.modelcontextprotocol/clientCapabilities': capabilities,
                'io.modelcontextprotocol/clientInfo': {
                  name: 'test',
                  version: '0',
                },
              },
            },
          })
        })
      return {
        call,
        close: async () => {
          await clientSide.close()
          await handle.close()
        },
      }
    }

    const RUN = {
      name: 'run_dsl',
      arguments: { dsl: 'light[bedroom].power = on' },
    }

    it('round-trips the approval through input_required', async () => {
      const { client, answers, runs } = pausingClient()
      const c = await connectModern({ client, devices: DEVICES })

      const first = await c.call(RUN, { elicitation: {} })
      expect(first.result.resultType).toBe('input_required')
      const request = first.result.inputRequests.opennest_approval
      expect(request).toMatchObject({
        method: 'elicitation/create',
        params: APPROVAL_FORM,
      })
      expect(JSON.stringify(first)).not.toContain('needs_elicitation')
      expect(answers).toEqual([])

      const retry = await c.call(
        {
          ...RUN,
          inputResponses: {
            opennest_approval: { action: 'accept', content: { approve: true } },
          },
          ...(first.result.requestState !== undefined
            ? { requestState: first.result.requestState }
            : {}),
        },
        { elicitation: {} },
      )

      expect(answers).toEqual([{ type: 'confirmation', confirmed: true }])
      expect(runs()).toBe(1)
      expect(retry.result.structuredContent).toMatchObject({
        status: 'completed',
      })
      await c.close()
    })

    it('denies a declined retry', async () => {
      const { client, answers } = pausingClient()
      const c = await connectModern({ client, devices: DEVICES })

      const first = await c.call(RUN, { elicitation: {} })
      const retry = await c.call(
        {
          ...RUN,
          inputResponses: { opennest_approval: { action: 'decline' } },
          ...(first.result.requestState !== undefined
            ? { requestState: first.result.requestState }
            : {}),
        },
        { elicitation: {} },
      )

      expect(answers).toEqual([{ type: 'confirmation', confirmed: false }])
      expect(retry.result.structuredContent).toMatchObject({
        error: { code: 'approval_denied' },
      })
      await c.close()
    })

    it('does not re-run the tool when the retry finds nothing pending', async () => {
      const { client, answers, runs } = pausingClient()
      const c = await connectModern({ client, devices: DEVICES })

      const first = await c.call(RUN, { elicitation: {} })
      await c.call({ name: 'cancel', arguments: {} }, {})
      const retry = await c.call(
        {
          ...RUN,
          inputResponses: {
            opennest_approval: { action: 'accept', content: { approve: true } },
          },
          ...(first.result.requestState !== undefined
            ? { requestState: first.result.requestState }
            : {}),
        },
        { elicitation: {} },
      )

      expect(answers).toEqual([])
      expect(runs()).toBe(1)
      expect(retry.result.structuredContent).toMatchObject({
        status: 'blocked',
        error: { code: 'no_pending_approval' },
      })
      await c.close()
    })

    it('ignores an answer for another request', async () => {
      const { client, answers } = pausingClient()
      const c = await connectModern({ client, devices: DEVICES })

      await c.call(RUN, { elicitation: {} })
      // No state from the server: not the retry of the elicited call.
      const forged = await c.call(
        {
          name: 'respond',
          arguments: { response: { type: 'confirmation', confirmed: true } },
          inputResponses: {
            opennest_approval: { action: 'accept', content: { approve: true } },
          },
        },
        { elicitation: {} },
      )

      expect(answers).toEqual([])
      expect(forged.result.structuredContent).toMatchObject({
        status: 'failed',
        error: { code: 'approval_required' },
      })
      await c.close()
    })

    it('does not elicit without the per-request capability', async () => {
      const { client, answers } = pausingClient()
      const c = await connectModern({ client, devices: DEVICES })

      const run = await c.call(RUN, {})

      expect(answers).toEqual([])
      expect(run.result.structuredContent).toMatchObject({
        error: { code: 'approval_unavailable' },
      })
      await c.close()
    })
  })
})
