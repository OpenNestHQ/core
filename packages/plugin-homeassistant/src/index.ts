import type { OpenNestPlugin } from '@opennest/devices'
import { homeAssistantApprovalChannel } from './approval/channel.js'
import { HA_CONFIG_SCHEMA } from './config-schema.js'
import { HADriver } from './homeassistant.js'

const plugin = {
  apiVersion: 1,
  name: '@opennest/plugin-homeassistant',
  drivers: [
    {
      name: 'homeassistant',
      create: () => new HADriver(),
      configSchema: HA_CONFIG_SCHEMA,
    },
  ],
  approvalChannels: [homeAssistantApprovalChannel],
} satisfies OpenNestPlugin

export default plugin

export { HA_CONFIG_SCHEMA } from './config-schema.js'
export { HA_APPROVAL_CONFIG_SCHEMA } from './approval/config.js'
export type { HomeAssistantApprovalConfig } from './approval/config.js'
export {
  HADriver,
  STATE_CACHE_TTL_MS,
  EVENT_VERIFY_TIMEOUT_MS,
} from './homeassistant.js'
export { validateDeviceBindings } from './ha/validate.js'
export { HAWebSocketClient, HAWsAuthError, toHaWsUrl } from './ha/ws.js'
export type { HAIncomingMessage } from './ha/ws.js'
export type {
  HARawPropertyConfig,
  HARawActionConfig,
  HABinding,
  HAGetStrategy,
  HASetStrategy,
  HAActionStrategy,
} from './ha/binding.js'
