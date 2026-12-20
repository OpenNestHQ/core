# @opennest/vm

## 0.2.1

### Patch Changes

- [#38](https://github.com/OpenNestHQ/core/pull/38) [`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61) Thanks [@Zepoze](https://github.com/Zepoze)! - Published with npm Trusted Publishing (OIDC) instead of an access token. No code change.
- Updated dependencies [[`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61)]:
  - @opennest/lang-core@0.1.2
  - @opennest/devices@0.2.1

## 0.2.0

### Minor Changes

- [#29](https://github.com/OpenNestHQ/core/pull/29) [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0) Thanks [@Zepoze](https://github.com/Zepoze)! - Breaking: property writes are now checked against the type declared in `driverConfig.properties.<name>`, so programs that used to succeed on typed inventories can now fail. Properties without a declared type behave as before.

  - `true`/`false` (any case) are accepted for boolean properties and written as booleans (they used to be stored as the strings `"true"`/`"false"`).
  - A value of the wrong type, outside `range` or not in `values` (case-sensitive) is a validation error before execution, and nothing is sent (e.g. `lock.locked = maybe` used to silently store `"maybe"`). In an `@all` batch, one rejecting device is enough.
  - `on`/`off` are sent as the text `"on"`/`"off"` to typed string properties, instead of booleans.
  - `+=` only works on number properties when the property is typed. An increment whose result leaves `range` fails after the current value is read, before the write.
  - When a value is only known at runtime (an increment result, a value rewritten by a middleware), an `@all` batch can end in error after some devices were written.
  - `@if` comparisons convert the literal to the declared type (`mode? == off`, `locked? == true` now match). Without a declared type, `on`/`off` compare as text with string values, and `true`/`false` as booleans with boolean values.

### Patch Changes

- [#34](https://github.com/OpenNestHQ/core/pull/34) [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1) Thanks [@Zepoze](https://github.com/Zepoze)! - Human approval: `createApprovalMiddleware` (one approval per statement batch), `ask()` questions with `approval`, `MiddlewareContext.batch`, and the approval types (`ApprovalRequirement`, levels, `HumanApprovalChannel`) in `@opennest/lang-core`.
- Updated dependencies [[`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1), [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0)]:
  - @opennest/lang-core@0.1.1
  - @opennest/devices@0.2.0

## 0.1.0

### Minor Changes

- [#23](https://github.com/OpenNestHQ/core/pull/23) [`74f9c2f`](https://github.com/OpenNestHQ/core/commit/74f9c2f7c3dcbe373bd668d6533e260b6f392c2c) Thanks [@Zepoze](https://github.com/Zepoze)! - First public release of the @opennest packages.

### Patch Changes

- Updated dependencies [[`74f9c2f`](https://github.com/OpenNestHQ/core/commit/74f9c2f7c3dcbe373bd668d6533e260b6f392c2c)]:
  - @opennest/lang-core@0.1.0
  - @opennest/devices@0.1.0
