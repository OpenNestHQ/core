# @opennest/mcp

## 0.2.0

### Minor Changes

- [#34](https://github.com/OpenNestHQ/core/pull/34) [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1) Thanks [@Zepoze](https://github.com/Zepoze)! - The CLI loads inventory plugins (and prints where each was loaded from on stderr), installs the operator rules of the `middlewares:` section and the human approval policy. Breaking: inventories using the Home Assistant driver need `@opennest/plugin-homeassistant` listed under `plugins:`. Interactions that require human approval are never shown to the agent: they are resolved through approval channels (plugins or MCP elicitation), fail closed, and the agent sees `waiting_for_approval`. Rewrites made by rules are reported as `adjustments` on results.

### Patch Changes

- [#29](https://github.com/OpenNestHQ/core/pull/29) [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0) Thanks [@Zepoze](https://github.com/Zepoze)! - Document that `true`/`false` are accepted for boolean properties (prompt) and that a value of the wrong type is a `validation_error` (MCP instructions).
- Updated dependencies [[`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0)]:
  - @opennest/vm@0.2.0
  - @opennest/rules@0.1.0
  - @opennest/devices@0.2.0
  - @opennest/sdk@0.2.0

## 0.1.0

### Minor Changes

- [#23](https://github.com/OpenNestHQ/core/pull/23) [`74f9c2f`](https://github.com/OpenNestHQ/core/commit/74f9c2f7c3dcbe373bd668d6533e260b6f392c2c) Thanks [@Zepoze](https://github.com/Zepoze)! - First public release of the @opennest packages.

### Patch Changes

- Updated dependencies [[`74f9c2f`](https://github.com/OpenNestHQ/core/commit/74f9c2f7c3dcbe373bd668d6533e260b6f392c2c)]:
  - @opennest/devices@0.1.0
  - @opennest/vm@0.1.0
  - @opennest/sdk@0.1.0
