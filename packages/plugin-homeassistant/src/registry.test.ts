import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { DeviceRegistry } from '@opennest/devices'
import type { InventoryYaml } from '@opennest/devices'
import plugin, { HA_CONFIG_SCHEMA, HADriver } from './index.js'

const registries: DeviceRegistry[] = []

// Builds a registry with the plugin passed in options; closed after each test
// so no websocket reconnection loop outlives it.
function build(text: string): DeviceRegistry {
  const registry = new DeviceRegistry(yaml.load(text) as InventoryYaml, {
    plugins: [plugin],
  })
  registries.push(registry)
  return registry
}

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'opennest-plugin-ha-'))
})

afterEach(async () => {
  await Promise.all(registries.splice(0).map(registry => registry.close()))
  rmSync(tempDir, { recursive: true, force: true })
})

describe('HA binding validation at load', () => {
  const HA_YAML_HEADER = `
drivers:
  homeassistant:
    url: http://ha.local:8123
    token: test-token

rooms:
  - living_room
`

  it('should throw at load on an invalid new format binding', () => {
    const text = `${HA_YAML_HEADER}
devices:
  - id: ha_switch
    type: switch
    room: living_room
    name: HA Switch
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
        get:
          kind: levitate
    actions: []
`
    expect(() => build(text)).toThrow(
      /Invalid HA binding for device "ha_switch", property "power": unknown get kind "levitate"/,
    )
  })

  it('should throw at load on an orphan action placeholder', () => {
    const text = `${HA_YAML_HEADER}
devices:
  - id: ha_thermostat
    type: thermostat
    room: living_room
    name: HA Thermostat
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
    actions:
      boost:
        kind: script
        script: script.boost
        fields:
          minutes: $minuts
        parameters:
          - name: minutes
            type: number
`
    expect(() => build(text)).toThrow(
      /device "ha_thermostat", action "boost".*orphan placeholder "\$minuts"/,
    )
  })

  it('should load a registry with valid new format bindings', () => {
    const text = `${HA_YAML_HEADER}
devices:
  - id: ha_switch
    type: switch
    room: living_room
    name: HA Switch
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
        get:
          kind: state
        set:
          kind: inferred
      away:
        set:
          kind: script
          script: script.set_away
          fields:
            mode: $value
    actions:
      boost:
        kind: script
        script: script.boost
        fields:
          minutes: $minutes
        parameters:
          - name: minutes
            type: number
`
    const registry = build(text)
    expect(registry.getDevice('ha_switch')).toBeDefined()
  })

  it('should not validate old flat format bindings at load', () => {
    const text = `${HA_YAML_HEADER}
devices:
  - id: ha_switch
    type: switch
    room: living_room
    name: HA Switch
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
        set_service: bad_format_no_dot
    actions:
      play:
        service: media_player.media_play
`
    expect(build(text)).toBeInstanceOf(DeviceRegistry)
  })
})

describe('DeviceRegistry with the plugin', () => {
  it('loads through DeviceRegistry with the plugin passed in options', async () => {
    const path = join(tempDir, 'inventory.yaml')
    writeFileSync(
      path,
      `
drivers:
  homeassistant:
    url: http://ha.local:8123
    token: test-token
rooms:
  - living_room
devices:
  - id: ha_switch
    type: switch
    room: living_room
    name: HA Switch
    driver: homeassistant
    properties:
      power:
        type: boolean
        entity: switch.living_room
    actions: []
`,
      'utf-8',
    )
    const registry = await DeviceRegistry.load(path, { plugins: [plugin] })
    registries.push(registry)
    const device = registry.getDevice('ha_switch')!
    expect(device.driver).toBeInstanceOf(HADriver)
    expect(device.driver).toBe(registry.getDriver('homeassistant'))
    expect(registry.getDriverSchemas()['homeassistant']).toBe(HA_CONFIG_SCHEMA)
  })
})

describe('HA approval channel from the registry', () => {
  it('provides the homeassistant approval channel', () => {
    const registry = build(`
drivers:
  homeassistant:
    url: http://ha.local:8123
    token: test-token
rooms: [living_room]
devices: []
`)

    const factory = registry.getApprovalChannelFactories().get('homeassistant')

    expect(factory?.plugin).toBe('@opennest/plugin-homeassistant')
    const instance = factory!.entry.create({
      config: { approvers: { alice: 'notify.mobile_app_alice' } },
      inventory: registry.getInventory(),
    })
    expect(instance.channel.name).toBe('homeassistant')
    expect(instance.approvers).toEqual(['alice'])
  })
})
