import { isRecord } from './binding.js'

// Declared value contract of a HA property: the OpenNest-facing `type`, the
// allowed OpenNest `values`, the HA → OpenNest `map` and its explicit set
// counterpart `map_set`, and the linear conversion between the HA `scale`
// and the OpenNest `range` of a number property. `range` and `scale` are raw
// YAML here: they are only used when both are valid pairs (see scalePair).
export interface HAValueContract {
  type?: 'boolean' | 'number' | 'string'
  values?: string[]
  map?: Record<string, unknown>
  map_set?: Record<string, unknown>
  range?: unknown
  scale?: unknown
}

// A `[min, max]` pair of finite numbers with min < max, or undefined.
export function scalePair(value: unknown): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined
  const [min, max] = value as unknown[]
  if (typeof min !== 'number' || typeof max !== 'number') return undefined
  if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) {
    return undefined
  }
  return [min, max]
}

/** Longest `verify_timeout` a binding may declare, in seconds. */
export const MAX_VERIFY_TIMEOUT_S = 60

// A binding's `verify_timeout` (seconds, 0 < n <= 60) in milliseconds, or
// undefined when absent or unusable (flat configs are not load-validated).
export function verifyTimeoutMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value <= 0 || value > MAX_VERIFY_TIMEOUT_S) return undefined
  return value * 1000
}

// The HA scale and the OpenNest range of a contract, when both are usable.
function linearScale(
  contract: HAValueContract,
): { ha: [number, number]; on: [number, number] } | undefined {
  const ha = scalePair(contract.scale)
  const on = scalePair(contract.range)
  return ha && on ? { ha, on } : undefined
}

// HA → OpenNest: rounded to the nearest integer. A HA value strictly above
// the scale minimum never reads as the range minimum (a light on at 1/255 is
// 1 %, not 0 %). Values outside the scale are converted, not clamped.
function scaleToRange(
  value: number,
  ha: [number, number],
  on: [number, number],
): number {
  const ratio = (value - ha[0]) / (ha[1] - ha[0])
  const out = Math.round(on[0] + ratio * (on[1] - on[0]))
  return value > ha[0] && out <= on[0] ? on[0] + 1 : out
}

// OpenNest → HA: an integer when the HA scale is at least as wide as the
// range (0–255 for 0–100), otherwise 6 decimals (0–1), which removes float
// noise. Either way the get conversion reads the written value back.
function rangeToScale(
  value: number,
  ha: [number, number],
  on: [number, number],
): number {
  const ratio = (value - on[0]) / (on[1] - on[0])
  const out = ha[0] + ratio * (ha[1] - ha[0])
  return ha[1] - ha[0] >= on[1] - on[0]
    ? Math.round(out)
    : Math.round(out * 1e6) / 1e6
}

type DeclaredType = NonNullable<HAValueContract['type']>

// Get-side translation of a raw HA value into the OpenNest value of the
// declared contract: `map` first (HA → OpenNest), then coercion to the
// declared `type` (replacing the parseHaState heuristic for typed
// properties), then the `values` membership check. Absent data (null or
// undefined input) is not a contract violation: it passes through as null,
// preserving the base semantics for a missing attribute. A value that is
// present but out of contract — including HA `unavailable`/`unknown` states —
// is a violated contract, reported as a clear error; a degraded-value feature
// would need explicit config support (noted for the binding-format
// documentation).
export function mapGetValue(
  value: unknown,
  contract: HAValueContract,
  prefix: string,
): unknown {
  if (value === null || value === undefined) return null
  let out: unknown = value
  const map = contract.map
  if (isRecord(map)) {
    const mapped = lookupMap(map, value)
    if (mapped !== undefined) out = mapped
  }
  const type = declaredType(contract.type)
  if (type !== undefined) {
    out = coerceToType(out, type, prefix)
  }
  const linear = linearScale(contract)
  if (linear !== undefined && typeof out === 'number') {
    out = scaleToRange(out, linear.ha, linear.on)
  }
  const values = contract.values
  if (Array.isArray(values) && (map !== undefined || type !== undefined)) {
    if (typeof out !== 'string' || !values.includes(out)) {
      throw new Error(
        `${prefix}: value ${describe(out)} is not one of the declared values ${describeList(values)}`,
      )
    }
  }
  return out
}

// Set-side translation of an OpenNest value into the HA value: the declared
// `values` contract applies first (the set receives OpenNest values, they
// must respect it — same gating as the inverse, this function is only called
// by strategies that actually write the value); an explicit `map_set` wins (a
// value outside it is a violated contract, not a silent passthrough);
// otherwise the inverse of the `map` applies when it resolves to exactly one
// HA key; anything else is written through raw.
export function mapSetValue(
  value: unknown,
  contract: HAValueContract,
  prefix: string,
): unknown {
  // A scaled property has no maps nor values (rejected at load time).
  const linear = linearScale(contract)
  if (linear !== undefined && typeof value === 'number') {
    return rangeToScale(value, linear.ha, linear.on)
  }
  const values = contract.values
  if (Array.isArray(values)) {
    if (typeof value !== 'string' || !values.includes(value)) {
      throw new Error(
        `${prefix}: value ${describe(value)} is not one of the declared values ${describeList(values)}`,
      )
    }
  }
  const mapSet = contract.map_set
  if (isRecord(mapSet)) {
    const mapped = lookupMap(mapSet, value)
    if (mapped === undefined) {
      throw new Error(
        `${prefix}: value ${describe(value)} is not in the declared set map (map_set keys: ${describeList(Object.keys(mapSet))})`,
      )
    }
    return mapped
  }
  const map = contract.map
  if (isRecord(map)) {
    // The inverse mirrors the get pipeline: targets are compared after
    // coercion to the declared type, so `{ on: 'true' }` with type boolean
    // writes 'on' when `true` is set. Coercibility is already guaranteed at
    // load time; a flat config with a broken target fails loudly here rather
    // than silently writing the wrong value.
    const type = declaredType(contract.type)
    const matches = Object.keys(map).filter(key => {
      const target =
        type === undefined ? map[key] : coerceToType(map[key]!, type, prefix)
      return target === value
    })
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw new Error(
        `${prefix}: value ${describe(value)} has an ambiguous inverse map (${matches.map(key => `"${key}"`).join(', ')} all map to it); declare an explicit "map_set"`,
      )
    }
  }
  return value
}

// Coerces a raw HA value to the declared OpenNest type. Non-coercible values
// fail with a clear error carrying the caller's context prefix.
export function coerceToType(
  value: unknown,
  type: DeclaredType,
  prefix: string,
): unknown {
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase()
      if (normalized === 'on' || normalized === 'true') return true
      if (normalized === 'off' || normalized === 'false') return false
    }
  } else if (type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed !== '' && Number.isFinite(Number(trimmed))) {
        return Number(trimmed)
      }
    }
  } else {
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value)
    }
  }
  throw new Error(
    `${prefix}: value ${describe(value)} is not coercible to the declared type "${type}"`,
  )
}

// Runtime type guard: YAML can carry any `type` string, unknown ones leave the
// property untyped (legacy heuristic applies).
export function declaredType(type: unknown): DeclaredType | undefined {
  return type === 'boolean' || type === 'number' || type === 'string'
    ? type
    : undefined
}

function lookupMap(
  map: Record<string, unknown>,
  value: unknown,
): unknown | undefined {
  const key = mapKey(value)
  if (key === undefined || !Object.hasOwn(map, key)) return undefined
  return map[key]
}

function mapKey(value: unknown): string | undefined {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return String(value)
  }
  return undefined
}

function describe(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : String(value)
}

function describeList(values: string[]): string {
  return values.map(value => `"${value}"`).join(', ')
}
