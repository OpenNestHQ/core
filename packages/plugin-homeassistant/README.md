# @opennest/plugin-homeassistant

OpenNest plugin providing the `homeassistant` driver: declarative bindings
executed over the Home Assistant REST API and websocket.

## Install

```bash
pnpm add @opennest/devices @opennest/plugin-homeassistant
```

`@opennest/devices` and `@opennest/lang-core` are peer dependencies.

## Usage

List the plugin under `plugins:` in the inventory, preferably with a version
range; `DeviceRegistry.load` imports it and the `homeassistant` driver becomes
available to `drivers:` (see [Driver config](#driver-config), and the devices
README for [where the package is looked up](../devices/README.md#where-package-names-are-looked-up)
and the [trust rule](../devices/README.md#trust)):

```ts
import { DeviceRegistry } from '@opennest/devices'

const registry = await DeviceRegistry.load('./inventory.yaml')
await registry.whenReady() // websocket connected and authenticated
```

`whenReady()` waits at most `READY_TIMEOUT_MS` (15 s): if Home Assistant cannot be reached by then, it rejects with `Home Assistant is not reachable at <url> after 15 s: ...` (a refused token rejects right away). The client keeps retrying in the background until `close()`.

Or pass the plugin in code, without the `plugins:` entry:

```ts
import { DeviceRegistry } from '@opennest/devices'
import homeAssistant from '@opennest/plugin-homeassistant'

const registry = await DeviceRegistry.load('./inventory.yaml', {
  plugins: [homeAssistant],
})
```

## Home Assistant driver

The HA driver turns each OpenNest property and action into declarative
**binding strategies** (`get` / `set` on properties, a `kind` on actions),
executed against the Home Assistant REST API and websocket. The inventory
declares *what* to call; the driver handles transport, realtime state,
caching and value translation.

An inventory can be written in two formats:

- **Strategy format** (recommended): properties declare `get`/`set` strategy
  objects, actions declare a `kind`. Bindings are validated when the
  inventory loads — a broken binding fails the load, not the first call.
- **Flat format** (legacy, still fully supported): `entity`/`attribute`/
  `set_service`/`set_value_key` on properties, `service`/`target`/`data` on
  actions. Flat bindings are not validated at load (retrocompatibility) —
  see [Migrating from the flat format](#migrating-from-the-flat-format).

A complete, commented inventory is available at
[`examples/inventory.ha.yaml`](examples/inventory.ha.yaml), and every `yaml`
snippet of this document is pinned to the load-time validation by a test
(`src/ha/examples.test.ts`).

### Driver config

```yaml
plugins:
  - '@opennest/plugin-homeassistant@^0.1.0'

drivers:
  homeassistant:
    url: http://homeassistant.local:8123
    token: <long-lived access token>
```

- `url` — base URL of the HA instance: REST calls, template renders and
  fallback reads. The websocket URL is derived from it (`http` → `ws`).
- `token` — long-lived access token, used for REST auth and websocket auth.
  The socket re-authenticates on every (re)connection; an `auth_invalid`
  rejection is fatal and fails with an explicit error instead of retrying.

No other key is read. The plugin declares this shape as the driver's
`configSchema` (`HA_CONFIG_SCHEMA`), exposed by
`DeviceRegistry.getDriverSchemas()`; `token` is marked `writeOnly` (a secret).

### Property bindings

A property declares a `get` strategy, a `set` strategy and an optional value
contract:

```yaml
properties:
  power:
    type: boolean
    entity: light.living_room
    get: { kind: state }
    set: { kind: inferred }
```

- `entity` — the HA entity the property reads from and/or writes to.
  Needed by `state`/`attribute` gets and `inferred`/`service` sets;
  `template`, `script` and `service_response` strategies need none. Its
  presence is not checked at load: a binding missing `entity` passes the
  validation and fails on the first call that needs it.
- Omitting a side falls back to the default strategy — `state` for the
  get, `inferred` for the set, the same defaults the flat format applies.
  Read-only and write-only properties are a convention, not an enforced
  contract: a property declared without `set` still accepts assignments
  through the default `inferred` strategy (a boolean silently resolves the
  entity-domain `turn_on`/`turn_off` services, a non-boolean value fails on
  the invalid `<domain>.unknown` service), and a property declared without
  `get` stays readable through the default `state` strategy, failing with
  an opaque fetch error when no `entity` is declared.

#### get strategies

| kind | reads | transport |
|---|---|---|
| `state` | the entity state string | store → REST |
| `attribute` | one attribute of the entity | store → REST |
| `template` | a rendered Jinja2 template | REST (`POST /api/template`) |
| `script` | a script's response variable | websocket (`return_response`) |
| `service_response` | a service call's response | websocket (`return_response`) |

```yaml
properties:
  volume:
    type: number
    entity: media_player.living_room
    get:
      kind: attribute
      attribute: volume_level
```

```yaml
properties:
  outdoor_temperature:
    type: number
    get:
      kind: template
      template: '{{ states("sensor.outdoor") | float }}'
```

```yaml
properties:
  summary:
    get:
      kind: script
      script: script.daily_summary
```

```yaml
properties:
  forecast:
    get:
      kind: service_response
      service: weather.get_forecasts
      fields:
        entity_id: weather.home
```

Notes:

- `state`/`attribute` reads resolve the entity state through the fallback
  chain described in [Realtime state & fallback chain](#realtime-state--fallback-chain).
- `template` renders go over REST and are cached per program with the same
  TTL as entity states (5 s), keyed by the template hash; concurrent renders
  of the same template share a single request. Template reads are **not**
  invalidated by writes — a template targets no entity, so only the TTL
  bounds their staleness.
- `script` runs the script over the websocket with `return_response` and
  returns its single response variable (a multi-key response is returned
  as-is). `service_response` calls the declared service the same way, with
  `fields` merged into the call payload.
- Both websocket get strategies require a connected socket and have **no
  REST fallback**: when the socket is down they fail immediately with an
  explicit error.

#### Realtime state & fallback chain

`state`/`attribute` reads resolve the entity state through, in order:

1. the **live store** fed by `subscribe_entities` push events — read only
   while the websocket is ready; `unavailable`/`unknown` states are stored
   as-is,
2. a **REST** `GET /api/states/<entity>` fallback — socket down, or entity
   missing from the store,
3. the **per-program TTL cache** (5 s) in front of that REST call — within a
   program run, the same entity is fetched at most once per TTL window
   (reads outside a program run bypass the cache).

After any write (set or action) the REST cache is cleared and the entities
the call may have touched are read over REST, **uncached**, until a push
update for them arrives (or 5 s pass, e.g. a write that changed nothing).
They stay in the store, so that push update is merged and later reads are
served from the store again. A push update also drops the entity from the
REST cache. This is what lets the VM's event verification see the new state
when HA applies a write after the immediate read. When the write scope
cannot be determined (script writes, service calls without an `entity_id`
target) every entity of the store is treated that way.

After a write, the VM's event verification waits for the new state up to
5 s by default, and runs the next statement only then. A slow device can
declare `verify_timeout` (seconds, greater than 0 and at most 30) on a
property or on an action with `expectedEffects`, to wait longer for that
target:

```yaml
properties:
  power:
    type: boolean
    entity: media_player.living_room
    verify_timeout: 20 # the TV takes several seconds to start
    get:
      kind: state
    set:
      kind: inferred
```

With it, `tv.power = on` then `tv.source = ps5` sends the source once the TV
reports it is on (or after 20 s, the verification then ends in `timeout` and
the program goes on). An action uses its own `verify_timeout`, not those of
the properties it affects. The key only matters where a verification exists
(`state`/`attribute` gets, actions whose `expectedEffects` use them); it has
no effect elsewhere.

Waits add up: each verified write of a program can wait up to its
`verify_timeout`, and the whole program runs inside one MCP tool call. The
MCP server handles one call at a time, and MCP clients commonly give up on a
call after 60 s while the server keeps running it; a client that then
retries runs the program again, and its writes twice. Hence the 30 s bound:
keep the sum of the waits of a program well under the client's timeout.

The websocket client heartbeats (`ping` every 30 s, commands time out after
10 s) and reconnects with an exponential backoff (1 s doubling up to 30 s).
On reconnection the store is cleared and re-subscribed, rebuilding from the
fresh initial dump; commands issued during a disconnection are queued and
flushed once the socket is ready again.

#### set strategies

| kind | calls | value |
|---|---|---|
| `inferred` | `<entity domain>.turn_on` / `turn_off` (`lock`: `lock.lock` / `lock.unlock`) | booleans only |
| `service` | the declared service (REST) | written under `key`, after value mapping |
| `script` | `script.turn_on` (REST) with `fields` | the `$value` placeholder is replaced by the mapped value |

```yaml
properties:
  power:
    type: boolean
    entity: light.living_room
    set: { kind: inferred }
```

`inferred` resolves the service from the entity domain and cannot write
non-boolean values: declaring it on a property with a non-boolean contract
is rejected at load (see [Load-time validation](#load-time-validation)), and
writing one through an undeclared set resolves the invalid
`<domain>.unknown` service and fails.

```yaml
properties:
  volume:
    type: number
    entity: media_player.living_room
    set:
      kind: service
      service: media_player.volume_set
      key: volume_level
```

`target` is merged into the service payload; the value is mapped through the
value contract before being written under `key`.

```yaml
properties:
  away:
    set:
      kind: script
      script: script.set_away
      fields:
        mode: $value
```

Script sets (like script actions) always go over REST — `script.turn_on`
with the declared `fields`. Only the `$value` placeholder is available when
setting; any other placeholder is rejected at load. The value is mapped
through the value contract only when a `$value` placeholder actually carries
it. Every write is followed by the invalidation described above, so the push
store and the REST cache never serve a stale value after a write.

#### Value contracts (`type`, `values`, `map`, `map_set`, `scale`)

Declared on the property, shared by both formats:

| key | direction | role |
|---|---|---|
| `type` | — | OpenNest-facing coercion: `boolean`, `number` or `string` |
| `values` | — | allowed OpenNest values (string contract — cannot combine with a non-string `type`) |
| `map` | HA → OpenNest | translate raw HA values on get |
| `map_set` | OpenNest → HA | explicit set-side translation |
| `scale` | both | linear conversion between the HA scale and the property's `range` (number properties) |

Get pipeline: `map` lookup → coercion to `type` → `values` membership. The
membership check applies when a `map` or a `type` is declared, the coercion
when a `type` is declared; an untyped, unmapped `state` get keeps the legacy
on/off/number parsing of the flat driver.

```yaml
properties:
  hvac_mode:
    type: string
    values: [auto, heat, cool, off]
    entity: climate.living_room
    get:
      kind: attribute
      attribute: hvac_mode
    map:
      heat_cool: auto
      auto: auto
      heat: heat
      cool: cool
      off: off
    map_set:
      auto: heat_cool
      heat: heat
      cool: cool
      off: off
    set:
      kind: service
      service: climate.set_hvac_mode
      key: hvac_mode
```

- **Absent data is not a contract violation**: a missing attribute or a null
  value passes through as `null`, untouched. A value that is *present but
  out of contract* — including HA `unavailable`/`unknown` states — fails the
  get with a clear error. With a bare `map` (no `type`, no `values`), values
  that miss the map pass through unchanged.
- **Set side**: the declared `values` are checked first, then an explicit
  `map_set` applies strictly (a value outside it is an error), otherwise the
  inverse of `map` applies when exactly one HA key produces the value — an
  ambiguous inverse is an error asking for an explicit `map_set`, and a
  value matching no `map` key is written raw. Only strategies that actually
  write the value (`service` with a `key`, `script` with `$value`) map and
  check it; `inferred` booleans never do.

Scale example — HA light brightness is 0–255, agents and rules work in
percent. `range` is the OpenNest side (checked by the VM before a write and
shown to the agent), `scale` the HA side:

```yaml
properties:
  brightness:
    type: number
    range: [0, 100]
    scale: [0, 255]
    entity: light.living_room
    get:
      kind: attribute
      attribute: brightness
    set:
      kind: service
      service: light.turn_on
      key: brightness
```

- A read is rounded to the nearest integer, so use a `range` with integer
  bounds (such as 0–100); a HA value above the scale minimum never reads as
  the range minimum (a light on at 1/255 reads 1, not 0). A value written is
  an integer when the HA scale is at least as wide as the range, otherwise
  it keeps up to 6 decimals. An **integer** value reads back as written, so
  state verification compares correctly; a decimal one (`33.5`) reads back
  rounded and verification reports a mismatch. Values outside the scale are
  converted, not clamped.
- Brightness `0` on a light: HA's `light.turn_on` with brightness 0 switches
  the light off, and an off light reports no brightness (`null`). Writing 0
  therefore turns the light off and its verification ends in a mismatch
  after the timeout. Use `power = off` to switch a light off.
- `scale` needs `type: number` and a `range`, both `[min, max]` with
  `min < max`, and cannot be combined with `map`, `map_set` or `values`.
- Volume works the same way: `media_player` `volume_level` is 0–1, so
  `range: [0, 100]` with `scale: [0, 1]`.
- Prefer `scale` with an `attribute` get over a `template` get computing a
  percentage: an attribute is pushed by the websocket (state verification
  can wait for it), a template is rendered over REST and cannot be
  subscribed to.

Coercion example — HA sensors often report booleans as `1`/`0`:

```yaml
properties:
  power:
    type: boolean
    entity: switch.plug
    map:
      '1': true
      '0': false
    set: { kind: inferred }
```

#### Action bindings

```yaml
actions:
  play:
    kind: service
    service: media_player.media_play
    target:
      entity_id: media_player.living_room
  mute:
    kind: service
    service: media_player.volume_mute
    target:
      entity_id: media_player.living_room
    data:
      is_volume_muted: true
```

`kind: service` calls the service over REST, merging `target`, then `data`,
then the call arguments into the payload (later keys win).

```yaml
actions:
  boost:
    kind: script
    script: script.boost
    fields:
      minutes: $minutes
    parameters:
      - name: minutes
        type: number
        required: true
        range: [1, 60]
```

`kind: script` runs the script over REST (`script.turn_on`) with the
declared `fields`, interpolating `$name` placeholders from the call
arguments; a placeholder whose argument is missing is omitted, keeping
optional arguments optional.

The optional `parameters` contract is enforced at call time, before any HA
call: required presence, `type` (`string`/`number`/`power`/`enum`), allowed
`values` and numeric `range`. It applies to both formats. When `parameters`
is declared, placeholders are cross-checked against it at load: a `$name`
placeholder without a matching declared parameter is an orphan and fails
the load; without a declared contract, placeholder names stay open and
pass the validation.

#### Load-time validation

Strategy-format entries are validated when the inventory loads; flat-format
entries are left untouched (retrocompatibility). Failures cite the device
and the property or action:

```text
Invalid HA binding for device "lamp_living_room", property "power": unknown get kind "levitate" (expected: state, attribute, template, script, service_response)
```

Checked among others: unknown strategy kinds, service id format
(`domain.service`) and script id format (`script.<name>`), orphan
placeholders, `inferred` sets on non-boolean contracts, declared `values`
with a non-string `type`, value-contract coherence (`map` targets coercible
to the declared `type` and inside the declared `values`, `map_set` keys
inside `values`), set-direction bijectivity (a non-bijective `map` without
an explicit `map_set` is rejected when the set strategy writes the value),
and the flat/strategy mix described in the migration section below.

### Migrating from the flat format

The flat format keeps working; migrate incrementally with these
equivalences:

| Flat | Strategy format |
|---|---|
| `attribute: x` | `get: { kind: attribute, attribute: x }` |
| (nothing declared) | `get: { kind: state }` (default) |
| `set_service: s` + `set_value_key: k` | `set: { kind: service, service: s, key: k }` |
| `set_service: s` (alone) | `set: { kind: inferred }` |
| action `service` / `target` / `data` | `kind: service` with the same `target` / `data` |

Two legacy behaviors are intentionally not reproduced:

- **`set_service` with a `{value}` template** (e.g. `lock.{value}`) — the
  flat config normalizes to `inferred`, which resolves the services from the
  **entity** domain, while the template resolved them from its own domain.
  The boolean behavior is preserved only when the two domains agree and the
  word matches (`lock.{value}` on a `lock.*` entity); otherwise — e.g. a
  `cover.{value}` template, which wrote `cover.on` — declare an explicit
  `kind: service` set strategy.
- **`set_service` called as-is for non-boolean values** without
  `set_value_key` — declare an explicit `service` or `script` set strategy
  instead; the non-boolean value would otherwise resolve the invalid
  `<domain>.unknown` service.

The flat `attribute` field remains valid on strategy-format properties (it
feeds the get side when `get` is omitted), and mixing flat set fields with
the strategy format is rejected: a property carrying `get`/`set` must not
also carry `set_service`/`set_value_key`, since the flat set fields would be
silently ignored. That mix fails the load with the device and property
cited, in line with the rest of the load-time validation — the
retrocompatibility contract covers the pure flat format, never the hybrid.

The value contract (`type` / `values` / `map` / `map_set`) is shared by both
formats at runtime; it is only load-validated on strategy-format properties,
so flat configs with an unknown `type` keep the legacy on/off/number
heuristic.

## Approval channel

The plugin also provides the `homeassistant` approval channel: it asks a person
to approve through a Home Assistant notification, outside the agent's reach
(assurance level `out_of_band_code`). It is configured under
`approval.channels.homeassistant` and sends through the `url` and `token` of
`drivers.homeassistant`, which must both be set.

```yaml
drivers:
  homeassistant:
    url: http://homeassistant.local:8123
    token: <long-lived-access-token>

approval:
  channels:
    homeassistant:
      mode: code # or actionable
      codeTtlSeconds: 300 # capped at 3600
      approvers:
        alice: notify.mobile_app_alice
        bob: notify.mobile_app_bob
```

| Key | Default | Description |
|---|---|---|
| `approvers` | `{}` | The notify service (`notify.<name>`) of each approver, by name. |
| `codeTtlSeconds` | `300` | How long a request stays valid, in seconds (at most 3600). |
| `mode` | `code` | `code`: the notification carries a 6-digit one-time code that the person gives to the agent. `actionable`: it carries **Approve** and **Deny** buttons (Home Assistant companion app), heard over a websocket the channel opens on start. |

Unknown keys are rejected; errors name the faulty path (for example
`approval.channels.homeassistant.approvers.alice`), never its value.

At startup the channel reads the notify services of Home Assistant
(`GET /api/services`) and fails the start, naming the approver, when one of the
`approvers` services does not exist
(`approval.channels.homeassistant.approvers.bob: notify.x14 does not exist in
Home Assistant (available: notify.mobile_app_bob, ...)`). If the list cannot be
read (Home Assistant unreachable, an error status, an unexpected answer), it
only warns that approvals may fail. The token is never printed. A failed send
is printed on stderr as `Home Assistant could not be reached` or
`Home Assistant answered <status>`, without the code, token or service.

The answer path depends on the mode: `actionable` is `direct` (the tap reaches the server through Home Assistant, never through the agent or the MCP client), `code` is `relayed` (the person gives the code to the agent). Only secret questions need `direct`. The channel only approves actions: questions (`ask` with `approval`) are never sent to it, as a code or a button cannot carry their answer. The notifications are for the approvers the rules chose (`to` of the rule, else the device owners, else `defaultApprovers`), see the [`@opennest/mcp` README](../mcp/README.md#approval).

The channel notifies the approvers the runtime chose for the request; names
without an entry in `approvers` are skipped, and a request with none left
cannot use the channel. When several approvers are notified, one accepted
notification is enough and any one of them can approve. The notification text
is the request text rendered by the runtime. Companion app notifications
(`notify.mobile_app_*`) are dismissed once the request is answered, released
or expired.

## Exports

| Export | Kind | Description |
|---|---|---|
| default | `OpenNestPlugin` | The plugin: driver `homeassistant` and approval channel `homeassistant`, each with its `configSchema` |
| `HADriver` | class | Home Assistant driver (REST + websocket) |
| `HA_CONFIG_SCHEMA` | object | JSON Schema of `drivers.homeassistant` |
| `HA_APPROVAL_CONFIG_SCHEMA` | object | JSON Schema of `approval.channels.homeassistant` |
| `HomeAssistantApprovalConfig` | type | The validated `approval.channels.homeassistant` section |
| `validateDeviceBindings` | function | Load-time validation of a device's HA bindings |
| `HAWsAuthError` | class | Fatal websocket authentication error (`auth_invalid`) |
| `STATE_CACHE_TTL_MS`, `EVENT_VERIFY_TIMEOUT_MS` | constants | Per-program REST cache TTL and `event` verification timeout |
| `HARawPropertyConfig`, `HARawActionConfig`, `HABinding`, `HAGetStrategy`, `HASetStrategy`, `HAActionStrategy` | types | Binding configs and strategies |
