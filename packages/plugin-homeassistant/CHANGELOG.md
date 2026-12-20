# @opennest/plugin-homeassistant

## 0.1.1

### Patch Changes

- [#40](https://github.com/OpenNestHQ/core/pull/40) [`920f474`](https://github.com/OpenNestHQ/core/commit/920f4744d1d6710998d1ff4ed2db33594129bc05) Thanks [@Zepoze](https://github.com/Zepoze)! - Fix stale reads after a write. The read right after a write was cached for the program, so the re-read triggered by Home Assistant's push update returned the old state again: event verification ended in `timeout` (or a re-read in the same program saw the old value) whenever HA applied the write after the first read, typically with Hue lights. Written entities are now read over REST without the cache until a push update confirms them (or 5 s pass), and stay in the live store so the update is merged and realtime reads resume.

- [#38](https://github.com/OpenNestHQ/core/pull/38) [`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61) Thanks [@Zepoze](https://github.com/Zepoze)! - Published with npm Trusted Publishing (OIDC) instead of an access token. No code change.
- Updated dependencies [[`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61)]:
  - @opennest/lang-core@0.1.2
  - @opennest/devices@0.2.1

## 0.1.0

### Minor Changes

- [#34](https://github.com/OpenNestHQ/core/pull/34) [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1) Thanks [@Zepoze](https://github.com/Zepoze)! - First public release. `@opennest/rules` turns the `middlewares:` and `approval:` sections of the inventory into standard middleware (catalog `block`, `clamp`, `set`, `confirm`, `ask`, `approve`, with a `when:` rule language). `@opennest/plugin-homeassistant` provides the Home Assistant driver (REST + websocket) and a Home Assistant approval channel (one-time codes or actionable notifications), as an OpenNest plugin.

### Patch Changes

- Updated dependencies [[`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0)]:
  - @opennest/lang-core@0.1.1
  - @opennest/devices@0.2.0
