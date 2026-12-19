---
'@opennest/mcp': patch
---

A `failed` result with `execution_failed` now lists in `executed` the statements of the program that ran before the failure (only when there are some). Previously a program whose later statement was blocked by a rule reported a plain failure, hiding the writes already made. The handshake instructions tell the agent to report them and not to run them again.
