# @opennest/plugin-homeassistant

## 0.1.0

### Minor Changes

- [#34](https://github.com/OpenNestHQ/core/pull/34) [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1) Thanks [@Zepoze](https://github.com/Zepoze)! - First public release. `@opennest/rules` turns the `middlewares:` and `approval:` sections of the inventory into standard middleware (catalog `block`, `clamp`, `set`, `confirm`, `ask`, `approve`, with a `when:` rule language). `@opennest/plugin-homeassistant` provides the Home Assistant driver (REST + websocket) and a Home Assistant approval channel (one-time codes or actionable notifications), as an OpenNest plugin.

### Patch Changes

- Updated dependencies [[`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0)]:
  - @opennest/lang-core@0.1.1
  - @opennest/devices@0.2.0
