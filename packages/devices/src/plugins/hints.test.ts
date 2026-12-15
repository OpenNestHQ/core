import { describe, expect, it } from 'vitest'
import { unknownDriverMessage } from './hints.js'

describe('unknownDriverMessage', () => {
  it('names the plugin package for homeassistant', () => {
    const message = unknownDriverMessage('homeassistant', ['mock'])
    expect(message).toContain(
      'Unknown driver: "homeassistant". Available: mock',
    )
    expect(message).toContain('npm install @opennest/plugin-homeassistant')
    expect(message).toContain(
      'npx -p @opennest/mcp -p @opennest/plugin-homeassistant opennest-mcp',
    )
  })

  it('gives the exact fix on the following lines', () => {
    expect(unknownDriverMessage('homeassistant', ['mock', 'acme'])).toBe(
      [
        'Unknown driver: "homeassistant". Available: mock, acme',
        'Driver "homeassistant" is provided by @opennest/plugin-homeassistant.',
        'Add it under `plugins:` in the inventory and install it:',
        '  npm install @opennest/plugin-homeassistant',
        '  or, with npx: npx -p @opennest/mcp -p @opennest/plugin-homeassistant opennest-mcp',
      ].join('\n'),
    )
  })

  it('lists available drivers only for unknown names', () => {
    expect(unknownDriverMessage('zigbee', ['mock'])).toBe(
      'Unknown driver: "zigbee". Available: mock',
    )
  })

  it('has no hint for names inherited from Object.prototype', () => {
    expect(unknownDriverMessage('constructor', ['mock'])).toBe(
      'Unknown driver: "constructor". Available: mock',
    )
  })
})
