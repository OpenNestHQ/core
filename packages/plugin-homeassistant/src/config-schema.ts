// JSON Schema of the `drivers.homeassistant` block of an inventory.
// Descriptive only: the registry exposes it (`getDriverSchemas()`) but never
// enforces it. `HADriver.init` reads `url` and `token` only.
export const HA_CONFIG_SCHEMA = {
  type: 'object',
  required: ['url', 'token'],
  properties: {
    url: {
      type: 'string',
      format: 'uri',
      description:
        'Base URL of the Home Assistant instance, e.g. http://homeassistant.local:8123',
    },
    token: {
      type: 'string',
      writeOnly: true,
      description: 'Long-lived access token',
    },
  },
  additionalProperties: false,
} as const satisfies Record<string, unknown>
