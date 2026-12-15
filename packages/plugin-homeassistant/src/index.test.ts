import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { PLUGIN_API_VERSION } from '@opennest/devices'
import plugin, {
  HA_APPROVAL_CONFIG_SCHEMA,
  HA_CONFIG_SCHEMA,
  HADriver,
} from './index.js'

const INVENTORY_URL = new URL('../examples/inventory.ha.yaml', import.meta.url)

describe('@opennest/plugin-homeassistant', () => {
  it('default export is a valid plugin', () => {
    expect(plugin.apiVersion).toBe(PLUGIN_API_VERSION)
    expect(plugin.name).toBe('@opennest/plugin-homeassistant')
    expect(plugin.drivers.map(d => d.name)).toEqual(['homeassistant'])
    expect(plugin.drivers[0]!.create()).toBeInstanceOf(HADriver)
    expect(plugin.drivers[0]!.configSchema).toBe(HA_CONFIG_SCHEMA)
    expect(plugin.approvalChannels.map(c => c.name)).toEqual(['homeassistant'])
    expect(plugin.approvalChannels[0]!.configSchema).toBe(
      HA_APPROVAL_CONFIG_SCHEMA,
    )
  })

  it('the config schema accepts the example inventory and marks the token as a secret', () => {
    const inventory = yaml.load(readFileSync(INVENTORY_URL, 'utf-8')) as {
      plugins?: unknown
      drivers: Record<string, Record<string, unknown>>
    }
    expect(inventory.plugins).toEqual(['@opennest/plugin-homeassistant@^0.1.0'])
    const config = inventory.drivers['homeassistant']
    expect(config).toBeDefined()
    const keys = Object.keys(config!)
    const allowed = Object.keys(HA_CONFIG_SCHEMA.properties)
    for (const key of keys) expect(allowed).toContain(key)
    for (const key of HA_CONFIG_SCHEMA.required) expect(keys).toContain(key)
    for (const key of keys) expect(typeof config![key]).toBe('string')
    expect(HA_CONFIG_SCHEMA.properties.token.writeOnly).toBe(true)
  })
})
