import type { Middleware } from '@opennest/vm'
import { block } from '@opennest/vm'
import type { RuleBase } from './outcome.js'
import { applies, named, nextAndRecord } from './outcome.js'

export interface ClampConfig {
  min?: number
  max?: number
}

/**
 * `use: clamp` — caps a numeric `set` value to `[min, max]`. An increment it
 * matches is blocked (the device is never read, so `+=` cannot bypass the
 * cap). A non-number `set` value is left unchanged.
 */
export function clampRule(base: RuleBase, config: ClampConfig): Middleware {
  const { min, max } = config
  return named(base, async (ctx, next) => {
    if (!applies(base, ctx)) return next()
    const action = ctx.action
    if (action.kind === 'increment_property') {
      const { property } = action
      return block(
        `${property} is capped by rule "${base.name}": use an absolute value, e.g. ${property} = ${max ?? min}`,
      )
    }
    if (action.kind !== 'set_property' || action.value.kind !== 'number') {
      return next()
    }
    const requested = action.value.value
    let applied = requested
    if (max !== undefined && applied > max) applied = max
    if (min !== undefined && applied < min) applied = min
    if (applied === requested) return next()
    ctx.action = { ...action, value: { kind: 'number', value: applied } }
    return nextAndRecord(base, ctx, next, {
      deviceId: action.device.id,
      property: action.property,
      requested,
      applied,
      rule: base.name,
    })
  })
}
