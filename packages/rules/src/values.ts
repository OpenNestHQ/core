import type { Value } from '@opennest/lang-core'

/** A value written in a rule (`set: 30`, `set: on`). */
export type Literal = number | string

/** number → `number`; `on` / `off` → `power`; any other string → `string`. */
export function literalToValue(literal: Literal): Value {
  if (typeof literal === 'number') return { kind: 'number', value: literal }
  if (literal === 'on' || literal === 'off') {
    return { kind: 'power', value: literal }
  }
  return { kind: 'string', value: literal }
}

/** The literal of a DSL value: numbers stay numbers, everything else is its text. */
export function valueToLiteral(value: Value): Literal {
  return value.value
}

/** An increment delta as a signed string: `+5`, `-2`. */
export function signedDelta(value: Value): string {
  if (value.kind === 'number' && value.value >= 0) return `+${value.value}`
  return String(value.value)
}
