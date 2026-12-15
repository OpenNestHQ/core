---
'@opennest/rules': minor
'@opennest/plugin-homeassistant': minor
---

First public release. `@opennest/rules` turns the `middlewares:` and `approval:` sections of the inventory into standard middleware (catalog `block`, `clamp`, `set`, `confirm`, `ask`, `approve`, with a `when:` rule language). `@opennest/plugin-homeassistant` provides the Home Assistant driver (REST + websocket) and a Home Assistant approval channel (one-time codes or actionable notifications), as an OpenNest plugin.
