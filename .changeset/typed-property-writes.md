---
'@opennest/vm': minor
---

Breaking: property writes are now checked against the type declared in `driverConfig.properties.<name>`, so programs that used to succeed on typed inventories can now fail. Properties without a declared type behave as before.

- `true`/`false` (any case) are accepted for boolean properties and written as booleans (they used to be stored as the strings `"true"`/`"false"`).
- A value of the wrong type, outside `range` or not in `values` (case-sensitive) is a validation error before execution, and nothing is sent (e.g. `lock.locked = maybe` used to silently store `"maybe"`). In an `@all` batch, one rejecting device is enough.
- `on`/`off` are sent as the text `"on"`/`"off"` to typed string properties, instead of booleans.
- `+=` only works on number properties when the property is typed. An increment whose result leaves `range` fails after the current value is read, before the write.
- When a value is only known at runtime (an increment result, a value rewritten by a middleware), an `@all` batch can end in error after some devices were written.
- `@if` comparisons convert the literal to the declared type (`mode? == off`, `locked? == true` now match). Without a declared type, `on`/`off` compare as text with string values, and `true`/`false` as booleans with boolean values.
