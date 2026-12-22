import { describe, expect, it } from 'vitest'
import type { HAValueContract } from './values.js'
import {
  mapGetValue,
  mapSetValue,
  scalePair,
  verifyTimeoutMs,
} from './values.js'

describe('scale', () => {
  const brightness: HAValueContract = {
    type: 'number',
    range: [0, 100],
    scale: [0, 255],
  }
  const volume: HAValueContract = {
    type: 'number',
    range: [0, 100],
    scale: [0, 1],
  }

  it('converts a HA value to the OpenNest range on get', () => {
    expect(mapGetValue(255, brightness, 'p')).toBe(100)
    expect(mapGetValue(0, brightness, 'p')).toBe(0)
    expect(mapGetValue(128, brightness, 'p')).toBe(50)
    expect(mapGetValue(0.3, volume, 'p')).toBe(30)
  })

  it('never reads a HA value above the scale minimum as the range minimum', () => {
    expect(mapGetValue(1, brightness, 'p')).toBe(1)
    expect(mapGetValue(2, brightness, 'p')).toBe(1)
  })

  it('coerces a numeric string before converting it', () => {
    expect(mapGetValue('128', brightness, 'p')).toBe(50)
  })

  it('passes absent data through', () => {
    expect(mapGetValue(null, brightness, 'p')).toBeNull()
  })

  it('does not clamp a HA value outside the scale', () => {
    expect(mapGetValue(510, brightness, 'p')).toBe(200)
  })

  it('converts an OpenNest value to an integer on a wider HA scale', () => {
    expect(mapSetValue(30, brightness, 'p')).toBe(77)
    expect(mapSetValue(0, brightness, 'p')).toBe(0)
    expect(mapSetValue(100, brightness, 'p')).toBe(255)
  })

  it('keeps decimals on a narrower HA scale', () => {
    expect(mapSetValue(30, volume, 'p')).toBe(0.3)
    expect(mapSetValue(33, volume, 'p')).toBe(0.33)
  })

  it('reads back every integer it writes', () => {
    for (const contract of [brightness, volume]) {
      for (let value = 0; value <= 100; value++) {
        const written = mapSetValue(value, contract, 'p')
        expect(mapGetValue(written, contract, 'p')).toBe(value)
      }
    }
  })

  it('is ignored when the range is missing or unusable', () => {
    const noRange: HAValueContract = { type: 'number', scale: [0, 255] }
    const emptyRange: HAValueContract = {
      type: 'number',
      range: [0, 0],
      scale: [0, 255],
    }
    expect(mapGetValue(128, noRange, 'p')).toBe(128)
    expect(mapGetValue(128, emptyRange, 'p')).toBe(128)
    expect(mapSetValue(30, noRange, 'p')).toBe(30)
  })
})

describe('scalePair', () => {
  it('accepts two finite numbers with min < max', () => {
    expect(scalePair([0, 255])).toEqual([0, 255])
  })

  it('rejects anything else', () => {
    expect(scalePair([255, 0])).toBeUndefined()
    expect(scalePair([0])).toBeUndefined()
    expect(scalePair(['0', 255])).toBeUndefined()
    expect(scalePair([0, Infinity])).toBeUndefined()
    expect(scalePair('x')).toBeUndefined()
  })
})

describe('verifyTimeoutMs', () => {
  it('converts seconds within (0, 30] to milliseconds', () => {
    expect(verifyTimeoutMs(20)).toBe(20000)
    expect(verifyTimeoutMs(30)).toBe(30000)
    expect(verifyTimeoutMs(0.5)).toBe(500)
  })

  it('rejects anything else', () => {
    for (const value of [30.5, 60, 0, '20', undefined]) {
      expect(verifyTimeoutMs(value)).toBeUndefined()
    }
  })
})
