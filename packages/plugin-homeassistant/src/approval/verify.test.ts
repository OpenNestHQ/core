import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InventoryYaml } from '@opennest/devices'
import { homeAssistantApprovalChannel } from './channel.js'

const HA_URL = 'http://ha.local:8123'
const TOKEN = 'test-token-123'

const INVENTORY: InventoryYaml = {
  drivers: { homeassistant: { url: `${HA_URL}/`, token: TOKEN } },
  rooms: [],
  devices: [],
}

/** The answer of `GET /api/services`, with these notify services. */
function services(notify: string[]): Response {
  return Response.json([
    { domain: 'light', services: { turn_on: {}, turn_off: {} } },
    {
      domain: 'notify',
      services: Object.fromEntries(notify.map(name => [name, {}])),
    },
  ])
}

/** Stubs `fetch` with `answer` and returns the mock. */
function stubFetch(answer: () => Promise<Response> | Response) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => answer())
  vi.stubGlobal('fetch', fetch)
  return fetch
}

function verify(approvers: Record<string, string>, mode = 'code') {
  const instance = homeAssistantApprovalChannel.create({
    config: { approvers, mode },
    inventory: INVENTORY,
  })
  expect(instance.verify).toBeDefined()
  return instance.verify!()
}

const WARNING = (reason: string): string =>
  `approval.channels.homeassistant: could not check the notify services (${reason}): approvals may fail`

describe('homeAssistantApprovalChannel verify', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('finds nothing to say when every service exists', async () => {
    const fetch = stubFetch(() =>
      services(['mobile_app_alice', 'mobile_app_bob']),
    )

    const result = await verify({
      alice: 'notify.mobile_app_alice',
      bob: 'notify.mobile_app_bob',
    })

    expect(result).toEqual({ errors: [], warnings: [] })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(`${HA_URL}/api/services`)
    expect(init?.method ?? 'GET').toBe('GET')
    expect(init?.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` })
    expect(init?.redirect).toBe('error')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('checks in actionable mode too', async () => {
    stubFetch(() => services(['mobile_app_alice']))

    const result = await verify(
      { alice: 'notify.mobile_app_bob' },
      'actionable',
    )

    expect(result.errors).toHaveLength(1)
  })

  it('names each approver whose service does not exist, with the available ones', async () => {
    stubFetch(() =>
      services([
        'persistent_notification',
        'mobile_app_x14',
        'mobile_app_alice',
      ]),
    )

    const result = await verify({
      alice: 'notify.mobile_app_alice',
      bob: 'notify.x14',
      carol: 'notify.mobile_app_carol',
    })

    const available =
      'notify.mobile_app_alice, notify.mobile_app_x14, notify.persistent_notification'
    expect(result).toEqual({
      errors: [
        `approval.channels.homeassistant.approvers.bob: notify.x14 does not exist in Home Assistant (available: ${available})`,
        `approval.channels.homeassistant.approvers.carol: notify.mobile_app_carol does not exist in Home Assistant (available: ${available})`,
      ],
      warnings: [],
    })
  })

  it('says when Home Assistant has no notify service', async () => {
    stubFetch(() => Response.json([{ domain: 'light', services: {} }]))

    const result = await verify({ alice: 'notify.mobile_app_alice' })

    expect(result.errors).toEqual([
      'approval.channels.homeassistant.approvers.alice: notify.mobile_app_alice does not exist in Home Assistant (available: none)',
    ])
  })

  it('asks nothing when there is no approver', async () => {
    const fetch = stubFetch(() => services([]))

    expect(await verify({})).toEqual({ errors: [], warnings: [] })
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a refused token',
      () => new Response(`bad token ${TOKEN}`, { status: 401 }),
      'Home Assistant answered 401',
    ],
    [
      'a server error',
      () => new Response('', { status: 500 }),
      'Home Assistant answered 500',
    ],
    [
      'a network error',
      () => Promise.reject(new TypeError(`fetch failed for ${TOKEN}`)),
      'Home Assistant could not be reached',
    ],
    [
      'invalid JSON',
      () => new Response(`{ not json ${TOKEN}`),
      'unexpected answer from Home Assistant',
    ],
    [
      'JSON that is not a list',
      () => Response.json({ notify: { token: TOKEN } }),
      'unexpected answer from Home Assistant',
    ],
    [
      'a malformed domain entry',
      () => Response.json([{ domain: 'notify', services: [TOKEN] }]),
      'unexpected answer from Home Assistant',
    ],
  ])(
    'warns without an error on %s, never quoting the token',
    async (_, answer, reason) => {
      stubFetch(answer)

      const result = await verify({ alice: 'notify.mobile_app_alice' })

      expect(result).toEqual({ errors: [], warnings: [WARNING(reason)] })
      expect(JSON.stringify(result)).not.toContain(TOKEN)
    },
  )
})
