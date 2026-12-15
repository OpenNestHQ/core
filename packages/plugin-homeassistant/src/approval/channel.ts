import type {
  ApprovalChannelInstance,
  ApprovalChannelPluginEntry,
  InventoryYaml,
} from '@opennest/devices'
import type { ApprovalRequest, HumanApprovalChannel } from '@opennest/lang-core'
import { HAWebSocketClient, toHaWsUrl } from '../ha/ws.js'
import type { HAIncomingMessage } from '../ha/ws.js'
import { CodeBook } from './codes.js'
import {
  HA_APPROVAL_CONFIG_SCHEMA,
  parseHomeAssistantApprovalConfig,
} from './config.js'
import type { HomeAssistantApprovalConfig } from './config.js'
import { PushBook } from './push.js'
import { verifyNotifyServices } from './verify.js'

/** Longest a code may stay valid, whatever the inventory asks for. */
const MAX_CODE_TTL_SECONDS = 3600

/** Longest a send may take: a hanging server must not stall the caller. */
const DEFAULT_SEND_TIMEOUT_MS = 10_000

const NAME = 'homeassistant'
const TITLE = 'OpenNest approval'

/** The event the companion app fires when a notification button is tapped. */
const ACTION_EVENT = 'mobile_app_notification_action'

/** The notification buttons the user taps. */
export interface HAActionSource {
  /** Returns a function that removes the listener. */
  onAction(listener: (action: string) => void): () => void
}

/**
 * Listens for tapped buttons on a websocket client. Create it before starting
 * the client: it subscribes each time the client becomes ready, because
 * subscriptions are dropped on reconnection.
 */
export function createHAActionSource(
  client: HAWebSocketClient,
): HAActionSource {
  const listeners = new Set<(action: string) => void>()

  const forward = (message: HAIncomingMessage): void => {
    const action = actionOf(message.event)
    if (action === undefined) return
    for (const listener of listeners) {
      // Called from the socket callback: nothing may be thrown back into it.
      try {
        listener(action)
      } catch {
        // The error is dropped: it could quote the action id.
        console.warn('HA notification action listener failed')
      }
    }
  }

  const subscribe = (): void => {
    client
      .subscribe(
        { type: 'subscribe_events', event_type: ACTION_EVENT },
        forward,
      )
      .catch((error: Error) => {
        // Taps go unheard, so approvals expire, until the next reconnection.
        console.warn(`HA subscribe_events failed: ${error.message}`)
      })
  }

  client.onReady(subscribe)
  if (client.isReady()) subscribe()

  return {
    onAction(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** `data.action` of an event, or `undefined` for any other shape. */
function actionOf(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined
  const { data } = event as { data?: unknown }
  if (typeof data !== 'object' || data === null) return undefined
  const { action } = data as { action?: unknown }
  return typeof action === 'string' ? action : undefined
}

/**
 * Approval through Home Assistant notifications sent to the approvers of the
 * request, outside the agent's reach. In `code` mode they carry a one-time code
 * the user relays; in `actionable` mode, which needs `actions`, they carry
 * Approve and Deny buttons.
 */
export function createHomeAssistantChannel(options: {
  url: string
  token: string
  config: HomeAssistantApprovalConfig
  actions?: HAActionSource
  now?: () => number
  sendTimeoutMs?: number
}): HumanApprovalChannel {
  const { token, config } = options
  const url = options.url.replace(/\/+$/, '')
  const now = options.now ?? Date.now
  const sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
  const codes = new CodeBook({ now })
  const pushes = new PushBook({ now })
  /** Per open request, the targets that accepted its notification. */
  const delivered = new Map<string, string[]>()
  /** Per delivered request, the timer that dismisses it at expiry. */
  const expiries = new Map<string, ReturnType<typeof setTimeout>>()
  const ttlSeconds = Math.min(config.codeTtlSeconds, MAX_CODE_TTL_SECONDS)
  const method = config.mode === 'actionable' ? 'push' : 'code'
  if (method === 'push') {
    if (options.actions === undefined) {
      throw new Error(
        'The actionable mode of the Home Assistant channel needs an action source',
      )
    }
    options.actions.onAction(action => pushes.tap(action))
  }

  /**
   * Rejects with an error that carries neither the content, the token nor the
   * service.
   */
  const notify = async (
    service: string,
    content: Notification,
  ): Promise<void> => {
    const name = service.slice('notify.'.length)
    let response: Response
    try {
      response = await fetch(`${url}/api/services/notify/${name}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(content),
        redirect: 'error',
        signal: AbortSignal.timeout(sendTimeoutMs),
      })
    } catch {
      // The cause is dropped: it could quote the request, and so the code. The
      // service is not named either.
      throw new Error('Home Assistant could not be reached')
    }
    // The body is never read; failing to discard it changes nothing.
    await response.body?.cancel().catch(() => {})
    if (!response.ok) {
      throw new Error(`Home Assistant answered ${response.status}`)
    }
  }

  /** The notification of a new request, and what it needs to be answered. */
  const open = (
    requestId: string,
    subject: string,
    expiresAt: number,
  ): Notification => {
    if (method === 'push') {
      const { approve, deny } = pushes.open(requestId, expiresAt)
      return {
        title: TITLE,
        message: subject,
        data: {
          tag: requestId,
          actions: [
            { action: approve, title: 'Approve' },
            { action: deny, title: 'Deny' },
          ],
        },
      }
    }
    const code = codes.issue(requestId, ttlSeconds * 1000)
    const minutes = Math.ceil(ttlSeconds / 60)
    return {
      title: TITLE,
      message: `${subject}\nCode: ${code} (expires in ${minutes} min)`,
      data: { tag: requestId },
    }
  }

  const forget = (requestId: string): void => {
    codes.release(requestId)
    pushes.release(requestId)
  }

  /**
   * Removes the notification from the phones that received it, without waiting.
   * Only the companion app understands the message: any other service would
   * show it as text.
   */
  const dismiss = (requestId: string): void => {
    clearTimeout(expiries.get(requestId))
    expiries.delete(requestId)
    const targets = delivered.get(requestId) ?? []
    delivered.delete(requestId)
    for (const target of targets) {
      if (!target.startsWith('notify.mobile_app_')) continue
      const clear = { message: 'clear_notification', data: { tag: requestId } }
      // A notification left on a phone is harmless: failures are ignored.
      notify(target, clear).catch(() => {})
    }
  }

  /**
   * Dismisses the notification once it can no longer be answered. The request
   * itself stays open, so that `check` still reports it as expired.
   */
  const dismissAt = (requestId: string, expiresAt: number): void => {
    const delay = Math.max(0, expiresAt - now())
    const timer = setTimeout(() => dismiss(requestId), delay)
    // A pending dismissal must not keep the process alive.
    timer.unref?.()
    expiries.set(requestId, timer)
  }

  return {
    name: NAME,
    level: 'out_of_band_code',
    answerPath: config.mode === 'actionable' ? 'direct' : 'relayed',

    supports: request => targetsOf(config.approvers, request).length > 0,

    async request(request) {
      const { requestId, text } = request
      const targets = targetsOf(config.approvers, request)
      if (targets.length === 0) {
        throw new Error('No Home Assistant notify target for this approval')
      }
      const expiresAt = now() + ttlSeconds * 1000
      // Opened before sending: a tap may arrive before the sends have settled.
      const content = open(requestId, text, expiresAt)
      const sends = await Promise.allSettled(
        targets.map(target => notify(target, content)),
      )
      // One delivery is enough: it is of use to whoever received it.
      const failures = sends.filter(send => send.status === 'rejected')
      if (failures.length === sends.length) {
        forget(requestId)
        throw failures[0]?.reason
      }
      delivered.set(
        requestId,
        targets.filter((_, index) => sends[index]?.status === 'fulfilled'),
      )
      dismissAt(requestId, expiresAt)
      return { requestId, channel: NAME, method, expiresAt }
    },

    async check(ticket, { code, waitMs }) {
      // Only a tapped button answers a push request: a code is ignored.
      if (method === 'push') {
        return { status: await pushes.check(ticket.requestId, waitMs) }
      }
      if (code === undefined) return { status: 'invalid' }
      return { status: codes.verify(ticket.requestId, code) }
    },

    release: ticket => {
      forget(ticket.requestId)
      dismiss(ticket.requestId)
    },
  }
}

/** What a notify service receives. */
interface Notification {
  title?: string
  message: string
  data: {
    tag: string
    actions?: Array<{ action: string; title: string }>
  }
}

/**
 * The notify services of the request's approvers. Names without a service are
 * skipped; two approvers sharing a service get one notification. A question
 * has none: its answer is a value, which a code or a button cannot carry.
 */
function targetsOf(
  services: HomeAssistantApprovalConfig['approvers'],
  { approvers = [], requirement }: ApprovalRequest,
): string[] {
  if (requirement.subject.kind !== 'actions') return []
  const targets = approvers.flatMap(name => {
    // Own keys only: an approver called "constructor" has no inherited service.
    const service = Object.hasOwn(services, name) ? services[name] : undefined
    return service === undefined ? [] : [service]
  })
  return [...new Set(targets)]
}

/**
 * The `approval.channels.homeassistant` channel. It uses the url and token of
 * `drivers.homeassistant`; in actionable mode it opens a websocket of its own,
 * on `start`, to hear the tapped buttons.
 */
export const homeAssistantApprovalChannel: ApprovalChannelPluginEntry = {
  name: NAME,
  configSchema: HA_APPROVAL_CONFIG_SCHEMA,
  create({ config: raw, inventory }): ApprovalChannelInstance {
    const config = parseHomeAssistantApprovalConfig(raw)
    const { url, token } = driverSettings(inventory)
    const approvers = Object.keys(config.approvers)
    // A mistyped service would only show as failed sends: checked at startup.
    const verify = () =>
      verifyNotifyServices({
        url,
        token,
        approvers: config.approvers,
        timeoutMs: DEFAULT_SEND_TIMEOUT_MS,
      })
    if (config.mode === 'code') {
      return {
        channel: createHomeAssistantChannel({ url, token, config }),
        approvers,
        verify,
      }
    }
    // Button taps arrive as events, on a connection of the channel's own.
    const socket = new HAWebSocketClient({
      url: toHaWsUrl(url.replace(/\/+$/, '')),
      token,
    })
    const actions = createHAActionSource(socket)
    const channel = createHomeAssistantChannel({ url, token, config, actions })
    return {
      channel,
      approvers,
      verify,
      start: () => socket.start(),
      close: () => socket.close(),
    }
  },
}

/** The url and token of the homeassistant driver. */
function driverSettings(inventory: InventoryYaml): {
  url: string
  token: string
} {
  const { url, token } = inventory.drivers?.homeassistant ?? {}
  if (typeof url !== 'string' || !url || typeof token !== 'string' || !token) {
    throw new Error(
      'approval.channels.homeassistant needs the homeassistant driver (url and token) in drivers',
    )
  }
  return { url, token }
}
