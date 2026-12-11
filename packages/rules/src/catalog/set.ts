import type { Middleware } from '@opennest/vm'
import type { RuleBase } from './outcome.js'
import { applies, named, rewriteValue } from './outcome.js'
import type { Literal } from '../values.js'

/** `use: set` — rewrites the value of a `set`, or turns an `increment` into a set. */
export function setRule(
  base: RuleBase,
  config: { value: Literal },
): Middleware {
  return named(base, async (ctx, next) => {
    if (!applies(base, ctx)) return next()
    return rewriteValue(base, ctx, next, config.value)
  })
}
