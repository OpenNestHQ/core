import { createHash } from 'node:crypto'
import type { VerificationStrategy } from '@opennest/lang-core'
import type { DeviceDriver, DriverRuntimeContext } from '@opennest/devices'
import {
  interpolateFields,
  normalizeActionConfig,
  normalizePropertyBinding,
  setConsumesValue,
  splitService,
} from './ha/binding.js'
import { isRecord, validateDeviceBindings } from './ha/validate.js'
import {
  declaredType,
  mapGetValue,
  mapSetValue,
  verifyTimeoutMs,
} from './ha/values.js'
import { rejectTargetArgs, validateActionArgs } from './ha/args.js'
import { HAWebSocketClient, toHaWsUrl } from './ha/ws.js'
import type { HAIncomingMessage } from './ha/ws.js'
import type {
  HAActionStrategy,
  HABinding,
  HAGetStrategy,
  HARawActionConfig,
  HARawPropertyConfig,
  HASetStrategy,
} from './ha/binding.js'

const DOMAIN_SERVICES: Record<string, { on: string; off: string }> = {
  switch: { on: 'turn_on', off: 'turn_off' },
  light: { on: 'turn_on', off: 'turn_off' },
  fan: { on: 'turn_on', off: 'turn_off' },
  input_boolean: { on: 'turn_on', off: 'turn_off' },
  automation: { on: 'turn_on', off: 'turn_off' },
  script: { on: 'turn_on', off: 'turn_off' },
  lock: { on: 'lock', off: 'unlock' },
}

export const STATE_CACHE_TTL_MS = 5000

export const EVENT_VERIFY_TIMEOUT_MS = 5000

/** Longest wait of `whenReady()` for the websocket to authenticate. */
export const READY_TIMEOUT_MS = 15_000

/**
 * How long an entity written by the driver is read over REST (uncached)
 * when no push update arrives for it, e.g. a write that changed nothing.
 */
export const WRITE_SETTLE_MS = 5000

export class HADriver implements DeviceDriver {
  readonly name = 'homeassistant'
  private baseUrl = ''
  private token = ''
  private wsClient: HAWebSocketClient | null = null
  private entityStates = new Map<string, Record<string, unknown>>()
  // Entities written by the driver and not yet confirmed by a push update:
  // entity id → time after which the store is trusted again.
  private pendingWrites = new Map<string, number>()
  private entityListeners = new Map<string, Set<() => void>>()
  private stateCache = new Map<
    string,
    { at: number; state: Record<string, unknown> }
  >()
  private cacheProgramId: string | undefined = undefined
  private templateCache = new Map<string, { at: number; value: string }>()
  private templateCacheProgramId: string | undefined = undefined
  private templateInFlight = new Map<string, Promise<string>>()
  private propertyBindings = new WeakMap<
    Record<string, unknown>,
    Map<string, HABinding>
  >()
  private actionStrategies = new WeakMap<
    Record<string, unknown>,
    Map<string, HAActionStrategy>
  >()

  async init(
    globalConfig: Record<string, unknown>,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _deviceInitConfigs?: Record<string, Record<string, unknown>>,
  ): Promise<void> {
    const url = globalConfig['url']
    const token = globalConfig['token']
    if (typeof url !== 'string' || !url) {
      throw new Error('homeassistant driver requires a `url` in global config')
    }
    if (typeof token !== 'string' || !token) {
      throw new Error(
        'homeassistant driver requires a `token` in global config',
      )
    }
    this.baseUrl = url.replace(/\/+$/, '')
    this.token = token
    this.wsClient = new HAWebSocketClient({
      url: toHaWsUrl(this.baseUrl),
      token: this.token,
    })
    this.wsClient.onReady(() => {
      this.entityStates.clear()
      this.pendingWrites.clear()
      this.subscribeEntityStates()
    })
    this.wsClient.start()
  }

  async close(): Promise<void> {
    const client = this.wsClient
    this.wsClient = null
    this.entityListeners.clear()
    await client?.close()
  }

  async whenReady(): Promise<void> {
    const client = this.wsClient
    if (!client) {
      throw new Error('homeassistant driver is not initialized')
    }
    // The client retries a failed connection forever on unref'd timers, so
    // nothing would keep the process alive while waiting here: a ref'd
    // deadline both bounds the wait and keeps the event loop running. The
    // client keeps retrying in the background after the deadline.
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Home Assistant is not reachable at ${this.baseUrl} after ${READY_TIMEOUT_MS / 1000} s: check drivers.homeassistant.url and that Home Assistant is running`,
          ),
        )
      }, READY_TIMEOUT_MS)
    })
    try {
      await Promise.race([client.whenReady(), deadline])
    } finally {
      clearTimeout(timer)
    }
  }

  validateDeviceConfig(
    deviceId: string,
    deviceConfig: Record<string, unknown>,
  ): void {
    validateDeviceBindings(deviceId, deviceConfig)
  }

  async getProperty(
    deviceId: string,
    property: string,
    deviceConfig: Record<string, unknown>,
    runtime?: DriverRuntimeContext,
  ): Promise<unknown> {
    const entry = this.propertyEntry(deviceConfig, property)
    if (!entry) return null

    const get = entry.binding.get
    let value: unknown
    switch (get.kind) {
      case 'state':
      case 'attribute': {
        const state = await this.resolveState(entry.raw.entity, runtime)
        if (get.kind === 'attribute') {
          const attrs = state['attributes'] as
            Record<string, unknown> | undefined
          value = attrs?.[get.attribute] ?? null
        } else {
          value = state['state']
          // The declared contract (map or a valid type) replaces the legacy
          // on/off/number heuristic; untyped unmapped properties keep it. A
          // mistyped `type` (flat format is not load-validated) keeps the
          // legacy behavior instead of silently disabling the heuristic.
          if (
            entry.raw.map === undefined &&
            declaredType(entry.raw.type) === undefined
          ) {
            value = parseHaState(value)
          }
        }
        break
      }
      case 'template':
        value = await this.renderTemplate(get.template, runtime)
        break
      case 'script': {
        const result = await this.wsServiceResponse(
          'script',
          'turn_on',
          { entity_id: get.script },
          'script',
          deviceId,
          property,
          runtime?.signal,
        )
        value = unwrapResponseVariable(result)
        break
      }
      case 'service_response': {
        const [domain, service] = splitService(get.service)
        value = await this.wsServiceResponse(
          domain,
          service,
          get.fields ?? {},
          'service_response',
          deviceId,
          property,
          runtime?.signal,
        )
        break
      }
      default: {
        const unknownKind = (get as HAGetStrategy).kind
        throw new Error(`HA get strategy "${unknownKind}" is not supported`)
      }
    }
    return mapGetValue(
      value,
      entry.raw,
      `HA get for device "${deviceId}", property "${property}"`,
    )
  }

  async setProperty(
    deviceId: string,
    property: string,
    value: unknown,
    deviceConfig: Record<string, unknown>,
    runtime?: DriverRuntimeContext,
  ): Promise<void> {
    const entry = this.propertyEntry(deviceConfig, property)
    if (!entry) return

    const entity = entry.raw.entity
    const set = entry.binding.set
    const prefix = `HA set for device "${deviceId}", property "${property}"`

    let domain: string
    let service: string
    let payload: Record<string, unknown>
    let writtenEntities: string[]

    switch (set.kind) {
      case 'inferred': {
        const boolValue = typeof value === 'boolean' ? value : null
        if (boolValue !== null) {
          ;[domain, service] = this.inferBoolService(entity, boolValue)
        } else {
          ;[domain, service] = splitService(`${extractDomain(entity)}.unknown`)
        }
        payload = { entity_id: entity }
        writtenEntities = [entity]
        break
      }
      case 'service': {
        ;[domain, service] = splitService(set.service)
        payload = { entity_id: entity }
        if (set.target) {
          Object.assign(payload, set.target)
        }
        if (set.key !== undefined) {
          payload[set.key] = mapSetValue(value, entry.raw, prefix)
        }
        writtenEntities = [entity, ...targetEntityIds(set.target)]
        break
      }
      case 'script': {
        // Writes stay on REST (like every set/action path): scripts need no
        // response here, so no websocket coupling is introduced. The value is
        // mapped only when a `$value` placeholder actually carries it.
        domain = 'script'
        service = 'turn_on'
        const written = setConsumesValue(set)
          ? mapSetValue(value, entry.raw, prefix)
          : value
        payload = {
          entity_id: set.script,
          fields: interpolateFields(set.fields, { value: written }),
        }
        writtenEntities = []
        break
      }
      default: {
        const unknownKind = (set as HASetStrategy).kind
        throw new Error(`HA set strategy "${unknownKind}" is not supported`)
      }
    }

    await this.callService(domain, service, payload, runtime?.signal)
    this.invalidateEntityState(writtenEntities)
    this.stateCache.clear()
  }

  async executeAction(
    deviceId: string,
    action: string,
    args: Record<string, unknown>,
    deviceConfig: Record<string, unknown>,
    runtime?: DriverRuntimeContext,
  ): Promise<void> {
    const actions = deviceConfig['actions'] as
      Record<string, HARawActionConfig> | undefined
    const raw = actions?.[action]
    if (!raw) return

    const strategy = this.actionStrategy(deviceConfig, action, raw)

    // Service calls merge the arguments into the payload, so a target key
    // among them could redirect the call. Script calls cannot: their target
    // is the declared script and arguments only fill declared placeholders.
    if (strategy.kind === 'service') {
      rejectTargetArgs(deviceId, action, args)
    }
    validateActionArgs(
      deviceId,
      action,
      (raw as unknown as Record<string, unknown>)['parameters'],
      args,
    )

    let domain: string
    let service: string
    let payload: Record<string, unknown>

    switch (strategy.kind) {
      case 'service': {
        ;[domain, service] = splitService(strategy.service)
        payload = {}
        if (strategy.data) {
          Object.assign(payload, strategy.data)
        }
        Object.assign(payload, args)
        // The configured target is applied last so it always wins.
        if (strategy.target) {
          Object.assign(payload, strategy.target)
        }
        break
      }
      case 'script': {
        // Writes stay on REST (like every set/action path): scripts need no
        // response here, so no websocket coupling is introduced. Argument
        // names are mapped explicitly through the declared fields.
        domain = 'script'
        service = 'turn_on'
        payload = {
          entity_id: strategy.script,
          fields: interpolateFields(strategy.fields, args),
        }
        break
      }
      default: {
        const unknownKind = (strategy as HAActionStrategy).kind
        throw new Error(`HA action strategy "${unknownKind}" is not supported`)
      }
    }

    await this.callService(domain, service, payload, runtime?.signal)
    this.invalidateEntityState(
      strategy.kind === 'service' ? targetEntityIds(strategy.target) : [],
    )
    this.stateCache.clear()
  }

  getVerificationStrategy(
    _deviceId: string,
    targetKind: 'action' | 'property',
    targetName: string,
    deviceConfig: Record<string, unknown>,
  ): VerificationStrategy | null {
    if (targetKind === 'property') {
      const props = deviceConfig['properties'] as
        Record<string, { verify_timeout?: unknown }> | undefined
      return this.isSubscribableProperty(deviceConfig, targetName)
        ? eventVerificationStrategy(
            verifyTimeoutMs(props?.[targetName]?.verify_timeout),
          )
        : null
    }
    const actions = deviceConfig['actions'] as
      | Record<
          string,
          {
            expectedEffects?: Record<string, unknown>
            verify_timeout?: unknown
          }
        >
      | undefined
    const action = actions?.[targetName]
    const expected = action?.expectedEffects
    if (!expected) return null
    for (const property of Object.keys(expected)) {
      if (!this.isSubscribableProperty(deviceConfig, property)) return null
    }
    // The action's own key decides, not those of the properties it affects.
    return eventVerificationStrategy(verifyTimeoutMs(action.verify_timeout))
  }

  subscribeProperty(
    _deviceId: string,
    property: string,
    deviceConfig: Record<string, unknown>,
    onStateChange: () => void,
  ): (() => void) | null {
    const entry = this.propertyEntry(deviceConfig, property)
    if (!entry) return null
    const get = entry.binding.get
    if (get.kind !== 'state' && get.kind !== 'attribute') return null

    const entityId = entry.raw.entity
    let listeners = this.entityListeners.get(entityId)
    if (!listeners) {
      listeners = new Set()
      this.entityListeners.set(entityId, listeners)
    }
    listeners.add(onStateChange)
    return () => {
      listeners.delete(onStateChange)
      if (listeners.size === 0) this.entityListeners.delete(entityId)
    }
  }

  private isSubscribableProperty(
    deviceConfig: Record<string, unknown>,
    property: string,
  ): boolean {
    const entry = this.propertyEntry(deviceConfig, property)
    if (!entry) return false
    const get = entry.binding.get
    return get.kind === 'state' || get.kind === 'attribute'
  }

  private propertyEntry(
    deviceConfig: Record<string, unknown>,
    property: string,
  ): { raw: HARawPropertyConfig; binding: HABinding } | undefined {
    const props = deviceConfig['properties'] as
      Record<string, HARawPropertyConfig> | undefined
    const raw = props?.[property]
    if (!raw) return undefined
    return {
      raw,
      binding: this.cached(this.propertyBindings, deviceConfig, property, () =>
        normalizePropertyBinding(raw),
      ),
    }
  }

  private actionStrategy(
    deviceConfig: Record<string, unknown>,
    action: string,
    raw: HARawActionConfig,
  ): HAActionStrategy {
    return this.cached(this.actionStrategies, deviceConfig, action, () =>
      normalizeActionConfig(raw),
    )
  }

  private cached<T>(
    cache: WeakMap<Record<string, unknown>, Map<string, T>>,
    deviceConfig: Record<string, unknown>,
    key: string,
    create: () => T,
  ): T {
    let byKey = cache.get(deviceConfig)
    if (!byKey) cache.set(deviceConfig, (byKey = new Map()))
    let value = byKey.get(key)
    if (!value) byKey.set(key, (value = create()))
    return value
  }

  private subscribeEntityStates(): void {
    this.wsClient
      ?.subscribe({ type: 'subscribe_entities' }, message =>
        this.handleStateEvent(message),
      )
      .catch((error: Error) => {
        // The store stays empty and reads fall back to REST until the next
        // reconnection re-subscribes; a retry would only matter if HA ever
        // rejected subscribe_entities while keeping the socket up.
        console.warn(`HA subscribe_entities failed: ${error.message}`)
      })
  }

  private handleStateEvent(message: HAIncomingMessage): void {
    const event = message.event
    if (!isRecord(event)) return
    // Real HA subscribe_entities protocol (see processEvent in
    // home-assistant-js-websocket): the initial dump and additions come as
    // `a` (compressed states), changes as `c` (a `+`/`-` delta to merge onto
    // the previous state, not a full state) and removals as `r` (id list).
    const affected = new Set<string>()
    if (isRecord(event['a'])) {
      for (const [entityId, compressed] of Object.entries(event['a'])) {
        if (isRecord(compressed)) {
          this.entityStates.set(entityId, decompressState(compressed))
          affected.add(entityId)
        }
      }
    }
    if (isRecord(event['c'])) {
      for (const [entityId, diff] of Object.entries(event['c'])) {
        // A `c` delta for an entity missing from the store cannot be merged
        // without a base; the listener still fires and the re-read falls back
        // to REST.
        affected.add(entityId)
        const current = this.entityStates.get(entityId)
        if (current) applyStateDiff(current, diff)
      }
    }
    if (Array.isArray(event['r'])) {
      for (const entityId of event['r']) {
        if (typeof entityId === 'string') {
          this.entityStates.delete(entityId)
          affected.add(entityId)
        }
      }
    }
    for (const entityId of affected) {
      // HA pushed a newer state: a write it follows is settled, and a state
      // cached over REST before it is stale.
      this.pendingWrites.delete(entityId)
      this.stateCache.delete(entityId)
    }
    for (const entityId of affected) {
      const listeners = this.entityListeners.get(entityId)
      if (!listeners) continue
      for (const listener of listeners) listener()
    }
  }

  // Service responses only exist over the websocket (`return_response`), so a
  // down socket fails explicitly instead of falling back to REST like reads.
  //
  // INVARIANT: the isReady() check and the callService() call must be
  // synchronous — inserting any `await` between them would race with the
  // reconnect loop, which queues commands without a timer until the socket is
  // re-flushed, causing potentially unbounded waits.
  private wsServiceResponse(
    domain: string,
    service: string,
    payload: Record<string, unknown>,
    strategy: string,
    deviceId: string,
    property: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.wsClient
    if (!client || !client.isReady()) {
      throw new Error(
        `HA get strategy "${strategy}" for device "${deviceId}", property "${property}" requires the HA websocket, which is not connected (service responses have no REST fallback)`,
      )
    }
    return client
      .callService(domain, service, payload, {
        returnResponse: true,
        ...(signal ? { signal } : {}),
      })
      .catch((error: Error) => {
        throw new Error(
          `HA get strategy "${strategy}" for device "${deviceId}", property "${property}" failed: ${error.message}`,
        )
      })
  }

  // State resolution chain, most to least preferred:
  // 1. live store fed by `subscribe_entities` push events (read only while the
  //    websocket is ready; `unavailable`/`unknown` states are stored as-is)
  // 2. REST, uncached, for an entity written by the driver and not yet
  //    confirmed by a push update (see pendingWrites)
  // 3. REST fetchState fallback, for a socket that is down or an entity that
  //    is missing from the store
  // 4. per-program TTL cache inside fetchState — last resort before the HA
  //    REST API is hit
  private resolveState(
    entityId: string,
    runtime?: DriverRuntimeContext,
  ): Promise<Record<string, unknown>> {
    if (this.isWritePending(entityId)) {
      return this.fetchStateRemote(entityId, runtime?.signal)
    }
    if (this.wsClient?.isReady()) {
      const live = this.entityStates.get(entityId)
      if (live) return Promise.resolve(live)
    }
    return this.fetchState(entityId, runtime)
  }

  private isWritePending(entityId: string): boolean {
    const until = this.pendingWrites.get(entityId)
    if (until === undefined) return false
    if (Date.now() < until) return true
    this.pendingWrites.delete(entityId)
    return false
  }

  // The push feed can lag behind HA right after a write, so the entities the
  // call may have touched are read over REST until a push update confirms
  // them (or WRITE_SETTLE_MS passes). They stay in the store, so the update
  // that follows the write can be merged. When the scope cannot be determined
  // (action without an entity_id target, or any script write), every entity
  // of the store is marked.
  private invalidateEntityState(entityIds: string[]): void {
    const until = Date.now() + WRITE_SETTLE_MS
    const marked = entityIds.length === 0 ? this.entityStates.keys() : entityIds
    for (const entityId of marked) {
      this.pendingWrites.set(entityId, until)
    }
  }

  private async fetchState(
    entityId: string,
    runtime?: DriverRuntimeContext,
  ): Promise<Record<string, unknown>> {
    if (runtime?.programId) {
      if (this.cacheProgramId !== runtime.programId) {
        this.stateCache = new Map()
        this.cacheProgramId = runtime.programId
      }
      this.evictExpired()
      const cached = this.stateCache.get(entityId)
      if (cached !== undefined) {
        return cached.state
      }
      const state = await this.fetchStateRemote(entityId, runtime?.signal)
      this.stateCache.set(entityId, { at: Date.now(), state })
      return state
    }
    return this.fetchStateRemote(entityId, runtime?.signal)
  }

  private evictExpired(): void {
    const now = Date.now()
    for (const [entityId, entry] of this.stateCache) {
      if (now - entry.at >= STATE_CACHE_TTL_MS) {
        this.stateCache.delete(entityId)
      }
    }
  }

  private async fetchStateRemote(
    entityId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const url = `${this.baseUrl}/api/states/${entityId}`
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      throw new Error(
        `HA fetchState failed for "${entityId}": ${res.status} ${res.statusText}`,
      )
    }
    return (await res.json()) as Record<string, unknown>
  }

  // Template renders follow the per-program TTL pattern of the state cache
  // (same STATE_CACHE_TTL_MS) keyed by the template hash. Unlike entity
  // states they are not invalidated on writes: a template targets no entity,
  // so the TTL alone bounds staleness. Concurrent renders of the same
  // template share a single in-flight request instead of hammering HA.
  private async renderTemplate(
    template: string,
    runtime?: DriverRuntimeContext,
  ): Promise<string> {
    if (runtime?.programId) {
      if (this.templateCacheProgramId !== runtime.programId) {
        this.templateCache = new Map()
        this.templateCacheProgramId = runtime.programId
      }
      this.evictExpiredTemplates()
      const cached = this.templateCache.get(templateCacheKey(template))
      if (cached !== undefined) {
        return cached.value
      }
    }
    const value = await this.renderTemplateShared(template, runtime?.signal)
    if (runtime?.programId) {
      this.templateCache.set(templateCacheKey(template), {
        at: Date.now(),
        value,
      })
    }
    return value
  }

  private renderTemplateShared(
    template: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const key = templateCacheKey(template)
    const inFlight = this.templateInFlight.get(key)
    const shared = inFlight ?? this.startSharedRender(template, key)
    return signal ? raceAbort(shared, signal) : shared
  }

  private startSharedRender(template: string, key: string): Promise<string> {
    // The shared request is deliberately unsignalled: it serves every
    // concurrent caller, so no single caller's abort may cancel it.
    const pending = this.renderTemplateRemote(template).finally(() => {
      this.templateInFlight.delete(key)
    })
    this.templateInFlight.set(key, pending)
    return pending
  }

  private evictExpiredTemplates(): void {
    const now = Date.now()
    for (const [key, entry] of this.templateCache) {
      if (now - entry.at >= STATE_CACHE_TTL_MS) {
        this.templateCache.delete(key)
      }
    }
  }

  private async renderTemplateRemote(template: string): Promise<string> {
    const res = await fetch(`${this.baseUrl}/api/template`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ template }),
    })
    if (!res.ok) {
      const body = await res.text()
      const excerpt =
        template.length > 120 ? `${template.slice(0, 120)}…` : template
      throw new Error(
        `HA renderTemplate failed for "${excerpt}": ${res.status} ${res.statusText} — ${body}`,
      )
    }
    return res.text()
  }

  private async callService(
    domain: string,
    service: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    // The signal is only honored before sending: once the POST is on the wire
    // it must run to completion, so it is deliberately not passed to fetch.
    if (signal?.aborted) throw new Error('HA command aborted before sending')
    const url = `${this.baseUrl}/api/services/${domain}/${service}`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      const body = await res.text()
      throw new Error(
        `HA callService "${domain}.${service}" failed: ${res.status} ${res.statusText} — ${body}`,
      )
    }
  }

  private inferBoolService(entityId: string, value: boolean): [string, string] {
    const domain = extractDomain(entityId)
    const mapping = DOMAIN_SERVICES[domain]
    if (mapping) {
      return [domain, value ? mapping.on : mapping.off]
    }
    return [domain, value ? 'turn_on' : 'turn_off']
  }
}

function extractDomain(entityId: string): string {
  const dot = entityId.indexOf('.')
  return dot === -1 ? entityId : entityId.slice(0, dot)
}

function eventVerificationStrategy(
  timeoutMs = EVENT_VERIFY_TIMEOUT_MS,
): VerificationStrategy {
  return { type: 'event', timeout: timeoutMs }
}

// Rejects only this caller when its signal aborts; the shared promise keeps
// running for the other callers.
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('HA read aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new Error('HA read aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function templateCacheKey(template: string): string {
  return createHash('sha256').update(template).digest('hex')
}

// A script called with return_response answers as
// `{ <response_variable>: value }`; the variable name belongs to the script,
// so a single-entry response is unwrapped to its value. A script without
// `response_variable` returns `{}` (zero keys), which is returned as-is.
function unwrapResponseVariable(result: unknown): unknown {
  if (!isRecord(result)) return result
  const keys = Object.keys(result)
  if (keys.length === 1) return result[keys[0]!]
  return result
}

function targetEntityIds(
  target: Record<string, unknown> | undefined,
): string[] {
  if (!target) return []
  const value = target['entity_id']
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) {
    return value.filter((id): id is string => typeof id === 'string')
  }
  return []
}

// Translation of the compressed state keys used by subscribe_entities
// (see processEvent in home-assistant-js-websocket) to REST state object keys.
const COMPRESSED_STATE_KEYS: Record<string, string> = {
  s: 'state',
  a: 'attributes',
  c: 'context',
  lc: 'last_changed',
  lu: 'last_updated',
}

function decompressState(
  compressed: Record<string, unknown>,
): Record<string, unknown> {
  const state: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(compressed)) {
    const target = COMPRESSED_STATE_KEYS[key]
    if (target !== undefined) {
      state[target] = value
    }
  }
  return state
}

// Merges a `+`/`-` change delta onto a previously stored decompressed state.
function applyStateDiff(state: Record<string, unknown>, diff: unknown): void {
  if (!isRecord(diff)) return
  const additions = diff['+']
  if (isRecord(additions)) {
    for (const [key, value] of Object.entries(additions)) {
      const target = COMPRESSED_STATE_KEYS[key]
      if (target === undefined) continue
      if (target === 'attributes') {
        if (!isRecord(value)) continue
        const attributes = state['attributes']
        state['attributes'] = {
          ...(isRecord(attributes) ? attributes : {}),
          ...value,
        }
      } else {
        state[target] = value
      }
    }
  }
  const removals = diff['-']
  if (isRecord(removals)) {
    const attributeKeys = removals['a']
    if (Array.isArray(attributeKeys)) {
      const attributes = state['attributes']
      if (isRecord(attributes)) {
        for (const key of attributeKeys) {
          if (typeof key === 'string') delete attributes[key]
        }
      }
    }
  }
}

function parseHaState(state: unknown): unknown {
  if (typeof state !== 'string') return state
  if (state === 'on') return true
  if (state === 'off') return false
  const num = Number(state)
  if (!Number.isNaN(num) && state.trim() !== '') return num
  return state
}
