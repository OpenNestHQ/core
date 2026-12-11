# @opennest/rules

Operator-configured middlewares for OpenNest. The `middlewares:` section of the YAML inventory chooses and configures a fixed catalog (`block`, `clamp`, `set`, `confirm`, `ask`); conditions are written in a small rule language. Nothing in the YAML can run code: no JS evaluation, no regular expression built from YAML, no dynamic import. Everything is parsed and checked once, at startup. The package writes nothing to stdout or stderr.

```bash
npm install @opennest/rules
```

```ts
import { parseRules } from '@opennest/rules'
import { OpenNestClient } from '@opennest/sdk'

const rules = parseRules(inventory.middlewares, {
  timezone: inventory.timezone,
})
const client = new OpenNestClient({ devices, middleware: rules.middleware })
// after a run: rules.takeAdjustments(programId)
```

`parseRules(section, { timezone?, now?, env? })` throws `RulesConfigError` (with `path`, e.g. `middlewares[2].config.max`, and the `column` for expression errors). `timezone` is an IANA zone (default: the machine's), `now` an injectable clock, `env` where secrets are read (default `process.env`). `parseCondition(source)` parses a single condition. `rules.summaries` lists `{ name, use, when }` per rule.

## The YAML section

```yaml
timezone: Europe/Paris # optional, inventory-wide

middlewares:
  - id: night-heating-cap
    use: clamp
    when: device.type == thermostat and property == temperature and time between 22:00 and 07:00
    config: { max: 19 }

  - id: camera-guard
    use: block
    when: device.type == camera and property == power and value == off
    config: { reason: 'Cameras stay on' }

  - use: ask
    when: device.type in [tv, speaker] and property == volume and value > 60
    question:
      type: choice
      message: '{device}: volume {value} is loud. What should I do?'
      options:
        keep: { label: 'Keep {value}', then: continue }
        lower: { label: 'Lower to 30', then: { set: 30 } }
        skip: { label: "Don't change it", then: skip }

  - id: door-pin
    use: ask
    when: device.type == door and method == unlock
    question: { type: text_input, message: 'PIN?', scope: statement }
    expect: { equals: { env: DOOR_PIN } } # mismatch: blocked with "wrong answer"

  - use: confirm
    when: device.type == garage and method == open
    config: { message: 'Open {device}?' }
```

Each entry has `use`, an optional `id`, an optional `when` (absent = always) and the fields of its kind. Unknown keys are errors.

## Rule language

| Variable                                                 | Meaning                                                                                           |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `device.id`, `device.type`, `device.room`, `device.name` | the target device                                                                                 |
| `device.tags`, `device.owners`                           | lists                                                                                             |
| `action`                                                 | `set`, `increment`, `read` or `invoke` (any other literal is a startup error)                     |
| `property`                                               | set / increment / read only                                                                       |
| `method`                                                 | invoke only                                                                                       |
| `value`                                                  | requested value (set: the value; increment: the delta); power values are the strings `on` / `off` |
| `args.<name>`                                            | invoke argument                                                                                   |
| `time`                                                   | `HH:MM` in `timezone`                                                                             |
| `weekday`                                                | `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun` (any other literal is a startup error)            |
| `date`                                                   | `YYYY-MM-DD` in `timezone`                                                                        |

Literals: numbers (`19`, `-2.5`), times (`22:00`, two digits each), dates (`2026-12-24`), quoted strings (`'living room'`), bare words (`thermostat`), lists (`[tv, speaker]`). Any other bare word is a string, but one that starts with a digit must be quoted (`'3d-printer'`).

Operators, from lowest to highest precedence: `or`, `and`, `not`, comparisons (`==` `!=` `<` `>` `<=` `>=`, `in [list]`, `not in [list]`, `x in device.tags`, `between A and B`), parentheses.

- `==` / `!=` compare values of the same type; different types are not equal. `<` `>` `<=` `>=` and `between` only work on numbers, times and dates, otherwise they are false.
- `between` is inclusive on numbers and dates. On times the start is inclusive, the end exclusive, and it wraps past midnight (`22:00 and 07:00`).
- A variable with no value for the action (`property` on an invoke, `value` on a read) makes every comparison using it false, including `!=`.
- Checked at startup: syntax, impossible comparisons (`time > 5`), comparisons with no variable on either side (`proprety == temperature`, usually a misspelled variable), malformed times and dates. Errors give the path and the column.

## Catalog

Every rule evaluates `when` first; if false it passes the action on unchanged.

| `use`     | Config                                                 | Behavior                                                                                                                                                                                                             |
| --------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `block`   | `reason` (required)                                    | blocks the action with the reason                                                                                                                                                                                    |
| `clamp`   | `min`, `max` (at least one)                            | caps a numeric `set`. A matching `increment` is blocked with the hint `use an absolute value, e.g. <property> = <max or min>` (no device read, so `+=` cannot bypass the cap). A non-number value is left unchanged. |
| `set`     | `value` (number or string)                             | rewrites the value of a `set` or `increment` (an increment becomes a set). Set a boolean with `on` / `off`, not `"true"`.                                                                                            |
| `confirm` | `message` (template, optional)                         | asks the user to confirm; no = blocked. The answer covers this statement, device and action within the current program run.                                                                                          |
| `ask`     | `question`, then `then` / per-option `then` / `expect` | asks a question and applies the outcome of the answer                                                                                                                                                                |

Rewritten values still go through the VM's typed-write checks (`type`, `range`, `values`), which run after middleware.

### `ask`

`question.type` is `choice`, `number_input` (`min`, `max`) or `text_input` (`placeholder`); all take `message` and `scope` (`device`, the default, or `statement`). A question is asked once per program run and statement (and device, unless `scope: statement`).

- `choice`: each option has a `label` and a `then` (default `continue`).
- `number_input`: one `then` (default `continue`).
- `text_input`: either a `then`, or `expect: { equals: <text | { env: NAME }> }` with an optional `onMismatch` (default `{ block: 'wrong answer' }`); a match continues. The comparison is constant-time and the expected text is never shown.

### Outcomes

`continue`, `skip` (the action is silently not performed), `block` (`Blocked by rule "<name>"`), `{ block: '<reason>' }`, `{ set: <value> }` and `{ set: $answer }`. `$answer` is the answer of the user and is only allowed in the `then` of a `number_input` or of a `text_input` without `expect`.

## Templates

`message` and `label` accept `{device}` (name), `{room}`, `{type}`, `{property}`, `{method}` and `{value}`. An unknown placeholder is a startup error. There is no escape for literal braces: `{` and `}` always delimit a placeholder.

## Secrets

`{ env: NAME }` reads the environment variable at startup (from `options.env`, default `process.env`). A missing or empty variable is a startup error. Secret values never appear in errors, logs, traces or adjustments.

A PIN asked through an agent (MCP) is typed to the agent, which forwards it: it protects against accidents, not against the agent. For real secrets, use a human approval channel.

## Order and naming

Rules run in YAML order, as one block that the application places before any middleware it adds itself. A rule is named `rule:<id>` when it has an `id` (letters, digits, `-`, `_`; unique), else `rule:<index>:<use>` (index from 0, e.g. `rule:2:block`). The name appears in traces, in the blocked message (`Blocked by middleware "rule:camera-guard": Cameras stay on`), in `adjustments[].rule` and in the startup log of the MCP server.

## Adjustments

Each rewrite made by `clamp`, `set` or an `ask` outcome `{ set }` is recorded, keyed by `programId`: `{ deviceId, property, requested, applied, rule }`. `requested` is the original value; for an increment turned into a set it is the signed delta (`"+5"`, `"-2"`). A rewrite is recorded only if the pipeline goes on to execute it (a later rule that blocks or skips cancels it), once per program run, statement, device, property and rule. `rules.takeAdjustments(programId)` returns and clears them. The MCP server adds them to completed and failed results as `adjustments`, only for values actually written, and a rewrite made before a pause is reported when the program completes. Rewrites of a program abandoned with `cancel` are not reported: the session is reset, so there is nothing to check them against.
