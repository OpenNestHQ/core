import { RuleSyntaxError } from './ast.js'
import type { Condition, Literal, Operand, VariableName } from './ast.js'

type StaticType = 'number' | 'string' | 'time' | 'date' | 'list'

const VARIABLE_TYPES: Record<VariableName, readonly StaticType[]> = {
  'device.id': ['string'],
  'device.type': ['string'],
  'device.room': ['string'],
  'device.name': ['string'],
  'device.tags': ['list'],
  'device.owners': ['list'],
  action: ['string'],
  property: ['string'],
  method: ['string'],
  value: ['number', 'string'],
  time: ['time'],
  weekday: ['string'],
  date: ['date'],
}

const ORDERED: readonly StaticType[] = ['number', 'time', 'date']

/** Variables whose values form a closed set: any other string never matches. */
const CLOSED_VOCABULARIES: Partial<Record<VariableName, readonly string[]>> = {
  action: ['set', 'increment', 'read', 'invoke'],
  weekday: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
}

/**
 * Static checks: rejects comparisons that can never be true because of the
 * static types of their operands (e.g. `time > 5`, `device.type < 3`,
 * `time == 5`, `device.tags == vip`). The error column is the left operand's.
 */
export function checkCondition(condition: Condition): void {
  switch (condition.kind) {
    case 'or':
    case 'and':
      checkCondition(condition.left)
      checkCondition(condition.right)
      return
    case 'not':
      checkCondition(condition.operand)
      return
    case 'compare': {
      const { left, right, op } = condition
      rejectLiterals(left, [left, right])
      rejectList(left)
      rejectList(right)
      if (op === '==' || op === '!=') {
        checkVocabulary(left, right)
        checkVocabulary(right, left)
      }
      const common = intersect(typesOf(left), typesOf(right))
      if (op === '==' && common.length === 0) {
        throw impossible(
          left,
          `${describe(left)} can never equal ${describe(right)}`,
        )
      }
      if (
        op !== '==' &&
        op !== '!=' &&
        intersect(common, ORDERED).length === 0
      ) {
        throw impossible(
          left,
          `"${op}" needs two numbers, times or dates; got ${describe(left)} and ${describe(right)}`,
        )
      }
      return
    }
    case 'between': {
      const { subject, low, high } = condition
      rejectLiterals(subject, [subject, low, high])
      for (const operand of [subject, low, high]) rejectList(operand)
      const common = intersect(
        intersect(typesOf(subject), typesOf(low)),
        typesOf(high),
      )
      if (intersect(common, ORDERED).length === 0) {
        throw impossible(
          subject,
          `"between" needs numbers, times or dates of one type; got ${describe(subject)}, ${describe(low)} and ${describe(high)}`,
        )
      }
      return
    }
    case 'in': {
      const { left, right, negated } = condition
      if (right.kind === 'list') rejectLiterals(left, [left])
      rejectList(left)
      if (right.kind === 'list') {
        right.items.forEach((item, index) =>
          checkVocabulary(left, {
            kind: 'literal',
            value: item,
            column: right.itemColumns[index] ?? right.column,
          }),
        )
      }
      const itemTypes: StaticType[] =
        right.kind === 'var' ? ['string'] : right.items.map(item => item.type)
      if (
        !negated &&
        (right.kind === 'var' || right.items.length > 0) &&
        intersect(typesOf(left), itemTypes).length === 0
      ) {
        throw impossible(left, `${describe(left)} can never be in this list`)
      }
      return
    }
  }
}

/**
 * Rejects a string literal compared with a closed-vocabulary variable
 * (`action`, `weekday`) when it is not one of its values: the comparison
 * would silently never match. The error column is the literal's.
 */
function checkVocabulary(variable: Operand, literal: Operand): void {
  if (variable.kind !== 'var' || literal.kind !== 'literal') return
  const allowed = CLOSED_VOCABULARIES[variable.name]
  if (allowed === undefined || literal.value.type !== 'string') return
  if (allowed.includes(literal.value.value)) return
  throw new RuleSyntaxError(
    `Unknown ${variable.name} "${literal.value.value}" (expected one of ${allowed.join(', ')})`,
    literal.column,
  )
}

const KNOWN_VARIABLES =
  'device.id, device.type, device.room, device.name, device.tags, device.owners, action, property, method, value, args.<name>, time, weekday, date'

/**
 * Rejects a comparison with no variable on either side: its result never
 * depends on the action, so it is almost always a misspelled variable
 * (`proprety == temperature`). The error column is the left operand's.
 */
function rejectLiterals(left: Operand, operands: readonly Operand[]): void {
  if (operands.some(operand => operand.kind !== 'literal')) return
  throw new RuleSyntaxError(
    `compares two literals; did you mean a variable? (known: ${KNOWN_VARIABLES})`,
    left.column,
  )
}

function typesOf(operand: Operand): readonly StaticType[] {
  switch (operand.kind) {
    case 'var':
      return VARIABLE_TYPES[operand.name]
    case 'arg':
      return ['number', 'string']
    case 'literal':
      return [operand.value.type]
  }
}

function rejectList(operand: Operand): void {
  if (typesOf(operand).includes('list')) {
    throw new RuleSyntaxError(
      `${describe(operand)} is a list: use "x in ${describe(operand)}"`,
      operand.column,
    )
  }
}

function intersect(
  a: readonly StaticType[],
  b: readonly StaticType[],
): StaticType[] {
  return a.filter(type => b.includes(type))
}

function describe(operand: Operand): string {
  switch (operand.kind) {
    case 'var':
      return operand.name
    case 'arg':
      return `args.${operand.name}`
    case 'literal':
      return describeLiteral(operand.value)
  }
}

function describeLiteral(literal: Literal): string {
  switch (literal.type) {
    case 'number':
      return `the number ${literal.value}`
    case 'string':
      return `the string "${literal.value}"`
    case 'time': {
      const hh = String(Math.floor(literal.value / 60)).padStart(2, '0')
      const mm = String(literal.value % 60).padStart(2, '0')
      return `the time ${hh}:${mm}`
    }
    case 'date':
      return `the date ${literal.value}`
  }
}

function impossible(left: Operand, message: string): RuleSyntaxError {
  return new RuleSyntaxError(`Impossible comparison: ${message}`, left.column)
}
