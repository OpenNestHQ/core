import { describe, it, expect } from 'vitest'
import { AdjustmentLog } from './adjustments.js'
import type { Adjustment } from './adjustments.js'

function adjustment(overrides: Partial<Adjustment> = {}): Adjustment {
  return {
    deviceId: 'thermostat_office',
    property: 'temperature',
    requested: 28,
    applied: 24,
    rule: 'rule:0:clamp',
    ...overrides,
  }
}

describe('AdjustmentLog', () => {
  it('dedupes on program, statement, device, property and rule', () => {
    const log = new AdjustmentLog()
    log.record('p1', 0, adjustment())
    log.record('p1', 0, adjustment())
    log.record('p1', 1, adjustment())
    log.record('p1', 0, adjustment({ deviceId: 'thermostat_bedroom' }))
    log.record('p1', 0, adjustment({ rule: 'rule:1:set' }))
    // one `@if` shares a cursor: two properties of one device are both kept
    log.record('p1', 0, adjustment({ property: 'target' }))
    log.record('p2', 0, adjustment())
    expect(log.take('p1')).toHaveLength(5)
    expect(log.take('p2')).toHaveLength(1)
  })

  it('take empties the program, and a replayed rewrite stays deduped', () => {
    const log = new AdjustmentLog()
    log.record('p1', 0, adjustment())
    expect(log.take('p1')).toEqual([adjustment()])
    expect(log.take('p1')).toEqual([])
    log.record('p1', 0, adjustment())
    expect(log.take('p1')).toEqual([])
    expect(log.take('unknown')).toEqual([])
  })

  it('keeps at most the 32 most recent programs', () => {
    const log = new AdjustmentLog()
    for (let i = 0; i < 33; i++) log.record(`p${i}`, 0, adjustment())
    expect(log.take('p0')).toEqual([])
    expect(log.take('p1')).toHaveLength(1)
    expect(log.take('p32')).toHaveLength(1)
  })
})
