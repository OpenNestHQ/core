---
'@opennest/mcp': minor
---

Breaking: locks, doors, garage doors and alarms now require the user's own approval by default (through Home Assistant notifications, configured in the new `approval` inventory section), and are refused when no approval channel can reach the user.
