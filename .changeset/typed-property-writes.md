---
'@opennest/vm': patch
---

Check property writes against the type declared in `driverConfig.properties`: `true`/`false` (any case) now write booleans to boolean properties, and a value of the wrong type, outside `range` or not in `values` (e.g. `lock.locked = maybe`, which used to silently store the string `"maybe"`) now fails validation before anything is sent.
