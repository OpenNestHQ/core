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

Other methods: `getInventory()` (the parsed inventory, read-only, so an
application can read its own sections such as `middlewares:` and `timezone:`
without parsing the YAML twice), `getDevice(id)`, `getDriver(name)`, `getDriverSchemas()`,
`getPluginProvenance()` (see [Provenance](#provenance)),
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
sent is never aborted — the signal is only checked _before_ sending.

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

| Driver       | Description                                                                             |
| ------------ | --------------------------------------------------------------------------------------- |
| `MockDriver` | In-memory driver for testing. Properties stored in a `Map`. Supports `seed(id, props)`. |

`MockDriver` is also exported from the `@opennest/devices/drivers/mock` subpath, which browser bundles can import without pulling in Node built-ins.

Other drivers come from plugins, e.g. the Home Assistant driver
(`homeassistant`) from
[`@opennest/plugin-homeassistant`](../plugin-homeassistant/README.md).

## Plugins

A plugin is a package (or a local file) whose default export provides
drivers. List plugins under `plugins:` in the inventory; `DeviceRegistry.load`
imports each entry. An entry is either a path (`./`, `../`, `/`), relative to
the YAML file's directory, or a package name with an optional npm range
(`name@range`):

```yaml
plugins:
  - '@opennest/plugin-homeassistant@^0.1.0'
  - ./my-plugin.mjs

drivers:
  homeassistant:
    url: http://homeassistant.local:8123
    token: <long-lived access token>
```

`plugins:` imports and runs code, so **the inventory is equivalent to code**:
protect it like a script.

Or pass plugin objects in code with the `plugins` option (accepted by
`load` and by the constructor). A code plugin wins over a package-name entry
naming it, which is then not imported: only the name is compared, the range is
ignored and the code plugin's version is not checked. Path entries are always
imported.

```ts
import { DeviceRegistry } from '@opennest/devices'
import homeAssistant from '@opennest/plugin-homeassistant'

const registry = await DeviceRegistry.load('./inventory.yaml', {
  plugins: [homeAssistant],
})
```

### Where package names are looked up

In this order, `<yamlDir>` being the YAML file's directory:

1. `<yamlDir>/.opennest/plugins/node_modules/<name>`;
2. `<dir>/node_modules/<name>` from the YAML directory up to and including the
   nearest directory holding a `package.json` (only the YAML directory when
   none);
3. `<devicesRoot>/node_modules/<name>` and `<X>/node_modules/<name>`, where
   `<devicesRoot>` is the `@opennest/devices` package folder and
   `<X>/node_modules` is the nearest `node_modules` directory containing it.

Nothing else is searched, and never the current working directory. With a
range, a copy whose `package.json` version does not satisfy it (or has no valid
version) is skipped and the search goes on. If no copy is accepted, the
`PluginLoadError` lists every folder tried and why each found copy was skipped,
then suggests `npm install --prefix "<yamlDir>/.opennest/plugins"
--ignore-scripts <name>` (or `npx -p @opennest/mcp -p <name> opennest-mcp`).
An invalid name or range is rejected before any plugin is imported, and a
Windows-style path (`C:\...`, `.\...`) is reported as such: write paths with
forward slashes.

### Entry point

The file imported from a package folder (package name or folder path entry)
follows Node's rules for the root export: `exports` (the `"."` export, under
the conditions `node`, `import`, `default`; an array is a fallback list) wins,
and `main` is ignored when `exports` exists. An `exports` target must start
with `./` and contain no `..` nor `node_modules` segment. Without `exports`,
`main`, then `index.js`. The real path of the entry (symlinks resolved) must be
inside the real path of the package folder. A package-name copy breaking these
rules is skipped with the reason; a folder path entry breaking them is a
`PluginLoadError`.

To install a plugin for one inventory, run from its directory:

```bash
npm install --prefix .opennest/plugins --ignore-scripts "<name>@<range>"
```

### Trust

Like ssh with its key files, on POSIX systems a package-name copy is skipped
when one of these is writable by others (`o+w`), owned by a user other than you
or root, or cannot be checked (missing, permission denied): its `node_modules`
directory, its scope directory, its package directory, its `package.json`
(checked before it is read), then every directory from the package directory
(real path) down to the entry, and the entry file. The rule does not apply to
path entries, nor where user ids do not exist (Windows). When a copy was
refused, the not-found error says how to fix it (`chown`, `chmod o-w` or
reinstall).

The limits: only the entry file is checked, not the rest of the plugin's module
graph nor its own dependencies. The parents of `node_modules` are not checked,
so a world-writable parent without the sticky bit leaves a short
time-of-check/time-of-use window.

The cost: a plugin in a directory owned by another uid is refused, for example
a Docker bind mount read by a process running as root. Pass such a plugin in
code instead.

### Provenance

`getPluginProvenance()` tells where each plugin of a registry comes from: code
plugins first, then inventory plugins in `plugins:` order. The package prints
nothing itself.

```ts
interface PluginProvenance {
  name: string // the plugin's `name`
  source: 'code' | 'inventory'
  // Inventory plugins only:
  entry?: string // the `plugins:` entry, as written
  file?: string // the imported file
  version?: string // from the `package.json` read, when there is one
  // Copies found but skipped (version, trust); empty for code plugins.
  skipped: { dir: string; reason: string }[]
}
```

### Writing a plugin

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

A plugin may also provide human approval channels with `approvalChannels:
[{ name, create({ config, inventory }), configSchema? }]`; `create` returns an
`ApprovalChannelInstance`: `{ channel, approvers, warnings?, verify?, start?,
close? }`, where `channel` is a `HumanApprovalChannel` (types in
`@opennest/lang-core`), `approvers` are the names of the people it can reach
(used for startup checks) and `create` throws on an invalid `config`
(`approval.channels.<name>`). `verify()` resolves to `{ errors, warnings }`,
full messages starting with the config path: it checks the config against the
outside world once the devices are ready, before `start`; an error stops the
startup, and a check that cannot run reports a warning. Channel error messages
(from `request`, `verify`, ...) may be printed on stderr: they must not contain
secrets.
`registry.getApprovalChannelFactories()` lists the factories by name; two
providers of one name, or the reserved name `elicitation`, throw a
`PluginLoadError`. `apiVersion` stays `1`: `approvalChannels` is optional.

Each driver entry may declare a `configSchema` (JSON Schema of
`drivers.<name>`), returned by `getDriverSchemas()` and never enforced. An
invalid plugin, a failed import or two providers of the same driver name
throw a `PluginLoadError`; an inventory using a driver nobody provides fails
with the list of available drivers (and the package to install when it is a
known one).

## Exports

| Export                                                                                                                  | Kind     | Description                                                        |
| ----------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------ |
| `DeviceRegistry`                                                                                                        | class    | YAML → Device factory                                              |
| `MockDriver`                                                                                                            | class    | In-memory mock driver                                              |
| `PLUGIN_API_VERSION`                                                                                                    | constant | Plugin API version a plugin must declare (`1`)                     |
| `PluginLoadError`                                                                                                       | class    | A plugin could not be imported, checked or used                    |
| `extractPromptDefinitions`                                                                                              | function | Inventory → `PromptDefinitions` (used by `getPromptDefinitions()`) |
| `DeviceDriver`, `DriverRuntimeContext`                                                                                  | types    | Driver interface and per-call runtime context                      |
| `OpenNestPlugin`, `DriverPluginEntry`, `ApprovalChannelPluginEntry`, `ApprovalChannelInstance`, `DeviceRegistryOptions` | types    | Plugin contract and registry options                               |
| `PluginProvenance`, `SkippedCandidate`                                                                                  | types    | Result of `getPluginProvenance()`                                  |
| `PromptDefinitions`                                                                                                     | type     | Device types, rooms, owners and tags for prompt generation         |
| `Device`, `DeviceEntry`, `InventoryYaml`                                                                                | types    | Device and inventory types                                         |
| `DevicePropertyConfig`, `ActionParameterConfig`, `ActionEntryConfig`, `DriverGlobalConfig`                              | types    | Inventory entry configs                                            |
| `DeviceTypeDefinition`, `OwnerTypeDefinition`, `TagTypeDefinition`, `InventoryDefinitions`                              | types    | Inventory definitions                                              |
