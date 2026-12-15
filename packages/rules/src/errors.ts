/**
 * An invalid `middlewares:` section. The message is `<path>: <reason>`, e.g.
 * `middlewares[2].when: unknown variable "device.typ" (column 1)`.
 */
export class RulesConfigError extends Error {
  /** Where the problem is, e.g. `middlewares[2].config.max`. */
  readonly path: string
  /** 1-based column in the `when` text, for a condition syntax error. */
  readonly column?: number

  constructor(path: string, reason: string, column?: number) {
    super(`${path}: ${reason}`)
    this.name = 'RulesConfigError'
    this.path = path
    if (column !== undefined) this.column = column
  }
}
