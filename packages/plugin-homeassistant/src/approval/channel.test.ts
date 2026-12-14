import { describe, it, expect, vi, afterEach } from 'vitest'
import type { InventoryYaml } from '@opennest/devices'
import type { ApprovalRequest, ApprovalTicket } from '@opennest/lang-core'
import { HAWebSocketClient } from '../ha/ws.js'
import type { HAIncomingMessage } from '../ha/ws.js'
import {
  createHAActionSource,
  createHomeAssistantChannel,
  homeAssistantApprovalChannel,
} from './channel.js'
import type { HAActionSource } from './channel.js'
import type { HomeAssistantApprovalConfig } from './config.js'

const HA_URL = 'http://ha.local:8123'
const TOKEN = 'test-token-123'
const NOW = 1_000_000

interface Post {
  url: string
  init: RequestInit
  body: { title?: string; message: string; data?: { tag?: string } }
}

/** Stubs `fetch` and records every call. */
function stubFetch(
  respond: (url: string) => Response = () => new Response('[]'),
): Post[] {
  const posts: Post[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      posts.push({ url, init, body: JSON.parse(String(init.body)) })
      return respond(url)
    }),
  )
  return posts
}

const TEXT = 'Front door (lock in entrance): run unlock()'

/** A request to the given approvers, with the subject already rendered. */
function approvalRequest(
  approvers: string[] | null = ['alice'],
  requestId = 'req-1',
  text = TEXT,
): ApprovalRequest {
  return {
    requestId,
    interactionId: 'int-1',
    requirement: {
      level: 'out_of_band_code',
      subject: {
        kind: 'actions',
        actions: [
          {
            deviceId: 'front_door',
            deviceName: 'Front door',
            deviceType: 'lock',
            room: 'entrance',
            owners: ['carol'],
            operation: 'invoke_action',
            name: 'unlock',
          },
        ],
      },
    },
    text,
    ...(approvers === null ? {} : { approvers }),
  }
}

const QUESTION: ApprovalRequest = {
  requestId: 'req-1',
  interactionId: 'int-1',
  requirement: {
    level: 'out_of_band_code',
    subject: {
      kind: 'question',
      key: 'duration',
      type: 'text_input',
      message: 'How long?',
    },
  },
  text: 'Answer to "How long?"',
  approvers: ['bob'],
}

function makeChannel(
  config: Partial<HomeAssistantApprovalConfig> = {},
  options: {
    url?: string
    now?: () => number
    sendTimeoutMs?: number
    actions?: HAActionSource
  } = {},
) {
  return createHomeAssistantChannel({
    url: HA_URL,
    token: TOKEN,
    now: () => NOW,
    ...options,
    config: {
      approvers: {
        alice: 'notify.mobile_app_alice',
        bob: 'notify.mobile_app_bob',
      },
      codeTtlSeconds: 300,
      mode: 'code',
      ...config,
    },
  })
}

function codeIn(post: Post | undefined): string {
  const code = /Code: (\d{6}) /.exec(post?.body.message ?? '')?.[1]
  if (code === undefined) throw new Error('no code in the posted message')
  return code
}

function targets(posts: Post[]): string[] {
  return posts.map(post => post.url.split('/').at(-1) ?? '').sort()
}

/** The error a promise rejects with, or `undefined` when it resolves. */
function rejectionOf(promise: Promise<unknown>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (reason: Error) => reason,
  )
}

/** A response whose body records, or fails, its cancellation. */
function responseWithBody(status: number, cancel: () => Promise<void>) {
  return new Response(new ReadableStream({ cancel }), { status })
}

/** Like `fetch` against a server that never answers: only the signal ends it. */
function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason))
  })
}

/** The ticket `request` would have returned, for requests that were rejected. */
const TICKET: ApprovalTicket = {
  requestId: 'req-1',
  channel: 'homeassistant',
  method: 'code',
  expiresAt: NOW + 300_000,
}

describe('createHomeAssistantChannel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('is an out-of-band code channel', () => {
    const channel = makeChannel()

    expect(channel.name).toBe('homeassistant')
    expect(channel.level).toBe('out_of_band_code')
  })

  it('is answered through the caller in code mode', () => {
    expect(makeChannel({ mode: 'code' }).answerPath).toBe('relayed')
  })

  it('strips every trailing slash from the url', async () => {
    const posts = stubFetch()
    const channel = makeChannel({}, { url: `${HA_URL}///` })

    await channel.request(approvalRequest(['alice']))

    expect(posts[0]?.url).toBe(`${HA_URL}/api/services/notify/mobile_app_alice`)
  })

  it("sends the subject and code to the approver's service", async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    const ticket = await channel.request(approvalRequest(['alice']))

    expect(ticket).toEqual(TICKET)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.url).toBe(`${HA_URL}/api/services/notify/mobile_app_alice`)
    expect(posts[0]?.init.method).toBe('POST')
    expect(posts[0]?.init.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    })
    expect(posts[0]?.body.title).toBe('OpenNest approval')
    expect(posts[0]?.body.message).toMatch(
      /^Front door \(lock in entrance\): run unlock\(\)\nCode: \d{6} \(expires in 5 min\)$/,
    )
  })

  it('notification message is request.text', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const text = 'Garage door (garage_door in entrance): run open()\nany text'

    await channel.request(approvalRequest(['alice'], 'req-1', text))

    const code = codeIn(posts[0])
    expect(posts[0]?.body.message).toBe(
      `${text}\nCode: ${code} (expires in 5 min)`,
    )
  })

  it('routes to the given approvers', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    // The device in the subject is owned by carol: only `approvers` counts.
    const request = approvalRequest(['alice', 'bob'])

    expect(channel.supports(request)).toBe(true)
    await channel.request(request)

    expect(targets(posts)).toEqual(['mobile_app_alice', 'mobile_app_bob'])
    expect(codeIn(posts[0])).toBe(codeIn(posts[1]))
  })

  it('posts once to a service shared by several approvers', async () => {
    const posts = stubFetch()
    const channel = makeChannel({
      approvers: { alice: 'notify.family', bob: 'notify.family' },
    })

    await channel.request(approvalRequest(['alice', 'bob']))

    expect(targets(posts)).toEqual(['family'])
  })

  it('skips unknown approvers', async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    await channel.request(approvalRequest(['carol', 'alice']))

    expect(targets(posts)).toEqual(['mobile_app_alice'])
  })

  it('declines approvers that all lack a service', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const request = approvalRequest(['carol', 'constructor', '__proto__'])

    expect(channel.supports(request)).toBe(false)
    await expect(channel.request(request)).rejects.toThrow()
    expect(posts).toEqual([])
  })

  it('no approvers is not supported', async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    for (const request of [approvalRequest([]), approvalRequest(null)]) {
      expect(channel.supports(request)).toBe(false)
      await expect(channel.request(request)).rejects.toThrow(
        'No Home Assistant notify target for this approval',
      )
    }
    expect(posts).toEqual([])
  })

  it('declines everything without configured approvers', () => {
    const channel = makeChannel({ approvers: {} })

    expect(channel.supports(approvalRequest(['alice']))).toBe(false)
  })

  it('sends questions to their approvers like actions', async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    expect(channel.supports(QUESTION)).toBe(true)
    await channel.request(QUESTION)

    expect(targets(posts)).toEqual(['mobile_app_bob'])
    expect(posts[0]?.body.message).toMatch(
      /^Answer to "How long\?"\nCode: \d{6} /,
    )
  })

  it('rejects on HTTP error', async () => {
    const posts = stubFetch(() => new Response(TOKEN, { status: 500 }))
    const channel = makeChannel()

    const error = await rejectionOf(channel.request(approvalRequest(['alice'])))

    const code = codeIn(posts[0])
    expect(error?.message).toContain('500')
    expect(error?.message).not.toContain(code)
    expect(error?.message).not.toContain(TOKEN)
    expect(await channel.check(TICKET, { code })).toEqual({
      status: 'invalid',
    })
  })

  it.each([
    [
      'unreachable',
      async (): Promise<Response> => {
        throw new Error('network down')
      },
      'Home Assistant could not be reached',
    ],
    [
      'not OK',
      async () => new Response('boom', { status: 500 }),
      'Home Assistant answered 500',
    ],
  ])(
    'never names the notify service when a send fails (%s)',
    async (_, fail, message) => {
      vi.stubGlobal('fetch', vi.fn(fail))
      const channel = makeChannel()

      const error = await rejectionOf(
        channel.request(approvalRequest(['alice'])),
      )

      expect(error?.message).toBe(message)
      expect(error?.message).not.toContain('mobile_app_alice')
      expect(error?.message).not.toContain('notify.')
    },
  )

  it('rejects without leaking the code when fetch throws', async () => {
    const posts: Post[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body))
        posts.push({ url, init, body })
        throw new Error(`failed to send ${body.message} with ${TOKEN}`)
      }),
    )
    const channel = makeChannel()

    const error = await rejectionOf(channel.request(approvalRequest(['alice'])))

    const code = codeIn(posts[0])
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).not.toContain(code)
    expect(error?.message).not.toContain(TOKEN)
    expect(error?.cause).toBeUndefined()
    expect(await channel.check(TICKET, { code })).toEqual({
      status: 'invalid',
    })
  })

  it('succeeds when one of several targets accepts', async () => {
    const posts = stubFetch(url =>
      url.endsWith('mobile_app_alice')
        ? new Response('boom', { status: 500 })
        : new Response('[]'),
    )
    const channel = makeChannel()

    const ticket = await channel.request(approvalRequest(['alice', 'bob']))

    expect(ticket).toEqual(TICKET)
    expect(await channel.check(ticket, { code: codeIn(posts[0]) })).toEqual({
      status: 'approved',
    })
  })

  it('rejects and releases the code when every target fails', async () => {
    const posts = stubFetch(() => new Response('boom', { status: 404 }))
    const channel = makeChannel()

    const error = await rejectionOf(
      channel.request(approvalRequest(['alice', 'bob'])),
    )

    expect(posts).toHaveLength(2)
    expect(error?.message).toContain('404')
    expect(error?.message).not.toContain(codeIn(posts[0]))
    expect(error?.message).not.toContain(TOKEN)
    expect(await channel.check(TICKET, { code: codeIn(posts[0]) })).toEqual({
      status: 'invalid',
    })
  })

  it('gives up on a send that times out and releases the code', async () => {
    const posts: Post[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        posts.push({ url, init, body: JSON.parse(String(init.body)) })
        return hang(init.signal)
      }),
    )
    const channel = makeChannel({}, { sendTimeoutMs: 20 })

    const error = await rejectionOf(channel.request(approvalRequest(['alice'])))

    const code = codeIn(posts[0])
    expect(error?.message).toContain('could not be reached')
    expect(error?.message).not.toContain(code)
    expect(error?.message).not.toContain(TOKEN)
    expect(await channel.check(TICKET, { code })).toEqual({
      status: 'invalid',
    })
  })

  it('succeeds when one target accepts and another times out', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) =>
        url.endsWith('mobile_app_alice')
          ? hang(init.signal)
          : Promise.resolve(new Response('[]')),
      ),
    )
    const channel = makeChannel({}, { sendTimeoutMs: 20 })

    await expect(
      channel.request(approvalRequest(['alice', 'bob'])),
    ).resolves.toEqual(TICKET)
  })

  it('gives each send 10 seconds by default', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const posts = stubFetch()

    await makeChannel().request(approvalRequest(['alice']))

    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000)
    expect(posts[0]?.init.signal).toBe(timeout.mock.results[0]?.value)
  })

  it('refuses to follow redirects', async () => {
    const posts = stubFetch()

    await makeChannel().request(approvalRequest(['alice']))

    expect(posts[0]?.init.redirect).toBe('error')
  })

  it.each([200, 500])('discards the body of a %i response', async status => {
    const cancel = vi.fn(async () => {})
    stubFetch(() => responseWithBody(status, cancel))

    await rejectionOf(makeChannel().request(approvalRequest(['alice'])))

    expect(cancel).toHaveBeenCalledOnce()
  })

  it('succeeds when discarding the body fails', async () => {
    const cancel = vi.fn(async () => {
      throw new Error('cancel failed')
    })
    stubFetch(() => responseWithBody(200, cancel))

    await expect(
      makeChannel().request(approvalRequest(['alice'])),
    ).resolves.toEqual(TICKET)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('reports the status when discarding the body fails', async () => {
    stubFetch(() =>
      responseWithBody(500, async () => {
        throw new Error(`cancel failed with ${TOKEN}`)
      }),
    )

    const error = await rejectionOf(
      makeChannel().request(approvalRequest(['alice'])),
    )

    expect(error?.message).toContain('500')
    expect(error?.message).not.toContain(TOKEN)
  })

  it('verifies the code it sent', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(approvalRequest(['alice']))
    const code = codeIn(posts[0])

    expect(await channel.check(ticket, { code })).toEqual({
      status: 'approved',
    })
    expect(await channel.check(ticket, { code })).toEqual({
      status: 'invalid',
    })
  })

  it('treats a missing code as invalid and keeps the request open', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(approvalRequest(['alice']))

    expect(await channel.check(ticket, {})).toEqual({ status: 'invalid' })
    expect(await channel.check(ticket, { code: codeIn(posts[0]) })).toEqual({
      status: 'approved',
    })
  })

  it('forgets the code on release', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(approvalRequest(['alice']))

    channel.release(ticket)

    expect(await channel.check(ticket, { code: codeIn(posts[0]) })).toEqual({
      status: 'invalid',
    })
  })

  it('expires the code after the configured lifetime', async () => {
    const posts = stubFetch()
    let time = NOW
    const channel = makeChannel({ codeTtlSeconds: 90 }, { now: () => time })
    const ticket = await channel.request(approvalRequest(['alice']))

    expect(ticket.expiresAt).toBe(NOW + 90_000)
    expect(posts[0]?.body.message).toContain('(expires in 2 min)')
    time = NOW + 90_000
    expect(await channel.check(ticket, { code: codeIn(posts[0]) })).toEqual({
      status: 'expired',
    })
  })

  it('caps the code lifetime at one hour', async () => {
    const posts = stubFetch()
    const channel = makeChannel({ codeTtlSeconds: Number.MAX_SAFE_INTEGER })

    const ticket = await channel.request(approvalRequest(['alice']))

    expect(ticket.expiresAt).toBe(NOW + 3_600_000)
    expect(posts[0]?.body.message).toContain('(expires in 60 min)')
  })
})

describe('dismissing Home Assistant notifications', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const CLEAR = { message: 'clear_notification', data: { tag: 'req-1' } }

  it('clears a code notification on release, without the code', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(approvalRequest(['alice']))
    expect(posts[0]?.body.data).toEqual({ tag: 'req-1' })

    channel.release(ticket)

    expect(posts).toHaveLength(2)
    expect(posts[1]?.url).toBe(`${HA_URL}/api/services/notify/mobile_app_alice`)
    expect(posts[1]?.body).toEqual(CLEAR)
    expect(String(posts[1]?.init.body)).not.toContain(codeIn(posts[0]))
  })

  it('clears an actionable notification on release', async () => {
    const posts = stubFetch()
    const { channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    channel.release(ticket)

    expect(posts).toHaveLength(2)
    expect(posts[1]?.url).toBe(posts[0]?.url)
    expect(posts[1]?.body).toEqual(CLEAR)
    expect(posts[1]?.body.data?.tag).toBe(posts[0]?.body.data?.tag)
  })

  it('clears an approved request once it is released', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(approvalRequest(['alice']))
    await channel.check(ticket, { code: codeIn(posts[0]) })

    channel.release(ticket)

    expect(posts.at(-1)?.body).toEqual(CLEAR)
  })

  it('never sends the clear message to other notify services', async () => {
    const posts = stubFetch()
    const channel = makeChannel({
      approvers: {
        alice: 'notify.telegram',
        bob: 'notify.mobile_app_bob',
        carol: 'notify.family_mobile_app_',
      },
    })
    const ticket = await channel.request(
      approvalRequest(['alice', 'bob', 'carol']),
    )

    channel.release(ticket)

    expect(targets(posts.slice(3))).toEqual(['mobile_app_bob'])
  })

  it('clears only the targets that accepted the notification', async () => {
    const posts = stubFetch(url =>
      url.endsWith('mobile_app_alice')
        ? new Response('boom', { status: 500 })
        : new Response('[]'),
    )
    const channel = makeChannel()
    const ticket = await channel.request(approvalRequest(['alice', 'bob']))

    channel.release(ticket)

    expect(targets(posts.slice(2))).toEqual(['mobile_app_bob'])
  })

  it('clears each request with its own tag and targets', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    await channel.request(approvalRequest(['alice']))
    const second = await channel.request(approvalRequest(['bob'], 'req-2'))

    channel.release(second)

    expect(targets(posts.slice(2))).toEqual(['mobile_app_bob'])
    expect(posts[2]?.body.data).toEqual({ tag: 'req-2' })
  })

  it.each([
    [
      'a network error',
      async (): Promise<Response> => {
        throw new Error(`failed with ${TOKEN}`)
      },
    ],
    ['an HTTP error', async () => new Response('boom', { status: 500 })],
  ])('swallows %s while clearing', async (_, fail) => {
    const log = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      level => vi.spyOn(console, level).mockImplementation(() => {}),
    )
    stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(approvalRequest(['alice']))
    const failing = vi.fn(fail)
    vi.stubGlobal('fetch', failing)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      expect(() => channel.release(ticket)).not.toThrow()
      // Unhandled rejections are reported before the next timer fires.
      await new Promise(resolve => setTimeout(resolve, 10))
    } finally {
      process.off('unhandledRejection', unhandled)
    }

    expect(failing).toHaveBeenCalledOnce()
    expect(unhandled).not.toHaveBeenCalled()
    for (const spy of log) expect(spy).not.toHaveBeenCalled()
  })

  it('clears only once', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(approvalRequest(['alice']))
    channel.release(ticket)

    channel.release(ticket)

    expect(posts).toHaveLength(2)
  })

  it('clears nothing for a request that was never delivered', async () => {
    const posts = stubFetch(() => new Response('boom', { status: 500 }))
    const channel = makeChannel()
    await rejectionOf(channel.request(approvalRequest(['alice'])))

    channel.release(TICKET)

    expect(posts).toHaveLength(1)
  })
})

describe('dismissing Home Assistant notifications on expiry', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const CLEAR = { message: 'clear_notification', data: { tag: 'req-1' } }
  const TTL = 300_000

  /** A delivered request, with the clock and the timers under control. */
  async function openRequest(
    config: Partial<HomeAssistantApprovalConfig> = {},
    approvers = ['alice'],
  ) {
    vi.useFakeTimers({ now: NOW })
    const posts = stubFetch()
    const channel = makeChannel(config, { now: Date.now })
    const ticket = await channel.request(approvalRequest(approvers))
    return { posts, channel, ticket }
  }

  it('clears the notification at expiry', async () => {
    const { posts } = await openRequest()

    await vi.advanceTimersByTimeAsync(TTL - 1)
    expect(posts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)

    expect(posts).toHaveLength(2)
    expect(posts[1]?.url).toBe(`${HA_URL}/api/services/notify/mobile_app_alice`)
    expect(posts[1]?.body).toEqual(CLEAR)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('counts the time the sends took against the expiry', async () => {
    vi.useFakeTimers({ now: NOW })
    const posts = stubFetch()
    let time = NOW
    const channel = makeChannel({}, { now: () => time })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        posts.push({ url, init, body: JSON.parse(String(init.body)) })
        time = NOW + TTL + 1000
        return new Response('[]')
      }),
    )
    await channel.request(approvalRequest(['alice']))

    await vi.advanceTimersByTimeAsync(0)

    expect(posts.at(-1)?.body).toEqual(CLEAR)
  })

  it('sends nothing at expiry once released', async () => {
    const { posts, channel, ticket } = await openRequest()

    channel.release(ticket)

    expect(posts).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(TTL)
    expect(posts).toHaveLength(2)
  })

  it('clears once when released after expiry', async () => {
    const { posts, channel, ticket } = await openRequest()
    await vi.advanceTimersByTimeAsync(TTL)

    channel.release(ticket)

    expect(posts.slice(1).map(post => post.body)).toEqual([CLEAR])
  })

  it('never clears other notify services at expiry', async () => {
    const { posts } = await openRequest(
      {
        approvers: {
          alice: 'notify.telegram',
          bob: 'notify.mobile_app_bob',
        },
      },
      ['alice', 'bob'],
    )

    await vi.advanceTimersByTimeAsync(TTL)

    expect(targets(posts.slice(2))).toEqual(['mobile_app_bob'])
  })

  it('schedules nothing for a request that was never delivered', async () => {
    vi.useFakeTimers({ now: NOW })
    stubFetch(() => new Response('boom', { status: 500 }))

    await rejectionOf(makeChannel().request(approvalRequest(['alice'])))

    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not keep the process alive', async () => {
    stubFetch()
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const channel = makeChannel()

    const ticket = await channel.request(approvalRequest(['alice']))

    const index = timeout.mock.calls.findIndex(([, delay]) => delay === TTL)
    const timer = timeout.mock.results[index]?.value as NodeJS.Timeout
    expect(timer.hasRef()).toBe(false)
    channel.release(ticket)
  })

  it.each(['code', 'actionable'] as const)(
    'still reports a %s request as expired',
    async mode => {
      vi.useFakeTimers({ now: NOW })
      const posts = stubFetch()
      const channel = makeChannel(
        { mode },
        { now: Date.now, actions: fakeActions() },
      )
      const ticket = await channel.request(approvalRequest(['alice']))

      await vi.advanceTimersByTimeAsync(TTL)

      expect(posts.at(-1)?.body).toEqual(CLEAR)
      const code = mode === 'code' ? { code: codeIn(posts[0]) } : {}
      expect(await channel.check(ticket, code)).toEqual({ status: 'expired' })
    },
  )
})

/** An action source the test taps by hand. */
function fakeActions() {
  const listeners = new Set<(action: string) => void>()
  return {
    listeners,
    onAction(listener: (action: string) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    tap(action: string) {
      for (const listener of [...listeners]) listener(action)
    },
  }
}

function makePushChannel(
  options: { now?: () => number; sendTimeoutMs?: number } = {},
) {
  const actions = fakeActions()
  const channel = makeChannel({ mode: 'actionable' }, { ...options, actions })
  return { actions, channel }
}

const REQUEST = approvalRequest(['alice'])
const APPROVE = 'OPENNEST_APPROVE_req-1'
const DENY = 'OPENNEST_DENY_req-1'

const PUSH_TICKET: ApprovalTicket = { ...TICKET, method: 'push' }

describe('createHomeAssistantChannel in actionable mode', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('needs an action source', () => {
    expect(() => makeChannel({ mode: 'actionable' })).toThrow(/action source/)
  })

  it('does not listen for actions in code mode', () => {
    const actions = fakeActions()

    makeChannel({}, { actions })

    expect(actions.listeners.size).toBe(0)
  })

  it('is an out-of-band channel', () => {
    expect(makePushChannel().channel.level).toBe('out_of_band_code')
  })

  it('is answered directly by the approver', () => {
    expect(makePushChannel().channel.answerPath).toBe('direct')
  })

  it('notification message is request.text, without a code', async () => {
    const posts = stubFetch()
    const { channel } = makePushChannel()

    await channel.request(approvalRequest(['alice'], 'req-1', 'Any text'))

    expect(posts[0]?.body.message).toBe('Any text')
  })

  it('posts actionable buttons', async () => {
    const posts = stubFetch()
    const { channel } = makePushChannel()

    const ticket = await channel.request(REQUEST)

    expect(ticket).toEqual(PUSH_TICKET)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.body).toEqual({
      title: 'OpenNest approval',
      message: 'Front door (lock in entrance): run unlock()',
      data: {
        tag: 'req-1',
        actions: [
          { action: APPROVE, title: 'Approve' },
          { action: DENY, title: 'Deny' },
        ],
      },
    })
    expect(posts[0]?.body.message).not.toMatch(/\d{6}|Code/)
  })

  it('approves on the approve action', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    const check = channel.check(ticket, { waitMs: 60_000 })
    actions.tap(APPROVE)

    await expect(check).resolves.toEqual({ status: 'approved' })
  })

  it('denies on the deny action', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    const check = channel.check(ticket, { waitMs: 60_000 })
    actions.tap(DENY)

    await expect(check).resolves.toEqual({ status: 'denied' })
  })

  it('keeps a decision that arrives before check', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    actions.tap(APPROVE)

    await expect(channel.check(ticket, {})).resolves.toEqual({
      status: 'approved',
    })
  })

  it('keeps a tap that arrives while the notification is still sending', async () => {
    const { actions, channel } = makePushChannel()
    stubFetch(() => {
      actions.tap(APPROVE)
      return new Response('[]')
    })

    const ticket = await channel.request(REQUEST)

    await expect(channel.check(ticket, {})).resolves.toEqual({
      status: 'approved',
    })
  })

  it('reports a decision once', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)
    actions.tap(APPROVE)
    await channel.check(ticket, {})

    expect(await channel.check(ticket, {})).toEqual({ status: 'invalid' })
  })

  it('keeps the first decision', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    actions.tap(DENY)
    actions.tap(APPROVE)

    expect(await channel.check(ticket, {})).toEqual({ status: 'denied' })
  })

  it('returns pending without a tap', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    expect(await channel.check(ticket, { waitMs: 10 })).toEqual({
      status: 'pending',
    })
    // The request stays open for a later tap.
    actions.tap(APPROVE)
    expect(await channel.check(ticket, { waitMs: 10 })).toEqual({
      status: 'approved',
    })
  })

  it('does not wait without waitMs', async () => {
    stubFetch()
    const { channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)
    vi.useFakeTimers()

    expect(await channel.check(ticket, {})).toEqual({ status: 'pending' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never approves from a code', async () => {
    stubFetch()
    const { channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    expect(await channel.check(ticket, { code: '123456' })).toEqual({
      status: 'pending',
    })
  })

  it('waits exactly waitMs', async () => {
    stubFetch()
    const { channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)
    vi.useFakeTimers()
    const settled = vi.fn()

    void channel.check(ticket, { waitMs: 5000 }).then(settled)
    await vi.advanceTimersByTimeAsync(4999)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(settled).toHaveBeenCalledExactlyOnceWith({ status: 'pending' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears its timer when a tap ends the wait', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)
    vi.useFakeTimers()

    const check = channel.check(ticket, { waitMs: 60_000 })
    expect(vi.getTimerCount()).toBe(1)
    actions.tap(APPROVE)

    await expect(check).resolves.toEqual({ status: 'approved' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('subscribes to actions once for all requests', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()

    const first = await channel.request(REQUEST)
    const second = await channel.request(approvalRequest(['alice'], 'req-2'))
    await channel.check(first, { waitMs: 1 })
    await channel.check(second, { waitMs: 1 })

    expect(actions.listeners.size).toBe(1)
  })

  it('gives a decision to its own request only', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const first = await channel.request(REQUEST)
    const second = await channel.request(approvalRequest(['alice'], 'req-2'))

    actions.tap('OPENNEST_APPROVE_req-2')

    expect(await channel.check(first, {})).toEqual({ status: 'pending' })
    expect(await channel.check(second, {})).toEqual({ status: 'approved' })
  })

  it.each([
    '',
    'req-1',
    'APPROVE_req-1',
    'OPENNEST_APPROVE_',
    'OPENNEST_APPROVE_req-9',
    'OPENNEST_APPROVE_req-10',
    'opennest_approve_req-1',
    'OPENNEST_APPROVE_req-1 ',
    'OPENNEST_APPROVE_constructor',
    'OPENNEST_APPROVE___proto__',
  ])('ignores the action %j', async action => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    actions.tap(action)

    expect(await channel.check(ticket, {})).toEqual({ status: 'pending' })
  })

  it('ignores actions for released tickets', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)

    channel.release(ticket)
    actions.tap(APPROVE)

    expect(await channel.check(ticket, { waitMs: 10 })).toEqual({
      status: 'invalid',
    })
  })

  it('forgets a decision on release', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)
    actions.tap(APPROVE)

    channel.release(ticket)

    expect(await channel.check(ticket, {})).toEqual({ status: 'invalid' })
  })

  it('ends a wait when the ticket is released', async () => {
    stubFetch()
    const { channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)
    vi.useFakeTimers()

    const check = channel.check(ticket, { waitMs: 60_000 })
    channel.release(ticket)

    await expect(check).resolves.toEqual({ status: 'invalid' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ends every concurrent wait on a tap', async () => {
    stubFetch()
    const { actions, channel } = makePushChannel()
    const ticket = await channel.request(REQUEST)
    vi.useFakeTimers()

    const checks = Promise.all([
      channel.check(ticket, { waitMs: 60_000 }),
      channel.check(ticket, { waitMs: 60_000 }),
    ])
    actions.tap(APPROVE)

    // One approval, one winner.
    await expect(checks).resolves.toEqual([
      { status: 'approved' },
      { status: 'invalid' },
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('expires', async () => {
    stubFetch()
    let time = NOW
    const { channel } = makePushChannel({ now: () => time })
    const ticket = await channel.request(REQUEST)

    time = ticket.expiresAt

    expect(await channel.check(ticket, { waitMs: 10 })).toEqual({
      status: 'expired',
    })
  })

  it('ignores a tap after expiry', async () => {
    stubFetch()
    let time = NOW
    const { actions, channel } = makePushChannel({ now: () => time })
    const ticket = await channel.request(REQUEST)

    time = ticket.expiresAt
    actions.tap(APPROVE)

    expect(await channel.check(ticket, {})).toEqual({ status: 'expired' })
  })

  it('expires a decision that was not read in time', async () => {
    stubFetch()
    let time = NOW
    const { actions, channel } = makePushChannel({ now: () => time })
    const ticket = await channel.request(REQUEST)
    actions.tap(APPROVE)

    time = ticket.expiresAt

    expect(await channel.check(ticket, {})).toEqual({ status: 'expired' })
  })

  it('stops waiting at expiry', async () => {
    stubFetch()
    vi.useFakeTimers({ now: NOW })
    const { channel } = makePushChannel({ now: Date.now })
    const ticket = await channel.request(REQUEST)
    vi.advanceTimersByTime(299_000)
    const settled = vi.fn()

    void channel.check(ticket, { waitMs: 60_000 }).then(settled)
    await vi.advanceTimersByTimeAsync(1000)

    expect(settled).toHaveBeenCalledExactlyOnceWith({ status: 'expired' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects and forgets the request when every target fails', async () => {
    stubFetch(() => new Response('boom', { status: 500 }))
    const { actions, channel } = makePushChannel()

    const error = await rejectionOf(channel.request(REQUEST))
    actions.tap(APPROVE)

    expect(error?.message).toContain('500')
    expect(error?.message).not.toContain('req-1')
    expect(await channel.check(PUSH_TICKET, {})).toEqual({ status: 'invalid' })
  })

  it('succeeds when one of several targets accepts', async () => {
    stubFetch(url =>
      url.endsWith('mobile_app_alice')
        ? new Response('boom', { status: 500 })
        : new Response('[]'),
    )
    const { channel } = makePushChannel()

    await expect(
      channel.request(approvalRequest(['alice', 'bob'])),
    ).resolves.toEqual(PUSH_TICKET)
  })
})

/** The parts of the websocket client the action source uses. */
function fakeClient(options: { ready?: boolean; failure?: Error } = {}) {
  const readyCallbacks: Array<() => void> = []
  const subscriptions: Array<{
    message: Record<string, unknown>
    onEvent: (message: HAIncomingMessage) => void
  }> = []
  let ready = options.ready ?? false
  const client = {
    isReady: () => ready,
    onReady: (callback: () => void) => {
      readyCallbacks.push(callback)
    },
    subscribe: async (
      message: Record<string, unknown>,
      onEvent: (message: HAIncomingMessage) => void,
    ) => {
      subscriptions.push({ message, onEvent })
      if (options.failure) throw options.failure
    },
  }
  return {
    client: client as unknown as HAWebSocketClient,
    subscriptions,
    connect() {
      ready = true
      for (const callback of readyCallbacks) callback()
    },
    emit(event: unknown) {
      subscriptions.at(-1)?.onEvent({ type: 'event', id: 1, event })
    },
  }
}

const SUBSCRIBE = {
  type: 'subscribe_events',
  event_type: 'mobile_app_notification_action',
}

function actionEvent(action: unknown) {
  return {
    event_type: 'mobile_app_notification_action',
    data: { action },
  }
}

/** A socket the test plays the Home Assistant side of. */
class FakeSocket {
  static instances: FakeSocket[] = []
  sent: Array<Record<string, unknown>> = []
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(readonly url: string) {
    FakeSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }

  close(): void {
    this.onclose?.()
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) })
  }
}

describe('createHAActionSource', () => {
  afterEach(() => {
    FakeSocket.instances = []
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('hears the taps of a real client, across a reconnection', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    const client = new HAWebSocketClient({
      url: 'ws://ha.local:8123/api/websocket',
      token: TOKEN,
      reconnectBaseMs: 10,
    })
    const received: string[] = []
    createHAActionSource(client).onAction(a => received.push(a))
    client.start()

    for (const tap of ['first', 'second']) {
      const socket = FakeSocket.instances.at(-1)!
      socket.receive({ type: 'auth_required' })
      socket.receive({ type: 'auth_ok' })
      const subscribe = socket.sent.at(-1)!
      expect(subscribe).toEqual({ ...SUBSCRIBE, id: expect.any(Number) })
      const { id } = subscribe
      socket.receive({ id, type: 'result', success: true, result: null })
      socket.receive({ id, type: 'event', event: actionEvent(tap) })
      socket.close()
      await vi.advanceTimersByTimeAsync(10)
    }

    expect(FakeSocket.instances).toHaveLength(3)
    expect(received).toEqual(['first', 'second'])
    await client.close()
  })

  it('subscribes once the client is ready', () => {
    const fake = fakeClient()

    createHAActionSource(fake.client)
    expect(fake.subscriptions).toEqual([])
    fake.connect()

    expect(fake.subscriptions.map(s => s.message)).toEqual([SUBSCRIBE])
  })

  it('subscribes at once on a client that is already ready', () => {
    const fake = fakeClient({ ready: true })

    createHAActionSource(fake.client)

    expect(fake.subscriptions.map(s => s.message)).toEqual([SUBSCRIBE])
  })

  it('subscribes again after a reconnection', () => {
    const fake = fakeClient()
    const received: string[] = []
    createHAActionSource(fake.client).onAction(a => received.push(a))

    fake.connect()
    fake.connect()
    fake.emit(actionEvent('A'))

    expect(fake.subscriptions.map(s => s.message)).toEqual([
      SUBSCRIBE,
      SUBSCRIBE,
    ])
    expect(received).toEqual(['A'])
  })

  it('forwards the action to every listener until it unsubscribes', () => {
    const fake = fakeClient({ ready: true })
    const source = createHAActionSource(fake.client)
    const first: string[] = []
    const second: string[] = []
    const stop = source.onAction(a => first.push(a))
    source.onAction(a => second.push(a))

    fake.emit(actionEvent('A'))
    stop()
    fake.emit(actionEvent('B'))

    expect(first).toEqual(['A'])
    expect(second).toEqual(['A', 'B'])
  })

  it.each([
    ['no event', undefined],
    ['a null event', null],
    ['a text event', 'A'],
    ['no data', {}],
    ['null data', { data: null }],
    ['text data', { data: 'A' }],
    ['no action', { data: {} }],
    ['a numeric action', actionEvent(1)],
    ['an object action', actionEvent({ action: 'A' })],
  ])('ignores %s', (_, event) => {
    const fake = fakeClient({ ready: true })
    const listener = vi.fn()
    createHAActionSource(fake.client).onAction(listener)

    expect(() => fake.emit(event)).not.toThrow()
    expect(listener).not.toHaveBeenCalled()
  })

  it('survives a listener that throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = fakeClient({ ready: true })
    const source = createHAActionSource(fake.client)
    const listener = vi.fn()
    source.onAction(() => {
      throw new Error('boom')
    })
    source.onAction(listener)

    expect(() => fake.emit(actionEvent('A'))).not.toThrow()

    expect(listener).toHaveBeenCalledExactlyOnceWith('A')
    expect(warn).toHaveBeenCalledOnce()
  })

  it('warns when the subscription fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = fakeClient({ ready: true, failure: new Error('refused') })

    createHAActionSource(fake.client)

    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'HA subscribe_events failed: refused',
      ),
    )
  })
})

function inventory(
  homeassistant: Record<string, unknown> | null = {
    url: `${HA_URL}/`,
    token: TOKEN,
  },
): InventoryYaml {
  return {
    drivers: homeassistant === null ? {} : { homeassistant },
    rooms: [],
    devices: [],
  }
}

const APPROVERS = {
  alice: 'notify.mobile_app_alice',
  bob: 'notify.mobile_app_bob',
}

describe('homeAssistantApprovalChannel', () => {
  afterEach(() => {
    FakeSocket.instances = []
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('is the homeassistant entry, with its config schema', () => {
    expect(homeAssistantApprovalChannel.name).toBe('homeassistant')
    expect(homeAssistantApprovalChannel.configSchema).toBeDefined()
  })

  it('creates a code channel that opens no connection', async () => {
    vi.stubGlobal('WebSocket', FakeSocket)
    const posts = stubFetch()

    const instance = homeAssistantApprovalChannel.create({
      config: { approvers: APPROVERS },
      inventory: inventory(),
    })

    expect(instance.channel.name).toBe('homeassistant')
    expect(instance.channel.level).toBe('out_of_band_code')
    expect(instance.channel.answerPath).toBe('relayed')
    expect(instance.approvers).toEqual(['alice', 'bob'])
    expect(instance.start).toBeUndefined()
    expect(instance.close).toBeUndefined()
    const ticket = await instance.channel.request(approvalRequest(['bob']))
    expect(ticket.channel).toBe('homeassistant')
    expect(ticket.method).toBe('code')
    expect(targets(posts)).toEqual(['mobile_app_bob'])
    expect(FakeSocket.instances).toEqual([])
  })

  it('defaults to a code channel without approvers', () => {
    for (const config of [undefined, null, {}]) {
      const instance = homeAssistantApprovalChannel.create({
        config,
        inventory: inventory(),
      })
      expect(instance.channel.answerPath).toBe('relayed')
      expect(instance.approvers).toEqual([])
    }
  })

  it('opens its websocket on start in actionable mode, and closes it', async () => {
    vi.stubGlobal('WebSocket', FakeSocket)

    const instance = homeAssistantApprovalChannel.create({
      config: { approvers: APPROVERS, mode: 'actionable' },
      inventory: inventory(),
    })

    expect(instance.channel.answerPath).toBe('direct')
    expect(instance.approvers).toEqual(['alice', 'bob'])
    expect(FakeSocket.instances).toEqual([])
    instance.start?.()
    expect(FakeSocket.instances.map(socket => socket.url)).toEqual([
      'ws://ha.local:8123/api/websocket',
    ])
    await instance.close?.()
  })

  it('hears the buttons tapped in actionable mode', async () => {
    vi.stubGlobal('WebSocket', FakeSocket)
    stubFetch()
    const instance = homeAssistantApprovalChannel.create({
      config: { approvers: APPROVERS, mode: 'actionable' },
      inventory: inventory(),
    })
    instance.start?.()
    const socket = FakeSocket.instances[0]!
    socket.receive({ type: 'auth_required' })
    socket.receive({ type: 'auth_ok' })
    const { id } = socket.sent.at(-1)!
    socket.receive({ id, type: 'result', success: true, result: null })

    const ticket = await instance.channel.request(approvalRequest(['alice']))
    socket.receive({ id, type: 'event', event: actionEvent(APPROVE) })

    expect(ticket.method).toBe('push')
    expect(await instance.channel.check(ticket, {})).toEqual({
      status: 'approved',
    })
    await instance.close?.()
  })

  it.each([
    ['no homeassistant driver', null],
    ['no url', { token: TOKEN }],
    ['no token', { url: HA_URL }],
    ['an empty url', { url: '', token: TOKEN }],
    ['an empty token', { url: HA_URL, token: '' }],
    ['a token that is not a string', { url: HA_URL, token: 42 }],
  ])('needs the homeassistant driver: %s', (_, driver) => {
    expect(() =>
      homeAssistantApprovalChannel.create({
        config: {},
        inventory: inventory(driver),
      }),
    ).toThrow(
      'approval.channels.homeassistant needs the homeassistant driver (url and token) in drivers',
    )
  })

  it('reports config errors with their path', () => {
    expect(() =>
      homeAssistantApprovalChannel.create({
        config: { mode: 'push' },
        inventory: inventory(),
      }),
    ).toThrow('approval.channels.homeassistant.mode: ')
  })
})
