---
'@opennest/devices': minor
'@opennest/sdk': minor
---

Breaking: drivers other than the built-in `mock` now come from plugins.

- `DeviceRegistry.fromYaml` is replaced by the async `DeviceRegistry.load(path, { plugins })`, which imports the `plugins:` entries of the inventory (paths or package names with an optional version range, bounded search, Node-like entry rules, ownership/permission trust check).
- The Home Assistant driver (`HADriver`) is no longer exported by `@opennest/devices`: install `@opennest/plugin-homeassistant` and list it under `plugins:` (or pass it in code). Inventories using `driver: homeassistant` without the plugin now fail to load.
- New: plugin contract (`OpenNestPlugin`, `PLUGIN_API_VERSION`, `PluginLoadError`), `approvalChannels`, `getPluginProvenance()`, `getDriverSchemas()`, `getInventory()`, `getApprovalChannelFactories()`.
- `OpenNestClient.fromYaml` accepts `plugins` and forwards them to `DeviceRegistry.load`.
