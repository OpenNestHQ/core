---
'@opennest/plugin-homeassistant': patch
---

Properties and actions can declare `verify_timeout` (seconds, at most 60) to wait longer than the default 5 s for the state to be confirmed after a write. Useful for slow devices such as a TV that takes several seconds to start: the next statement (e.g. selecting a source) then runs once the TV reports it is on.
