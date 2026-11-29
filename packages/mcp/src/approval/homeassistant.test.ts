import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ApprovalSubjectAction } from '@opennest/vm'
import { createHomeAssistantChannel } from './homeassistant.js'
import type { ApprovalRequest, ApprovalTicket } from './channel.js'
import type { HomeAssistantApprovalConfig } from './policy.js'

const URL = 'http://ha.local:8123'
const TOKEN = 'test-token-123'
const NOW = 1_000_000

interface Post {
  url: string
  init: RequestInit
  body: { title: string; message: string }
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

function unlock(owners: string[], name = 'Front door'): ApprovalSubjectAction {
  return {
    deviceId: name.toLowerCase().replaceAll(' ', '_'),
    deviceName: name,
    deviceType: 'lock',
    room: 'entrance',
    owners,
    operation: 'invoke_action',
    name: 'unlock',
  }
}

function actionsRequest(
  actions: ApprovalSubjectAction[],
  requestId = 'req-1',
): ApprovalRequest {
  return {
    requestId,
    interactionId: 'int-1',
    requirement: {
      level: 'out_of_band_code',
      subject: { kind: 'actions', actions },
    },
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
}

function makeChannel(
  config: Partial<HomeAssistantApprovalConfig> = {},
  options: { url?: string; now?: () => number } = {},
) {
  return createHomeAssistantChannel({
    url: URL,
    token: TOKEN,
    now: () => NOW,
    ...options,
    config: {
      notify: {
        default: 'notify.mobile_app_home',
        owners: {
          alice: 'notify.mobile_app_alice',
          bob: 'notify.mobile_app_bob',
        },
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

/** The ticket `request` would have returned, for requests that were rejected. */
const TICKET: ApprovalTicket = {
  requestId: 'req-1',
  channel: 'Home Assistant',
  method: 'code',
  expiresAt: NOW + 300_000,
}

describe('createHomeAssistantChannel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is an out-of-band code channel', () => {
    const channel = makeChannel()

    expect(channel.name).toBe('Home Assistant')
    expect(channel.level).toBe('out_of_band_code')
  })

  it("sends the subject and code to the owner's target", async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    const ticket = await channel.request(actionsRequest([unlock(['alice'])]))

    expect(ticket).toEqual(TICKET)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.url).toBe(`${URL}/api/services/notify/mobile_app_alice`)
    expect(posts[0]?.init.method).toBe('POST')
    expect(posts[0]?.init.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    })
    expect(posts[0]?.body.title).toBe('OpenNest approval')
    expect(posts[0]?.body.message).toMatch(
      /^Run unlock\(\) on Front door \(lock in entrance\)\nCode: \d{6} \(expires in 5 min\)$/,
    )
  })

  it('strips a trailing slash from the url', async () => {
    const posts = stubFetch()
    const channel = makeChannel({}, { url: `${URL}/` })

    await channel.request(actionsRequest([unlock(['alice'])]))

    expect(posts[0]?.url).toBe(`${URL}/api/services/notify/mobile_app_alice`)
  })

  it('uses the default target for devices without owners', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const request = actionsRequest([unlock([])])

    expect(channel.supports(request)).toBe(true)
    await channel.request(request)

    expect(targets(posts)).toEqual(['mobile_app_home'])
  })

  it('sends the same code to every owner of the device', async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    await channel.request(actionsRequest([unlock(['alice', 'bob'])]))

    expect(targets(posts)).toEqual(['mobile_app_alice', 'mobile_app_bob'])
    expect(codeIn(posts[0])).toBe(codeIn(posts[1]))
  })

  it('posts once to a target shared by several owners', async () => {
    const posts = stubFetch()
    const channel = makeChannel({
      notify: {
        owners: { alice: 'notify.family', bob: 'notify.family' },
      },
    })

    await channel.request(actionsRequest([unlock(['alice', 'bob'])]))

    expect(targets(posts)).toEqual(['family'])
  })

  it('sends a batch only to the targets common to all actions', async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    await channel.request(
      actionsRequest([unlock(['alice', 'bob']), unlock(['bob'], 'Back door')]),
    )

    expect(targets(posts)).toEqual(['mobile_app_bob'])
    expect(posts[0]?.body.message).toMatch(
      /^Run unlock\(\) on Front door \(lock in entrance\)\nRun unlock\(\) on Back door \(lock in entrance\)\nCode: \d{6} /,
    )
  })

  it('declines a batch with no common target', async () => {
    const posts = stubFetch()
    const channel = makeChannel({
      notify: {
        owners: {
          alice: 'notify.mobile_app_alice',
          bob: 'notify.mobile_app_bob',
        },
      },
    })
    const request = actionsRequest([
      unlock(['alice']),
      unlock(['bob'], 'Back door'),
    ])

    expect(channel.supports(request)).toBe(false)
    await expect(channel.request(request)).rejects.toThrow()
    expect(posts).toEqual([])
  })

  it('does not fall back to the default for owners without a target', () => {
    const channel = makeChannel()

    expect(channel.supports(actionsRequest([unlock(['carol'])]))).toBe(false)
    expect(channel.supports(actionsRequest([unlock(['constructor'])]))).toBe(
      false,
    )
  })

  it('ignores an owner without a target next to one with a target', async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    await channel.request(actionsRequest([unlock(['carol', 'alice'])]))

    expect(targets(posts)).toEqual(['mobile_app_alice'])
  })

  it('declines devices without owners when there is no default', () => {
    const channel = makeChannel({ notify: { owners: {} } })

    expect(channel.supports(actionsRequest([unlock([])]))).toBe(false)
  })

  it('declines an empty batch', () => {
    expect(makeChannel().supports(actionsRequest([]))).toBe(false)
  })

  it('declines questions', async () => {
    const posts = stubFetch()
    const channel = makeChannel()

    expect(channel.supports(QUESTION)).toBe(false)
    await expect(channel.request(QUESTION)).rejects.toThrow()
    expect(posts).toEqual([])
  })

  it('rejects on HTTP error', async () => {
    const posts = stubFetch(() => new Response('boom', { status: 500 }))
    const channel = makeChannel()

    const error = await channel
      .request(actionsRequest([unlock(['alice'])]))
      .then(
        () => undefined,
        (reason: Error) => reason,
      )

    const code = codeIn(posts[0])
    expect(error?.message).toContain('500')
    expect(error?.message).not.toContain(code)
    expect(await channel.check(TICKET, { code })).toEqual({
      status: 'invalid',
    })
  })

  it('rejects without leaking the code when fetch throws', async () => {
    const posts: Post[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body))
        posts.push({ url, init, body })
        throw new Error(`failed to send ${body.message}`)
      }),
    )
    const channel = makeChannel()

    const error = await channel
      .request(actionsRequest([unlock(['alice'])]))
      .then(
        () => undefined,
        (reason: Error) => reason,
      )

    const code = codeIn(posts[0])
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).not.toContain(code)
    expect(error?.cause).toBeUndefined()
    expect(await channel.check(TICKET, { code })).toEqual({
      status: 'invalid',
    })
  })

  it('rejects and releases the code when one of several targets fails', async () => {
    const posts = stubFetch(url =>
      url.endsWith('mobile_app_bob')
        ? new Response('boom', { status: 404 })
        : new Response('[]'),
    )
    const channel = makeChannel()

    await expect(
      channel.request(actionsRequest([unlock(['alice', 'bob'])])),
    ).rejects.toThrow()

    expect(await channel.check(TICKET, { code: codeIn(posts[0]) })).toEqual({
      status: 'invalid',
    })
  })

  it('verifies the code it sent', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(actionsRequest([unlock(['alice'])]))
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
    const ticket = await channel.request(actionsRequest([unlock(['alice'])]))

    expect(await channel.check(ticket, {})).toEqual({ status: 'invalid' })
    expect(await channel.check(ticket, { code: codeIn(posts[0]) })).toEqual({
      status: 'approved',
    })
  })

  it('forgets the code on release', async () => {
    const posts = stubFetch()
    const channel = makeChannel()
    const ticket = await channel.request(actionsRequest([unlock(['alice'])]))

    channel.release(ticket)

    expect(await channel.check(ticket, { code: codeIn(posts[0]) })).toEqual({
      status: 'invalid',
    })
  })

  it('expires the code after the configured lifetime', async () => {
    const posts = stubFetch()
    let time = NOW
    const channel = makeChannel({ codeTtlSeconds: 90 }, { now: () => time })
    const ticket = await channel.request(actionsRequest([unlock(['alice'])]))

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

    const ticket = await channel.request(actionsRequest([unlock(['alice'])]))

    expect(ticket.expiresAt).toBe(NOW + 3_600_000)
    expect(posts[0]?.body.message).toContain('(expires in 60 min)')
  })
})
