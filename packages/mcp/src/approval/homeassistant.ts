import type { ApprovalSubjectAction } from '@opennest/vm'
import type { ApprovalRequest, HumanApprovalChannel } from './channel.js'
import { CodeBook } from './codes.js'
import type { HomeAssistantApprovalConfig } from './policy.js'
import { renderSubject } from './render.js'

/** Longest a code may stay valid, whatever the inventory asks for. */
const MAX_CODE_TTL_SECONDS = 3600

/** Longest a send may take: a hanging server must not stall the caller. */
const DEFAULT_SEND_TIMEOUT_MS = 10_000

const NAME = 'Home Assistant'
const TITLE = 'OpenNest approval'

/**
 * Approval through Home Assistant notifications: a one-time code is sent to the
 * owners of the devices, outside the agent's reach, and the user relays it.
 */
export function createHomeAssistantChannel(options: {
  url: string
  token: string
  config: HomeAssistantApprovalConfig
  now?: () => number
  sendTimeoutMs?: number
}): HumanApprovalChannel {
  const { token, config } = options
  const url = options.url.replace(/\/$/, '')
  const now = options.now ?? Date.now
  const sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
  const codes = new CodeBook({ now })
  const ttlSeconds = Math.min(config.codeTtlSeconds, MAX_CODE_TTL_SECONDS)

  /** Rejects with an error that carries neither the message nor the token. */
  const notify = async (service: string, message: string): Promise<void> => {
    const name = service.slice('notify.'.length)
    let response: Response
    try {
      response = await fetch(`${url}/api/services/notify/${name}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: TITLE, message }),
        redirect: 'error',
        signal: AbortSignal.timeout(sendTimeoutMs),
      })
    } catch {
      // The cause is dropped: it could quote the request, and so the code.
      throw new Error(`Home Assistant could not be reached for ${service}`)
    }
    // The body is never read; failing to discard it changes nothing.
    await response.body?.cancel().catch(() => {})
    if (!response.ok) {
      throw new Error(
        `Home Assistant answered ${response.status} for ${service}`,
      )
    }
  }

  return {
    name: NAME,
    level: 'out_of_band_code',

    supports: request => targetsOf(config.notify, request).length > 0,

    async request(request) {
      const { requestId, requirement } = request
      const targets = targetsOf(config.notify, request)
      if (targets.length === 0) {
        throw new Error('No Home Assistant notify target for this approval')
      }
      const subject = renderSubject(requirement.subject)
      const expiresAt = now() + ttlSeconds * 1000
      const code = codes.issue(requestId, ttlSeconds * 1000)
      const minutes = Math.ceil(ttlSeconds / 60)
      const message = `${subject}\nCode: ${code} (expires in ${minutes} min)`
      const sends = await Promise.allSettled(
        targets.map(target => notify(target, message)),
      )
      // One delivery is enough: the code is of use to whoever received it.
      const failures = sends.filter(send => send.status === 'rejected')
      if (failures.length === sends.length) {
        codes.release(requestId)
        throw failures[0]?.reason
      }
      return { requestId, channel: NAME, method: 'code', expiresAt }
    },

    async check(ticket, { code }) {
      if (code === undefined) return { status: 'invalid' }
      return { status: codes.verify(ticket.requestId, code) }
    },

    release: ticket => codes.release(ticket.requestId),
  }
}

/**
 * The notify services that may receive the whole batch: those that are a target
 * of every action. Empty for questions, which have no device to take one from.
 */
function targetsOf(
  notify: HomeAssistantApprovalConfig['notify'],
  { requirement: { subject } }: ApprovalRequest,
): string[] {
  if (subject.kind !== 'actions') return []
  const [first = [], ...rest] = subject.actions.map(action =>
    actionTargets(notify, action),
  )
  return [...new Set(first)].filter(target =>
    rest.every(targets => targets.includes(target)),
  )
}

/**
 * The services of the device owners, or the default one for a device nobody
 * owns. An owned device never falls back to the default.
 */
function actionTargets(
  notify: HomeAssistantApprovalConfig['notify'],
  { owners }: ApprovalSubjectAction,
): string[] {
  if (owners.length === 0) {
    return notify.default === undefined ? [] : [notify.default]
  }
  return owners.flatMap(owner => {
    // Own keys only: an owner called "constructor" has no target.
    const target = Object.hasOwn(notify.owners, owner)
      ? notify.owners[owner]
      : undefined
    return target === undefined ? [] : [target]
  })
}
