import type {
  ComparisonOperator,
  Condition,
  InTarget,
  Literal,
  Operand,
} from './ast.js'
import type { Facts } from './facts.js'

/** A runtime value; `undefined` means the variable has no value for this action. */
type Resolved = Literal | { type: 'list'; value: readonly string[] } | undefined

/**
 * Evaluates a condition against the facts of an action. A comparison that
 * uses a variable with no value (e.g. `value` on a read) is false, `!=`
 * included; values of different types are never equal.
 */
export function evaluateCondition(condition: Condition, facts: Facts): boolean {
  switch (condition.kind) {
    case 'or':
      return (
        evaluateCondition(condition.left, facts) ||
        evaluateCondition(condition.right, facts)
      )
    case 'and':
      return (
        evaluateCondition(condition.left, facts) &&
        evaluateCondition(condition.right, facts)
      )
    case 'not':
      return !evaluateCondition(condition.operand, facts)
    case 'compare':
      return compare(
        condition.op,
        resolve(condition.left, facts),
        resolve(condition.right, facts),
      )
    case 'in': {
      const left = resolve(condition.left, facts)
      const items = listItems(condition.right, facts)
      if (left === undefined || left.type === 'list' || items === undefined)
        return false
      const found = items.some(item => equal(left, item))
      return condition.negated ? !found : found
    }
    case 'between':
      return between(
        resolve(condition.subject, facts),
        resolve(condition.low, facts),
        resolve(condition.high, facts),
      )
  }
}

function resolve(operand: Operand, facts: Facts): Resolved {
  switch (operand.kind) {
    case 'literal':
      return operand.value
    case 'arg':
      return scalar(facts.args.get(operand.name))
    case 'var':
      switch (operand.name) {
        case 'device.id':
          return { type: 'string', value: facts.device.id }
        case 'device.type':
          return { type: 'string', value: facts.device.type }
        case 'device.room':
          return { type: 'string', value: facts.device.room }
        case 'device.name':
          return { type: 'string', value: facts.device.name }
        case 'device.tags':
          return { type: 'list', value: facts.device.tags }
        case 'device.owners':
          return { type: 'list', value: facts.device.owners }
        case 'action':
          return { type: 'string', value: facts.action }
        case 'property':
          return scalar(facts.property)
        case 'method':
          return scalar(facts.method)
        case 'value':
          return scalar(facts.value)
        case 'time':
          return { type: 'time', value: facts.time }
        case 'weekday':
          return { type: 'string', value: facts.weekday }
        case 'date':
          return { type: 'date', value: facts.date }
      }
  }
}

function scalar(value: number | string | undefined): Resolved {
  if (value === undefined) return undefined
  return typeof value === 'number'
    ? { type: 'number', value }
    : { type: 'string', value }
}

function listItems(
  target: InTarget,
  facts: Facts,
): readonly Literal[] | undefined {
  if (target.kind === 'list') return target.items
  const values =
    target.name === 'device.tags' ? facts.device.tags : facts.device.owners
  return values.map(value => ({ type: 'string', value }))
}

function equal(a: Literal, b: Literal): boolean {
  return a.type === b.type && a.value === b.value
}

type Ordered = Extract<Literal, { type: 'number' | 'time' | 'date' }>

function isOrdered(value: Resolved): value is Ordered {
  return (
    value !== undefined &&
    (value.type === 'number' || value.type === 'time' || value.type === 'date')
  )
}

/** -1, 0 or 1 when `a` and `b` are ordered values of one type, else undefined. */
function order(a: Resolved, b: Resolved): number | undefined {
  if (!isOrdered(a) || !isOrdered(b) || a.type !== b.type) return undefined
  if (a.value < b.value) return -1
  return a.value > b.value ? 1 : 0
}

function compare(
  op: ComparisonOperator,
  left: Resolved,
  right: Resolved,
): boolean {
  if (left === undefined || right === undefined) return false
  if (left.type === 'list' || right.type === 'list') return false
  if (op === '==') return equal(left, right)
  if (op === '!=') return !equal(left, right)
  const sign = order(left, right)
  if (sign === undefined) return false
  switch (op) {
    case '<':
      return sign < 0
    case '>':
      return sign > 0
    case '<=':
      return sign <= 0
    case '>=':
      return sign >= 0
  }
}

/**
 * Numbers and dates: inclusive on both ends. Times: `[low, high)`, wrapping
 * past midnight when `low > high`; `low == high` matches nothing.
 */
function between(subject: Resolved, low: Resolved, high: Resolved): boolean {
  const fromLow = order(subject, low)
  const toHigh = order(subject, high)
  if (fromLow === undefined || toHigh === undefined) return false
  if (subject?.type === 'time') {
    const span = order(low, high) as number
    if (span < 0) return fromLow >= 0 && toHigh < 0
    if (span > 0) return fromLow >= 0 || toHigh < 0
    return false
  }
  return fromLow >= 0 && toHigh <= 0
}
