import { RuleSyntaxError } from './ast.js'
import type { ComparisonOperator } from './ast.js'

export type Token =
  | { kind: 'word'; text: string; column: number }
  | { kind: 'string'; value: string; column: number }
  | { kind: 'number'; value: number; column: number }
  | { kind: 'time'; value: number; column: number }
  | { kind: 'date'; value: string; column: number }
  | { kind: 'op'; op: ComparisonOperator; column: number }
  | { kind: 'punct'; text: '(' | ')' | '[' | ']' | ','; column: number }
  | { kind: 'eof'; column: number }

const WORD_CHAR = /[A-Za-z0-9_.:-]/
const NUMBER = /^-?\d+(\.\d+)?$/
/** A word starting like a number must be a valid number, time or date. */
const NUMBER_LIKE = /^-?\d/
const TIME_SHAPE = /^\d+:\d+$/
const TIME = /^(\d{2}):(\d{2})$/
const DATE_SHAPE = /^\d+-\d+-\d+$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** Splits a condition into tokens. Columns are 1-based. */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i] as string
    const column = i + 1
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++
      continue
    }
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === ',') {
      tokens.push({ kind: 'punct', text: ch, column })
      i++
      continue
    }
    const two = source.slice(i, i + 2)
    if (two === '==' || two === '!=' || two === '<=' || two === '>=') {
      tokens.push({ kind: 'op', op: two, column })
      i += 2
      continue
    }
    if (ch === '<' || ch === '>') {
      tokens.push({ kind: 'op', op: ch, column })
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      const end = source.indexOf(ch, i + 1)
      if (end === -1) throw new RuleSyntaxError('Unterminated string', column)
      tokens.push({ kind: 'string', value: source.slice(i + 1, end), column })
      i = end + 1
      continue
    }
    if (WORD_CHAR.test(ch)) {
      let end = i + 1
      while (end < source.length && WORD_CHAR.test(source[end] as string)) end++
      tokens.push(classify(source.slice(i, end), column))
      i = end
      continue
    }
    throw new RuleSyntaxError(`Unexpected character "${ch}"`, column)
  }
  tokens.push({ kind: 'eof', column: source.length + 1 })
  return tokens
}

function classify(text: string, column: number): Token {
  if (NUMBER.test(text)) return { kind: 'number', value: Number(text), column }
  if (TIME_SHAPE.test(text)) {
    const match = TIME.exec(text)
    const hours = Number(match?.[1])
    const minutes = Number(match?.[2])
    if (!match || hours > 23 || minutes > 59) {
      throw new RuleSyntaxError(
        `Malformed time "${text}" (expected HH:MM, 00:00 to 23:59)`,
        column,
      )
    }
    return { kind: 'time', value: hours * 60 + minutes, column }
  }
  if (DATE_SHAPE.test(text)) {
    if (!isValidDate(text)) {
      throw new RuleSyntaxError(
        `Malformed date "${text}" (expected a real YYYY-MM-DD date)`,
        column,
      )
    }
    return { kind: 'date', value: text, column }
  }
  if (NUMBER_LIKE.test(text)) {
    throw new RuleSyntaxError(
      `Malformed number "${text}" (expected a number such as 19 or -2.5, a time HH:MM or a date YYYY-MM-DD)`,
      column,
    )
  }
  return { kind: 'word', text, column }
}

function isValidDate(text: string): boolean {
  const match = DATE.exec(text)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const daysInMonth =
    [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0
  return day <= daysInMonth
}
