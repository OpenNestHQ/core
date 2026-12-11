/** A syntax or static-check error in a rule condition. */
export class RuleSyntaxError extends Error {
  /** 1-based column of the offending token in the source string. */
  readonly column: number

  constructor(message: string, column: number) {
    super(`${message} (column ${column})`)
    this.name = 'RuleSyntaxError'
    this.column = column
  }
}

/** A literal value. Times are minutes since midnight; dates are `YYYY-MM-DD`. */
export type Literal =
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'time'; value: number }
  | { type: 'date'; value: string }

/** The fixed variable vocabulary, `args.<name>` aside. */
export type VariableName =
  | 'device.id'
  | 'device.type'
  | 'device.room'
  | 'device.name'
  | 'device.tags'
  | 'device.owners'
  | 'action'
  | 'property'
  | 'method'
  | 'value'
  | 'time'
  | 'weekday'
  | 'date'

export type Operand =
  | { kind: 'var'; name: VariableName; column: number }
  | { kind: 'arg'; name: string; column: number }
  | { kind: 'literal'; value: Literal; column: number }

export type ComparisonOperator = '==' | '!=' | '<' | '>' | '<=' | '>='

/** Right-hand side of `in`: a list literal or a list variable (`device.tags`). */
export type InTarget =
  | { kind: 'list'; items: Literal[]; itemColumns: number[]; column: number }
  | { kind: 'var'; name: 'device.tags' | 'device.owners'; column: number }

/** A parsed and checked rule condition. Build it with `parseCondition`. */
export type Condition =
  | { kind: 'or'; left: Condition; right: Condition }
  | { kind: 'and'; left: Condition; right: Condition }
  | { kind: 'not'; operand: Condition }
  | { kind: 'compare'; op: ComparisonOperator; left: Operand; right: Operand }
  | { kind: 'in'; negated: boolean; left: Operand; right: InTarget }
  | { kind: 'between'; subject: Operand; low: Operand; high: Operand }
