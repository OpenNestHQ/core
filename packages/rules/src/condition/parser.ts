import { RuleSyntaxError } from './ast.js'
import type {
  Condition,
  InTarget,
  Literal,
  Operand,
  VariableName,
} from './ast.js'
import { tokenize } from './lexer.js'
import type { Token } from './lexer.js'
import { checkCondition } from './check.js'

export { RuleSyntaxError }

const KEYWORDS = new Set(['and', 'or', 'not', 'in', 'between'])

const VARIABLES: ReadonlySet<string> = new Set<VariableName>([
  'device.id',
  'device.type',
  'device.room',
  'device.name',
  'device.tags',
  'device.owners',
  'action',
  'property',
  'method',
  'value',
  'time',
  'weekday',
  'date',
])

/**
 * Parses a rule condition and runs its static checks.
 * Throws `RuleSyntaxError` with the 1-based column of the problem.
 */
export function parseCondition(source: string): Condition {
  const condition = new Parser(tokenize(source)).parse()
  checkCondition(condition)
  return condition
}

class Parser {
  private index = 0

  constructor(private readonly tokens: Token[]) {}

  parse(): Condition {
    const condition = this.parseOr()
    const token = this.peek()
    if (token.kind !== 'eof') throw unexpected(token)
    return condition
  }

  private parseOr(): Condition {
    let left = this.parseAnd()
    while (this.isKeyword('or')) {
      this.index++
      left = { kind: 'or', left, right: this.parseAnd() }
    }
    return left
  }

  private parseAnd(): Condition {
    let left = this.parseNot()
    while (this.isKeyword('and')) {
      this.index++
      left = { kind: 'and', left, right: this.parseNot() }
    }
    return left
  }

  private parseNot(): Condition {
    if (this.isKeyword('not')) {
      this.index++
      return { kind: 'not', operand: this.parseNot() }
    }
    return this.parsePrimary()
  }

  private parsePrimary(): Condition {
    const token = this.peek()
    if (token.kind === 'punct' && token.text === '(') {
      this.index++
      const inner = this.parseOr()
      this.expectPunct(')')
      return inner
    }
    return this.parseComparison()
  }

  private parseComparison(): Condition {
    const left = this.parseOperand()
    const token = this.peek()
    if (token.kind === 'op') {
      this.index++
      return { kind: 'compare', op: token.op, left, right: this.parseOperand() }
    }
    if (this.isKeyword('in')) {
      this.index++
      return { kind: 'in', negated: false, left, right: this.parseInTarget() }
    }
    if (this.isKeyword('not')) {
      this.index++
      if (!this.isKeyword('in'))
        throw unexpected(this.peek(), '"in" after "not"')
      this.index++
      return { kind: 'in', negated: true, left, right: this.parseInTarget() }
    }
    if (this.isKeyword('between')) {
      this.index++
      const low = this.parseOperand()
      if (!this.isKeyword('and'))
        throw unexpected(this.peek(), '"and" in "between … and …"')
      this.index++
      return { kind: 'between', subject: left, low, high: this.parseOperand() }
    }
    throw unexpected(
      token,
      'a comparison operator, "in", "not in" or "between"',
    )
  }

  private parseInTarget(): InTarget {
    const token = this.peek()
    if (token.kind === 'punct' && token.text === '[') {
      this.index++
      const items: Literal[] = []
      const itemColumns: number[] = []
      const pushItem = () => {
        itemColumns.push(this.peek().column)
        items.push(this.parseLiteral())
      }
      if (!this.isPunct(']')) {
        pushItem()
        while (this.isPunct(',')) {
          this.index++
          pushItem()
        }
      }
      this.expectPunct(']')
      return { kind: 'list', items, itemColumns, column: token.column }
    }
    const operand = this.parseOperand()
    if (
      operand.kind === 'var' &&
      (operand.name === 'device.tags' || operand.name === 'device.owners')
    ) {
      return { kind: 'var', name: operand.name, column: operand.column }
    }
    throw new RuleSyntaxError(
      'Expected a list ([a, b]), device.tags or device.owners after "in"',
      operand.column,
    )
  }

  private parseLiteral(): Literal {
    const operand = this.parseOperand()
    if (operand.kind !== 'literal') {
      throw new RuleSyntaxError(
        'Lists may only contain literals, not variables',
        operand.column,
      )
    }
    return operand.value
  }

  private parseOperand(): Operand {
    const token = this.peek()
    const column = token.column
    switch (token.kind) {
      case 'number':
      case 'time':
      case 'date':
        this.index++
        return {
          kind: 'literal',
          value: { type: token.kind, value: token.value } as Literal,
          column,
        }
      case 'string':
        this.index++
        return {
          kind: 'literal',
          value: { type: 'string', value: token.value },
          column,
        }
      case 'word': {
        if (KEYWORDS.has(token.text))
          throw unexpected(token, 'a value or a variable')
        this.index++
        return wordOperand(token.text, column)
      }
      default:
        throw unexpected(token, 'a value or a variable')
    }
  }

  private peek(): Token {
    return (
      this.tokens[this.index] ?? (this.tokens[this.tokens.length - 1] as Token)
    )
  }

  private isKeyword(word: string): boolean {
    const token = this.peek()
    return token.kind === 'word' && token.text === word
  }

  private isPunct(text: string): boolean {
    const token = this.peek()
    return token.kind === 'punct' && token.text === text
  }

  private expectPunct(text: ')' | ']'): void {
    if (!this.isPunct(text)) throw unexpected(this.peek(), `"${text}"`)
    this.index++
  }
}

function wordOperand(text: string, column: number): Operand {
  if (VARIABLES.has(text))
    return { kind: 'var', name: text as VariableName, column }
  if (text === 'device' || text.startsWith('device.')) {
    throw new RuleSyntaxError(
      `Unknown variable "${text}" (expected device.id, device.type, device.room, device.name, device.tags or device.owners)`,
      column,
    )
  }
  if (text === 'args' || text.startsWith('args.')) {
    const name = text.slice('args.'.length)
    if (text === 'args' || !/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new RuleSyntaxError(
        `Invalid variable "${text}" (expected args.<name>)`,
        column,
      )
    }
    return { kind: 'arg', name, column }
  }
  return { kind: 'literal', value: { type: 'string', value: text }, column }
}

function describe(token: Token): string {
  switch (token.kind) {
    case 'eof':
      return 'end of input'
    case 'word':
      return `"${token.text}"`
    case 'op':
      return `"${token.op}"`
    case 'punct':
      return `"${token.text}"`
    case 'string':
      return 'a quoted string'
    default:
      return `a ${token.kind}`
  }
}

function unexpected(token: Token, expected?: string): RuleSyntaxError {
  const message = `Unexpected ${describe(token)}${expected ? `, expected ${expected}` : ''}`
  return new RuleSyntaxError(message, token.column)
}
