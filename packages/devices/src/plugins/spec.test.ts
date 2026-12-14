import { describe, expect, it } from 'vitest'
import { PluginLoadError } from './errors.js'
import { isPathEntry, parsePluginSpec } from './spec.js'

describe('parsePluginSpec', () => {
  it.each([
    'C:\\plugins\\x.mjs',
    'c:/plugins/x.mjs',
    '.\\x.mjs',
    '..\\p\\x.mjs',
  ])('explains Windows-style paths (%s)', entry => {
    expect(() => parsePluginSpec(entry)).toThrow(
      `plugin path "${entry}" must use forward slashes and start with ./, ../ or /`,
    )
  })

  it('parses a bare name', () => {
    expect(parsePluginSpec('opennest-zigbee')).toEqual({
      name: 'opennest-zigbee',
    })
  })

  it('parses a scoped name without range', () => {
    expect(parsePluginSpec('@acme/x')).toEqual({ name: '@acme/x' })
  })

  it('parses name@range and @scope/name@range', () => {
    expect(parsePluginSpec('opennest-zigbee@1.2.0')).toEqual({
      name: 'opennest-zigbee',
      range: '1.2.0',
    })
    expect(parsePluginSpec('@opennest/plugin-homeassistant@^0.1.0')).toEqual({
      name: '@opennest/plugin-homeassistant',
      range: '^0.1.0',
    })
  })

  it.each([
    'Foo',
    'foo/../../bar',
    '@scope',
    '.hidden',
    '_x',
    'a'.repeat(215),
    '@acme/x/sub',
  ])('rejects the name %s', entry => {
    expect(() => parsePluginSpec(entry)).toThrow(PluginLoadError)
    expect(() => parsePluginSpec(entry)).toThrow(
      `invalid plugin name "${entry}" in "${entry}"`,
    )
  })

  it.each(['@acme/x@', '@acme/x@not-a-range'])(
    'rejects the range in %s',
    entry => {
      const range = entry.slice(entry.lastIndexOf('@') + 1)
      expect(() => parsePluginSpec(entry)).toThrow(PluginLoadError)
      expect(() => parsePluginSpec(entry)).toThrow(
        `invalid version range "${range}" in "${entry}"`,
      )
    },
  )

  it('accepts a name of 214 characters', () => {
    const name = 'a'.repeat(214)
    expect(parsePluginSpec(name)).toEqual({ name })
  })
})

describe('isPathEntry', () => {
  it('recognises path entries', () => {
    expect(isPathEntry('./a')).toBe(true)
    expect(isPathEntry('../a')).toBe(true)
    expect(isPathEntry('/a')).toBe(true)
    expect(isPathEntry('@acme/x')).toBe(false)
    expect(isPathEntry('a')).toBe(false)
  })
})
