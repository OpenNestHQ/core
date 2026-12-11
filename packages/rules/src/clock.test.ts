import { describe, it, expect } from 'vitest'
import { createClock } from './clock.js'

describe('createClock', () => {
  it('uses the configured timezone across a DST change', () => {
    let now = new Date('2026-03-29T00:30:00Z')
    const clock = createClock({ timezone: 'Europe/Paris', now: () => now })
    expect(clock.now()).toEqual({
      time: 90,
      weekday: 'sun',
      date: '2026-03-29',
    })
    now = new Date('2026-03-29T01:30:00Z')
    expect(clock.now()).toEqual({
      time: 3 * 60 + 30,
      weekday: 'sun',
      date: '2026-03-29',
    })
    now = new Date('2026-03-29T22:30:00Z')
    expect(clock.now()).toEqual({
      time: 30,
      weekday: 'mon',
      date: '2026-03-30',
    })
  })

  it('accepts explicitly undefined options (exactOptionalPropertyTypes)', () => {
    const inventory: { timezone?: string | undefined } = { timezone: undefined }
    const clock = createClock({ timezone: inventory.timezone, now: undefined })
    expect(clock.now().date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('rejects an invalid timezone', () => {
    expect(() => createClock({ timezone: 'Mars/Olympus' })).toThrow(RangeError)
    expect(() => createClock({ timezone: 'Mars/Olympus' })).toThrow(
      /Mars\/Olympus/,
    )
  })

  it('uses the real time by default', () => {
    const { time, weekday, date } = createClock({ timezone: 'UTC' }).now()
    expect(time).toBeGreaterThanOrEqual(0)
    expect(time).toBeLessThan(24 * 60)
    expect(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']).toContain(weekday)
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
