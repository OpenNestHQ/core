import type { Value } from '@opennest/lang-core'
import type { DevicePropertyConfig } from '@opennest/devices'
import type { Device } from './types.js'

/**
 * Converts DSL literals into the values sent to drivers, checked against the
 * property type a device declares in `driverConfig.properties.<name>.type`.
 * Shared by pre-execution validation and execution, so both apply the same rule.
 */

export type PropertyValueCheck =
  { ok: true; value: unknown } | { ok: false; message: string }

/** The part of a device the check needs. */
export type PropertyValueTarget = Pick<Device, 'driverConfig'> &
  Partial<Pick<Device, 'name'>>

type DeclaredType = DevicePropertyConfig['type']

const DECLARED_TYPES: readonly string[] = ['boolean', 'number', 'string']

/** The property config, when the device declares a known type for it. */
export function getDeclaredProperty(
  device: PropertyValueTarget,
  property: string,
): DevicePropertyConfig | undefined {
  const properties = device.driverConfig['properties']
  if (typeof properties !== 'object' || properties === null) return undefined
  const config = (properties as Record<string, unknown>)[property]
  if (typeof config !== 'object' || config === null) return undefined
  const type = (config as { type?: unknown }).type
  if (typeof type !== 'string' || !DECLARED_TYPES.includes(type)) {
    return undefined
  }
  return config as DevicePropertyConfig
}

/** A literal as written in the DSL, for error messages. */
export function formatValue(value: Value): string {
  return value.kind === 'string' ? `"${value.value}"` : String(value.value)
}

/** The value of a literal without a declared type (power → boolean, others as is). */
export function extractValue(value: Value): unknown {
  return value.kind === 'power' ? value.value === 'on' : value.value
}

/** Checks and converts the value of `property = value`. */
export function checkPropertyValue(
  device: PropertyValueTarget,
  property: string,
  value: Value,
): PropertyValueCheck {
  const config = getDeclaredProperty(device, property)
  if (!config) return { ok: true, value: extractValue(value) }

  const converted = convert(config.type, value)
  if (converted === undefined) {
    return reject(device, property, config.type, formatValue(value))
  }
  return checkConstraints(device, property, config, converted, value)
}

/**
 * Checks the operand of `property += value`: a number is required when the
 * property declares a type (only number properties can be incremented).
 * Without a declared type, the legacy numeric conversion applies.
 */
export function checkIncrementValue(
  device: PropertyValueTarget,
  property: string,
  value: Value,
): PropertyValueCheck {
  const config = getDeclaredProperty(device, property)
  if (!config) return { ok: true, value: legacyNumber(value) }
  if (config.type !== 'number') {
    return {
      ok: false,
      message: `Cannot increment ${describeTarget(device, property)}: expected a number property, but it is declared as ${config.type}`,
    }
  }
  if (value.kind !== 'number') {
    return reject(device, property, 'number', formatValue(value))
  }
  return { ok: true, value: value.value }
}

/** Checks the result of an increment against the declared `range`. */
export function checkIncrementResult(
  device: PropertyValueTarget,
  property: string,
  result: number,
): PropertyValueCheck {
  const config = getDeclaredProperty(device, property)
  if (!config || config.type !== 'number') return { ok: true, value: result }
  return checkRange(device, property, config, result, String(result))
}

function convert(type: DeclaredType, value: Value): unknown {
  switch (type) {
    case 'boolean':
      if (value.kind === 'power') return value.value === 'on'
      if (value.kind === 'identifier') {
        const lower = value.value.toLowerCase()
        if (lower === 'true') return true
        if (lower === 'false') return false
      }
      return undefined
    case 'number':
      return value.kind === 'number' ? value.value : undefined
    case 'string':
      // `on`/`off` parse as power literals; as text they are valid strings
      // (e.g. `mode = off`).
      return value.kind === 'number' ? undefined : String(value.value)
  }
}

function checkConstraints(
  device: PropertyValueTarget,
  property: string,
  config: DevicePropertyConfig,
  converted: unknown,
  value: Value,
): PropertyValueCheck {
  if (config.type === 'number' && typeof converted === 'number') {
    return checkRange(device, property, config, converted, formatValue(value))
  }
  if (
    config.type === 'string' &&
    Array.isArray(config.values) &&
    !config.values.includes(converted as string)
  ) {
    return {
      ok: false,
      message: `Invalid value for ${describeTarget(device, property)}: expected one of ${config.values.join(', ')}, got ${formatValue(value)}`,
    }
  }
  return { ok: true, value: converted }
}

function checkRange(
  device: PropertyValueTarget,
  property: string,
  config: DevicePropertyConfig,
  n: number,
  given: string,
): PropertyValueCheck {
  const range = config.range
  if (Array.isArray(range) && (n < range[0] || n > range[1])) {
    return {
      ok: false,
      message: `Invalid value for ${describeTarget(device, property)}: expected a number between ${range[0]} and ${range[1]}, got ${given}`,
    }
  }
  return { ok: true, value: n }
}

function reject(
  device: PropertyValueTarget,
  property: string,
  type: DeclaredType,
  given: string,
): PropertyValueCheck {
  const expected =
    type === 'boolean'
      ? 'a boolean (on, off, true or false)'
      : type === 'number'
        ? 'a number'
        : 'a string'
  return {
    ok: false,
    message: `Invalid value for ${describeTarget(device, property)}: expected ${expected}, got ${given}`,
  }
}

function describeTarget(device: PropertyValueTarget, property: string): string {
  return device.name
    ? `property '${property}' of ${device.name}`
    : `property '${property}'`
}

function legacyNumber(value: Value): number {
  if (value.kind === 'number') return value.value
  if (value.kind === 'power') return value.value === 'on' ? 1 : 0
  const n = Number(value.value)
  return Number.isNaN(n) ? 0 : n
}
