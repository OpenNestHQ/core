---
'@opennest/mcp': minor
---

Breaking: locks, doors, garage doors and alarms now require the user's own approval by default (through Home Assistant notifications, configured in the new `approval` inventory section), and are refused when no approval channel can reach the user. For embedders, the `GuardedRuntime` methods that run or resume a program now return `RuntimeResult`, which can be `needs_elicitation`. Approval codes allow three wrong attempts per request, and approvals pause for 10 minutes after three failed or expired requests. At startup the CLI warns on stderr about sensitive devices that no approval can reach.

A `completed` result now carries `approval: { status: 'approved', channel, method }` when the user approved the action during that call, so the agent can say so.

Home Assistant approval notifications are dismissed from the companion app once their request is approved, denied, expired or cancelled.
