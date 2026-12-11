import type { Middleware } from '@opennest/vm'
import { block } from '@opennest/vm'
import type { RuleBase } from './outcome.js'
import { applies, named } from './outcome.js'

/** `use: block` — a blocked outcome with `reason`. */
export function blockRule(
  base: RuleBase,
  config: { reason: string },
): Middleware {
  return named(base, async (ctx, next) => {
    if (!applies(base, ctx)) return next()
    return block(config.reason)
  })
}
