---
'@opennest/mcp': minor
---

The CLI loads inventory plugins (and prints where each was loaded from on stderr), installs the operator rules of the `middlewares:` section and the human approval policy. Breaking: inventories using the Home Assistant driver need `@opennest/plugin-homeassistant` listed under `plugins:`. Interactions that require human approval are never shown to the agent: they are resolved through approval channels (plugins or MCP elicitation), fail closed, and the agent sees `waiting_for_approval`. Rewrites made by rules are reported as `adjustments` on results.
