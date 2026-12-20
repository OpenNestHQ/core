---
'@opennest/plugin-homeassistant': patch
---

Number properties can declare `scale: [haMin, haMax]`: values are converted linearly between Home Assistant's scale and the property's `range` (for example light brightness 0–255 ↔ 0–100, volume 0–1 ↔ 0–100). The property can then be read as an attribute, which the driver can subscribe to, instead of a template, so state verification works after a write.
