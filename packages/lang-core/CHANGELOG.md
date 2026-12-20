# @opennest/lang-core

## 0.1.2

### Patch Changes

- [#38](https://github.com/OpenNestHQ/core/pull/38) [`7a93db3`](https://github.com/OpenNestHQ/core/commit/7a93db3f30cc3f7b363690f4f0061a8dd23b0e61) Thanks [@Zepoze](https://github.com/Zepoze)! - Published with npm Trusted Publishing (OIDC) instead of an access token. No code change.

## 0.1.1

### Patch Changes

- [#34](https://github.com/OpenNestHQ/core/pull/34) [`db75efe`](https://github.com/OpenNestHQ/core/commit/db75efee6dc24eccb934d80156c154aebd856bd1) Thanks [@Zepoze](https://github.com/Zepoze)! - Human approval: `createApprovalMiddleware` (one approval per statement batch), `ask()` questions with `approval`, `MiddlewareContext.batch`, and the approval types (`ApprovalRequirement`, levels, `HumanApprovalChannel`) in `@opennest/lang-core`.

- [#29](https://github.com/OpenNestHQ/core/pull/29) [`50e0fd5`](https://github.com/OpenNestHQ/core/commit/50e0fd54d3656ef2a76052d68a2ae5dbe0e634a0) Thanks [@Zepoze](https://github.com/Zepoze)! - Document that `true`/`false` are accepted for boolean properties (prompt) and that a value of the wrong type is a `validation_error` (MCP instructions).

## 0.1.0

### Minor Changes

- [#23](https://github.com/OpenNestHQ/core/pull/23) [`74f9c2f`](https://github.com/OpenNestHQ/core/commit/74f9c2f7c3dcbe373bd668d6533e260b6f392c2c) Thanks [@Zepoze](https://github.com/Zepoze)! - First public release of the @opennest packages.
