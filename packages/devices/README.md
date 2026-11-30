# @opennest/devices

Device registry, driver interface, and driver implementations.

## Install

```bash
pnpm add @opennest/devices
```

## API

### `DeviceRegistry`

Loads device inventories from YAML and instantiates drivers.
`await DeviceRegistry.load(path, options?)` reads the YAML inventory file at
`path` and imports its `plugins:` entries (see [Plugins](#plugins));
`new DeviceRegistry(inventory, options?)` takes an already-parsed
`InventoryYaml` object and uses the built-in drivers and `options.plugins`
only.

```ts
import { DeviceRegistry } from '@opennest/devices'

const registry = await DeviceRegistry.load('./inventory.yaml')
const devices = registry.getDevices()

await registry.whenReady() // drivers connected / authenticated
// ...
await registry.close() // release driver resources
```

Other methods: `getDevice(id)`, `getDriver(name)`, `getDriverSchemas()`,
`getPromptDefinitions()`.

### `DeviceDriver` interface

```ts
interface DriverRuntimeContext {
  programId: string
  signal?: AbortSignal
}

interface DeviceDriver {
  readonly name: string
  init(
    globalConfig: Record<string, unknown>,
    deviceInitConfigs?: Record<string, Record<string, unknown>>,
  ): Promise<void>
  close(): Promise<void> // idempotent
  getProperty(
    deviceId: string,
    property: string,
    deviceConfig: Record<string, unknown>,
    runtime?: DriverRuntimeContext,
  ): Promise<unknown>
  setProperty(
    deviceId: string,
    property: string,
    value: unknown,
    deviceConfig: Record<string, unknown>,
    runtime?: DriverRuntimeContext,
  ): Promise<void>
  executeAction(
    deviceId: string,
    action: string,
    args: Record<string, unknown>,
    deviceConfig: Record<string, unknown>,
    runtime?: DriverRuntimeContext,
  ): Promise<void>

  // Optional
  whenReady?(): Promise<void>
  validateDeviceConfig?(
    deviceId: string,
    deviceConfig: Record<string, unknown>,
  ): void
  getVerificationStrategy?(
    deviceId: string,
    targetKind: 'action' | 'property',
    targetName: string,
    deviceConfig: Record<string, unknown>,
  ): VerificationStrategy | null
  subscribeProperty?(
    deviceId: string,
    property: string,
    deviceConfig: Record<string, unknown>,
    onStateChange: () => void,
  ): (() => void) | null
}
```

#### `DriverRuntimeContext`

`getProperty`, `setProperty` and `executeAction` each take an optional trailing
`runtime` argument, `{ programId, signal? }`: `programId` identifies the
program run issuing the call, and `signal` is an `AbortSignal` for that call.

**Abort rule:** the signal aborts **reads** at any time. A **write** already
sent is never aborted — the signal is only checked *before* sending.

#### Optional methods

- `whenReady()` — resolves once the driver can serve requests (e.g. the HA
  websocket is connected and authenticated), rejects on a fatal init error.
  `DeviceRegistry.whenReady()` awaits it on every driver.
- `validateDeviceConfig(deviceId, deviceConfig)` — load-time check of the
  device config the driver consumes at call time; `DeviceRegistry` calls it
  with the built `driverConfig`. Drivers without it skip validation.
- `getVerificationStrategy(deviceId, targetKind, targetName, deviceConfig)` —
  tells the VM how to observe state after a write (`poll`, `event`, or `null`
  for a single immediate observation); see the vm README's
  [State verification](../vm/README.md#state-verification).
- `subscribeProperty(deviceId, property, deviceConfig, onStateChange)` —
  push subscription used by `event` verification; returns an unsubscribe
  function, or `null` when the property cannot be observed that way.

### Drivers

| Driver | Description |
|---|---|
| `MockDriver` | In-memory driver for testing. Properties stored in a `Map`. Supports `seed(id, props)`. |

`MockDriver` is also exported from the `@opennest/devices/drivers/mock` subpath, which browser bundles can import without pulling in Node built-ins.

Other drivers come from plugins, e.g. the Home Assistant driver
(`homeassistant`) from
[`@opennest/plugin-homeassistant`](../plugin-homeassistant/README.md).

## Plugins

A plugin is a package (or a local file) whose default export provides
drivers. List plugins under `plugins:` in the inventory; `DeviceRegistry.load`
imports each entry, never resolved from the current directory: a path
(`./`, `../`, `/`) is relative to the YAML file's directory, and a package
name is looked up in `.opennest/plugins/node_modules/` next to the YAML file,
then in the `node_modules/` folders from the YAML directory upwards, then
from where `@opennest/devices` is installed:

```yaml
plugins:
  - '@opennest/plugin-homeassistant'
  - ./my-plugin.mjs

drivers:
  homeassistant:
    url: http://homeassistant.local:8123
    token: <long-lived access token>
```

Or pass plugin objects in code with the `plugins` option (accepted by
`load` and by the constructor; a code plugin wins over a `plugins:` entry
with the same name, which is then not imported):

```ts
import { DeviceRegistry } from '@opennest/devices'
import homeAssistant from '@opennest/plugin-homeassistant'

const registry = await DeviceRegistry.load('./inventory.yaml', {
  plugins: [homeAssistant],
})
```

A plugin implements `OpenNestPlugin`:

```ts
import type { OpenNestPlugin } from '@opennest/devices'

const plugin = {
  apiVersion: 1, // PLUGIN_API_VERSION
  name: '@acme/opennest-zigbee', // the package name
  drivers: [{ name: 'zigbee', create: () => new ZigbeeDriver() }],
} satisfies OpenNestPlugin

export default plugin
```

Each driver entry may declare a `configSchema` (JSON Schema of
`drivers.<name>`), returned by `getDriverSchemas()` and never enforced. An
invalid plugin, a failed import or two providers of the same driver name
throw a `PluginLoadError`; an inventory using a driver nobody provides fails
with the list of available drivers (and the package to install when it is a
known one).

## Exports

| Export | Kind | Description |
|---|---|---|
| `DeviceRegistry` | class | YAML → Device factory |
| `MockDriver` | class | In-memory mock driver |
| `PLUGIN_API_VERSION` | constant | Plugin API version a plugin must declare (`1`) |
| `PluginLoadError` | class | A plugin could not be imported, checked or used |
| `extractPromptDefinitions` | function | Inventory → `PromptDefinitions` (used by `getPromptDefinitions()`) |
| `DeviceDriver`, `DriverRuntimeContext` | types | Driver interface and per-call runtime context |
| `OpenNestPlugin`, `DriverPluginEntry`, `DeviceRegistryOptions` | types | Plugin contract and registry options |
| `PromptDefinitions` | type | Device types, rooms, owners and tags for prompt generation |
| `Device`, `DeviceEntry`, `InventoryYaml` | types | Device and inventory types |
| `DevicePropertyConfig`, `ActionParameterConfig`, `ActionEntryConfig`, `DriverGlobalConfig` | types | Inventory entry configs |
| `DeviceTypeDefinition`, `OwnerTypeDefinition`, `TagTypeDefinition`, `InventoryDefinitions` | types | Inventory definitions |
