---
'@opennest/devices': patch
---

Home Assistant `service` actions: call arguments can no longer redirect a service call. Arguments named after an HA target key (`entity_id`, `device_id`, `area_id`, `floor_id`, `label_id`), as well as an argument named `target`, are rejected, and the configured `target` is applied after the arguments so it always wins. When an action declares `parameters`, arguments that are not declared are now rejected instead of being passed to Home Assistant.
