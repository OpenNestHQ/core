# @opennest/sdk

## 0.2.1

### Patch Changes

- [#38](https://github.com/OpenNestHQ/core/pull/38) [`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61) Thanks [@Zepoze](https://github.com/Zepoze)! - Published with npm Trusted Publishing (OIDC) instead of an access token. No code change.
- Updated dependencies [[`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61)]:
  - @opennest/lang-core@0.1.2
  - @opennest/devices@0.2.1
  - @opennest/vm@0.2.1

## 0.2.0

### Minor Changes

- [#34](https://github.com/OpenNestHQ/core/pull/34) [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1) Thanks [@Zepoze](https://github.com/Zepoze)! - Breaking: drivers other than the built-in `mock` now come from plugins.

  - `DeviceRegistry.fromYaml` is replaced by the async `DeviceRegistry.load(path, { plugins })`, which imports the `plugins:` entries of the inventory (paths or package names with an optional version range, bounded search, Node-like entry rules, ownership/permission trust check).
  - The Home Assistant driver (`HADriver`) is no longer exported by `@opennest/devices`: install `@opennest/plugin-homeassistant` and list it under `plugins:` (or pass it in code). Inventories using `driver: homeassistant` without the plugin now fail to load.
  - New: plugin contract (`OpenNestPlugin`, `PLUGIN_API_VERSION`, `PluginLoadError`), `approvalChannels`, `getPluginProvenance()`, `getDriverSchemas()`, `getInventory()`, `getApprovalChannelFactories()`.
  - `OpenNestClient.fromYaml` accepts `plugins` and forwards them to `DeviceRegistry.load`.

### Patch Changes

- Updated dependencies [[`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0), [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0)]:
  - @opennest/vm@0.2.0
  - @opennest/lang-core@0.1.1
  - @opennest/devices@0.2.0

## 0.1.0

### Minor Changes

- [#23](https://github.com/OpenNestHQ/core/pull/23) [`74f9c2f`](https://github.com/OpenNestHQ/core/commit/74f9c2f7c3dcbe373bd668d6533e260b6f392c2c) Thanks [@Zepoze](https://github.com/Zepoze)! - First public release of the @opennest packages.

### Patch Changes

- Updated dependencies [[`74f9c2f`](https://github.com/OpenNestHQ/core/commit/74f9c2f7c3dcbe373bd668d6533e260b6f392c2c)]:
  - @opennest/lang-core@0.1.0
  - @opennest/devices@0.1.0
  - @opennest/vm@0.1.0
