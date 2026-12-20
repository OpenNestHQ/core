# @opennest/mcp

## 0.2.1

### Patch Changes

- [#39](https://github.com/OpenNestHQ/core/pull/39) [`53d18c0`](https://github.com/OpenNestHQ/core/commit/53d18c0120dd6fb05dbcc9185888d9cbe8faf977) Thanks [@Zepoze](https://github.com/Zepoze)! - A `failed` result with `execution_failed` now lists in `executed` the statements of the program that ran before the failure (only when there are some). Previously a program whose later statement was blocked by a rule reported a plain failure, hiding the writes already made. The handshake instructions tell the agent to report them and not to run them again.

- [#38](https://github.com/OpenNestHQ/core/pull/38) [`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61) Thanks [@Zepoze](https://github.com/Zepoze)! - Published with npm Trusted Publishing (OIDC) instead of an access token. No code change.
- Updated dependencies [[`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61)]:
  - @opennest/devices@0.2.1
  - @opennest/vm@0.2.1
  - @opennest/sdk@0.2.1
  - @opennest/rules@0.1.1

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
