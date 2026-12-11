# @opennest/rules

Operator-configured middlewares for OpenNest, declared in the `middlewares:` section of the YAML inventory, and the small rule language used in their `when:` conditions (for example `device.type == thermostat and time between 22:00 and 07:00`). The language is parsed and checked once at startup and never evaluates code. Full documentation will follow.
