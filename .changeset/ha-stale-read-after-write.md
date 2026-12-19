---
'@opennest/plugin-homeassistant': patch
---

Fix stale reads after a write. The read right after a write was cached for the program, so the re-read triggered by Home Assistant's push update returned the old state again: event verification ended in `timeout` (or a re-read in the same program saw the old value) whenever HA applied the write after the first read, typically with Hue lights. Written entities are now read over REST without the cache until a push update confirms them (or 5 s pass), and stay in the live store so the update is merged and realtime reads resume.
