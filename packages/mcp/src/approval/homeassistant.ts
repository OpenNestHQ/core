import type { ApprovalSubjectAction } from '@opennest/vm'
import type { ApprovalRequest, HumanApprovalChannel } from './channel.js'
import { CodeBook } from './codes.js'
import type { HomeAssistantApprovalConfig } from './policy.js'
import { renderSubject } from './render.js'

/** Longest a code may stay valid, whatever the inventory asks for. */
const MAX_CODE_TTL_SECONDS = 3600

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
}): HumanApprovalChannel {
  const { token, config } = options
  const url = options.url.replace(/\/$/, '')
  const now = options.now ?? Date.now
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
      })
    } catch {
      // The cause is dropped: it could quote the request, and so the code.
      throw new Error(`Home Assistant could not be reached for ${service}`)
    }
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
      const expiresAt = now() + ttlSeconds * 1000
      const code = codes.issue(requestId, ttlSeconds * 1000)
      const minutes = Math.ceil(ttlSeconds / 60)
      try {
        const message = `${renderSubject(requirement.subject)}\nCode: ${code} (expires in ${minutes} min)`
        await Promise.all(targets.map(target => notify(target, message)))
      } catch (error) {
        codes.release(requestId)
        throw error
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
