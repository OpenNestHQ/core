import { describe, expect, it } from 'vitest'
import { MockDriver } from '../drivers/mock.js'
import { assertDriver, assertPlugin } from './check.js'
import { PluginLoadError } from './errors.js'

const source = './plugin.mjs'

function plugin(overrides: Record<string, unknown> = {}) {
  return { apiVersion: 1, name: '@acme/plugin', ...overrides }
}

function driversEntry(overrides: Record<string, unknown> = {}) {
  return { name: 'acme', create: () => new MockDriver(), ...overrides }
}

function driver(overrides: Record<string, unknown> = {}) {
  const noop = async () => {}
  return {
    name: 'acme',
    init: noop,
    close: noop,
    getProperty: noop,
    setProperty: noop,
    executeAction: noop,
    ...overrides,
  }
}

// The message of the PluginLoadError thrown by `run`.
function rejection(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(PluginLoadError)
    return (error as Error).message
  }
  throw new Error('expected a PluginLoadError')
}

describe('assertPlugin', () => {
  it('accepts a valid plugin', () => {
    const value = plugin({ drivers: [driversEntry()] })
    expect(assertPlugin(value, source)).toBe(value)
    const withoutDrivers = plugin()
    expect(assertPlugin(withoutDrivers, source)).toBe(withoutDrivers)
  })

  it('rejects a non-object default export', () => {
    for (const value of [undefined, null, 'plugin', 1, [], () => {}]) {
      expect(rejection(() => assertPlugin(value, source))).toContain(source)
    }
  })

  it('rejects an apiVersion mismatch naming both versions', () => {
    expect(
      rejection(() => assertPlugin(plugin({ apiVersion: 2 }), source)),
    ).toBe(
      'plugin ./plugin.mjs has apiVersion 2, this version of @opennest/devices expects 1',
    )
  })

  it('quotes a string apiVersion in the mismatch message', () => {
    expect(
      rejection(() => assertPlugin(plugin({ apiVersion: '1' }), source)),
    ).toBe(
      'plugin ./plugin.mjs has apiVersion "1", this version of @opennest/devices expects 1',
    )
  })

  it('reports the apiVersion before keys added by a newer version', () => {
    const value = plugin({ apiVersion: 2, middlewares: [] })
    expect(rejection(() => assertPlugin(value, source))).toContain('expects 1')
  })

  it('rejects a missing or empty name', () => {
    for (const name of [undefined, '', 3]) {
      const message = rejection(() => assertPlugin(plugin({ name }), source))
      expect(message).toContain(source)
      expect(message).toContain('name')
    }
  })

  it('rejects unknown top-level keys such as middlewares', () => {
    const value = plugin({ middlewares: [] })
    expect(rejection(() => assertPlugin(value, source))).toBe(
      'plugin ./plugin.mjs declares "middlewares", not supported by this version of @opennest/devices',
    )
  })

  it('rejects drivers that is not an array', () => {
    const value = plugin({ drivers: { acme: driversEntry() } })
    expect(rejection(() => assertPlugin(value, source))).toContain('drivers')
  })

  it('rejects a drivers entry that is not an object', () => {
    const value = plugin({ drivers: [null] })
    expect(rejection(() => assertPlugin(value, source))).toContain('drivers[0]')
  })

  it('rejects a drivers entry without a name', () => {
    const value = plugin({ drivers: [driversEntry({ name: '' })] })
    expect(rejection(() => assertPlugin(value, source))).toContain('drivers[0]')
  })

  it('rejects a drivers entry without a create function', () => {
    const value = plugin({ drivers: [{ name: 'acme' }] })
    const message = rejection(() => assertPlugin(value, source))
    expect(message).toContain('@acme/plugin')
    expect(message).toContain('acme')
    expect(message).toContain('create')
  })

  it('accepts a drivers entry with an object configSchema', () => {
    const value = plugin({
      drivers: [driversEntry({ configSchema: { type: 'object' } })],
    })
    expect(assertPlugin(value, source)).toBe(value)
  })

  it('rejects a configSchema that is an array or null', () => {
    for (const configSchema of [[], null]) {
      const value = plugin({ drivers: [driversEntry({ configSchema })] })
      const message = rejection(() => assertPlugin(value, source))
      expect(message).toContain('@acme/plugin')
      expect(message).toContain('"acme"')
      expect(message).toContain('configSchema')
    }
  })
})

describe('assertDriver', () => {
  it('accepts a driver exposing every required member', () => {
    const value = driver()
    expect(assertDriver(value, '@acme/plugin', 'acme')).toBe(value)
    const instance = new MockDriver()
    expect(assertDriver(instance, '@acme/plugin', 'acme')).toBe(instance)
  })

  it('rejects a driver that is not an object', () => {
    const message = rejection(() =>
      assertDriver(undefined, '@acme/plugin', 'acme'),
    )
    expect(message).toContain('@acme/plugin')
    expect(message).toContain('"acme"')
  })

  it('rejects a driver missing executeAction', () => {
    const value = driver({ executeAction: undefined })
    const message = rejection(() => assertDriver(value, '@acme/plugin', 'acme'))
    expect(message).toContain('@acme/plugin')
    expect(message).toContain('"acme"')
    expect(message).toContain('executeAction')
  })

  it('names the first missing member', () => {
    const value = driver({ name: undefined, close: undefined })
    const message = rejection(() => assertDriver(value, '@acme/plugin', 'acme'))
    expect(message).toContain('"name"')
    expect(message).not.toContain('"close"')
  })
})

describe('assertPlugin approvalChannels', () => {
  const create = () => ({ channel: {}, approvers: [] })

  it('accepts a plugin with only approval channels', () => {
    const value = plugin({ approvalChannels: [{ name: 'push', create }] })
    expect(assertPlugin(value, source)).toBe(value)
  })

  it.each([
    ['not an array', {}],
    ['not an object', ['push']],
    ['no create', [{ name: 'push' }]],
    ['non-string name', [{ name: 3, create }]],
    ['empty name', [{ name: '', create }]],
    ['reserved name', [{ name: 'elicitation', create }]],
    ['unknown key', [{ name: 'push', create, extra: 1 }]],
    ['bad configSchema', [{ name: 'push', create, configSchema: [] }]],
  ])('rejects %s', (_label, approvalChannels) => {
    expect(() => assertPlugin(plugin({ approvalChannels }), source)).toThrow(
      PluginLoadError,
    )
  })
})
