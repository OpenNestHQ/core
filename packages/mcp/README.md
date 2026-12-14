# @opennest/mcp

A stdio [MCP](https://modelcontextprotocol.io) server that exposes the OpenNest HomeDSL runtime to AI agents. The agent writes HomeDSL, the server parses, validates and executes it against your device inventory, and reports a structured result.

## Installation

Requires Node.js >= 24.

Run it without installing, pointing it at your device inventory:

```bash
OPENNEST_YAML=/absolute/path/to/opennest.yaml npx @opennest/mcp
```

Or install it globally, which provides the `opennest-mcp` command:

```bash
npm install -g @opennest/mcp
OPENNEST_YAML=/absolute/path/to/opennest.yaml opennest-mcp
```

To run it from source, see [Development](#development).

TypeScript consumers also need `@types/node`: the type declarations of the upstream `@modelcontextprotocol/server` package reference Node globals.

### Client configuration

Typical MCP client entry:

```json
{
  "mcpServers": {
    "opennest": {
      "command": "npx",
      "args": ["@opennest/mcp"],
      "env": { "OPENNEST_YAML": "/absolute/path/to/opennest.yaml" }
    }
  }
}
```

### Environment variables

| Variable                      | Default         | Description                                                                                                                                                                                                                                      |
| ----------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENNEST_YAML`               | `opennest.yaml` | Path to the device inventory (relative to the working directory).                                                                                                                                                                                |
| `OPENNEST_MAX_FAILED_RESUMES` | `2`             | Invalid answers tolerated before giving up: per pending interaction (`respond`, then it is cancelled; approval codes have their own fixed limit) and per suggestion (`answer_suggestion`, then only that suggestion is dismissed). Integer >= 1. |

The inventory is loaded once at startup. If it is missing, unreadable or invalid (including its [`approval`](#approval) section), or if one of its plugins cannot be loaded, the server prints a message to stderr and exits with code 1 without serving. stdout is reserved for the MCP protocol; all diagnostics go to stderr. A YAML syntax error is reported by reason, line and column only, without quoting the file.

At startup the server also warns on stderr (and still starts) when a sensitive device cannot be approved: once per owner of a sensitive device who has no entry in `approval.homeassistant.notify.owners`, once for sensitive devices without owners when `notify.default` is not set, and once when sensitive devices need more than `client_elicitation` but no approval channel is configured (`N sensitive devices, no approval channel: their writes will be refused`). A device is sensitive when a write to one of its declared actions or properties needs approval under the policy (default sensitive type or a rule). Warnings name owners and device ids, never a token.

## Home Assistant

The server only ships the `mock` driver. The `homeassistant` driver comes from the [`@opennest/plugin-homeassistant`](../plugin-homeassistant/README.md) plugin: list it under `plugins:` in the inventory and configure it under `drivers:`.

```yaml
plugins:
  - '@opennest/plugin-homeassistant@^0.1.0'

drivers:
  homeassistant:
    url: http://homeassistant.local:8123
    token: <long-lived access token>
```

The rest of the inventory (`rooms`, `devices`) and the device bindings are described in the [plugin README](../plugin-homeassistant/README.md#home-assistant-driver).

The inventory loads and runs the plugins it lists, so it is **equivalent to code**: protect it like a script.

Have `npx` fetch the plugin together with the server. Pin both versions in host configurations (replace `x.y.z`), so that a restart does not silently pick up a newer release:

```json
{
  "mcpServers": {
    "opennest": {
      "command": "npx",
      "args": [
        "-y",
        "-p",
        "@opennest/mcp@x.y.z",
        "-p",
        "@opennest/plugin-homeassistant@x.y.z",
        "opennest-mcp"
      ],
      "env": { "OPENNEST_YAML": "/absolute/path/to/opennest.yaml" }
    }
  }
}
```

Installing the plugin next to the inventory also works, either into `.opennest/plugins/` next to the YAML file (run the command from the directory containing the YAML file):

```bash
npm install --prefix .opennest/plugins --ignore-scripts "@opennest/plugin-homeassistant@^0.1.0"
```

or in the project holding the YAML file (the nearest directory with a `package.json`):

```bash
npm install "@opennest/plugin-homeassistant@^0.1.0"
```

Both locations are searched before the copy fetched by `npx`. A copy that does not satisfy the range of the `plugins:` entry is skipped, and so is, on POSIX systems, a copy in a directory writable by others or owned by another user than you or root: see the [search order](../devices/README.md#where-package-names-are-looked-up) and the [trust rule](../devices/README.md#trust).

At startup, the server prints on stderr where each plugin of the inventory was loaded from, followed by the copies it skipped:

```text
OpenNest plugin <name> <version> loaded from <file>
  skipped <directory>: <reason>
```

`<version>` is omitted when the plugin has none (a single local file, for instance).

## Approval

An agent can answer `respond` on its own, so a question asked there is no protection for a sensitive action. Actions that need approval are therefore answered by the **user**, through a channel the agent does not control: a Home Assistant notification, or the MCP client's own elicitation dialog. If no channel can reach the user, the program is cancelled. Nothing ever falls back to the agent. This is a proof of concept: it has not been tried against a real Home Assistant instance.

**It is on by default**, even when the inventory has no `approval` section: writes and actions on devices of type `lock`, `door`, `garage_door`, `alarm` and `alarm_panel` require `out_of_band_code`, except calls to the securing actions (`lock`, `close`, `arm*`) and unless a rule says otherwise: an explicit rule level can lower or raise the default. Without a Home Assistant channel, actions that need `out_of_band_code` are refused (`approval_unavailable`).

### The `approval` section

A top-level section of the inventory, next to `drivers` and `devices`. Every key is optional, except `match` in each rule and `notify` inside `homeassistant` (its services are written `notify.<name>`). A bare `approval:` (no value) is rejected, while `approval: {}` is accepted and gives the defaults. Unknown keys are rejected.

```yaml
drivers:
  homeassistant:
    url: http://homeassistant.local:8123
    token: <long-lived-access-token>

approval:
  defaults: true # the default sensitive types need approval
  inlineWaitSeconds: 20 # push approvals only, capped at 60
  rules: # first match wins: put the stronger and narrower rules first
    - match: { type: light, room: bedroom, action: power }
      level: out_of_band_code
    - match: { type: light, room: bedroom }
      level: client_elicitation
    - match: { device: door_office }
      level: none
  homeassistant:
    mode: code # or actionable
    codeTtlSeconds: 300 # capped at 3600
    notify:
      default: notify.mobile_app_phone
      owners:
        alice: notify.mobile_app_alice
```

| Key                 | Default | Description                                                                                                                                                           |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaults`          | `true`  | Whether the default sensitive types need approval. `false` leaves only your rules.                                                                                    |
| `rules`             | `[]`    | `{ match: { type?, room?, device?, action? }, level? }`. All the `match` fields that are set must apply; `device` is a device id, `action` a property or method name. |
| `inlineWaitSeconds` | `20`    | How long a push approval is waited for inside a tool call (at most 60).                                                                                               |
| `homeassistant`     | none    | The [Home Assistant channel](#home-assistant-channel). Without it, only elicitation is left.                                                                          |

`level` is `client_elicitation`, `out_of_band_code`, `device_signature` or `none` (see the [assurance levels](../vm/README.md#assurance-levels)). No channel provides `device_signature` yet, so such actions are refused.

How the level of an action is chosen:

1. **Reads are never guarded.**
2. The **first** matching rule wins. A broad rule placed first hides a later, stronger one.
3. A rule with an explicit `level` applies as written, even if it lowers a default, `none` included.
4. A rule **without** `level` means `client_elicitation`, and never lowers a default: a sensitive action stays at `out_of_band_code`.
5. With no matching rule, the defaults apply. **Securing actions are exempt**: calls to `lock`, `close` and any action whose name starts with `arm`. This covers actions only: a property write such as `locked = true` still needs approval.

The policy goes by the device `type` in the inventory: a lock declared as a `switch` is not guarded unless a rule matches it.

One approval covers all the sensitive actions of a statement (for example every target of an `@all` variable), at the strongest of their levels: all of them run, or none.

### Channels

Channels are tried from the strongest down, skipping those weaker than the required level: first Home Assistant (`out_of_band_code`) if configured and able to reach the right people, then MCP elicitation if the level is `client_elicitation` and the client supports it. If a notification cannot be sent, the next allowed channel is tried. If none is left, the program is cancelled (`approval_unavailable`).

Questions that require approval (`ask()` with `approval`, for embedders) can only be answered through elicitation, so those above `client_elicitation` are refused. **Secret questions are always refused** in this proof of concept.

### Home Assistant channel

It uses the `url` and `token` of `drivers.homeassistant`, which must be set. The notification describes the actions, rendered by the server from the planned actions, never from text written by the agent. Each action is one line that starts with the device from the inventory, for example `Front door (lock in entrance): run unlock(code="1234")` or `Garage (door in entrance): set position to "100"`. Values chosen by the agent are quoted, capped at 40 characters (then `…`), and control, format and bidirectional characters are removed from every field. Elicitation dialogs use the same text.

- **`mode: code`** (default; any `notify` service): the notification carries a 6-digit one-time code, valid for `codeTtlSeconds` (default 300, at most 3600). The user gives it to the agent, which calls `respond` with `{ "type": "approval", "code": "482913" }`. A wrong or missing code returns `invalid_code`; the third wrong code for a request cancels the program (`interaction_aborted`), whatever `OPENNEST_MAX_FAILED_RESUMES` says. When three approval requests end this way or expire within 10 minutes (a request cancelled after a wrong code or past its expiry counts too), new approval requests are refused for 10 minutes (`approval_unavailable`). A code cannot deny: use `cancel`.
- **`mode: actionable`** (Home Assistant companion app): the notification carries **Approve** and **Deny** buttons, and no code. The request also lasts `codeTtlSeconds`. The server listens for `mobile_app_notification_action` events over a websocket (Home Assistant may require an administrator token for that subscription). Limits:
  - a tap made while the websocket is down is lost, and the request expires;
  - if the subscription is refused, it is only retried on the next reconnection;
  - a `notify` target that is not a companion app shows no buttons, so its requests can only expire.

The notification is dismissed on the companion app (`notify.mobile_app_*` targets only) once the request is approved, denied, expired or cancelled. A notification still open when the server shuts down stays on the phone.

**Who is notified**: a device without `owners` uses `notify.default`; a device with `owners` uses the targets of those owners in `notify.owners`, and never falls back to the default. For a batch, only targets eligible for **every** action receive it; if there is none, the channel cannot be used. When there are several targets, the request succeeds if at least one accepts the notification (failures of the others are not reported), and any one recipient can approve.

### What the agent sees

The result is `waiting_for_approval`:

```ts
{
  status: 'waiting_for_approval'
  approval: {
    channel: string // e.g. 'Home Assistant'
    method: 'code' | 'push'
    prompt: string // what to tell the user, and how to call `respond`
    expiresAt: string // ISO 8601
  }
}
```

- `method: 'code'`: ask the user for the code and relay it. Never guess it.
- `method: 'push'`: the tool call first waits up to `inlineWaitSeconds` (about 20 s) for the tap; the single tool queue is held, so other tools wait meanwhile. If it returns `waiting_for_approval`, ask the user to approve on their phone, then call `respond` with `{ "type": "approval" }` to check (same wait).

While an approval is pending, `run_dsl` and `answer_suggestion` are `blocked` (`interaction_pending`), any other `respond` type gets `approval_required` (without spending the budget), `get_session` shows `pendingApproval` instead of `pendingInteraction`, and `cancel` abandons the program. Codes never appear in results or in `get_session`. After `expiresAt`, `get_session` no longer shows the approval but the program is still pending: `respond` with `{ "type": "approval" }` returns `approval_expired` and cancels it.

When the user approves during a tool call (a push tap within the inline wait, a code or push approval confirmed with `respond`, or an accepted elicitation) and the program then completes, the `completed` result says so:

```ts
{
  status: 'completed'
  // ...result, deviceFailures, suggestions
  approval?: {
    status: 'approved'
    channel: string // e.g. 'Home Assistant', or 'MCP client'
    method: 'code' | 'push' | 'elicitation'
  }
}
```

It never carries a code or any other request data. The agent should tell the user the action was approved. It is absent when no approval was resolved during that call, including when the program paused on a question after the approval and completed in a later call. If one call resolves several approvals, the last one is reported.

### Elicitation

Elicitation is the last resort. Channels at or above the required level are tried first, so a configured Home Assistant channel takes a `client_elicitation` action approval whenever it has a target for it. The client's own dialog is used only when no channel supports the request or every send fails, the level is `client_elicitation`, and the client declares form-mode elicitation; the agent then does not receive `waiting_for_approval`. For an action, accepting with `approve: true` runs it; anything else is a denial.

**Elicitation trusts the MCP client.** A client hook or a full-access mode can accept it with no human involved. That is why it is used only for `client_elicitation`, and never for the default sensitive types unless a rule lowers them to it.

The `opennest-mcp` command serves the 2025-era protocol (`elicitation/create`): the tool queue is held while the user answers, for at most 300 s, after which it counts as a denial. The 2026-07-28 multi round-trip elicitation is available to embedders of `createOpenNestServer`, provided the same server instance receives the call and its retry (for example `serveStdio` with a factory, over one connection).

### Embedding

`createOpenNestServer` does **not** install the guard: the CLI does. An embedder must add `createApprovalMiddleware` (re-exported by `@opennest/sdk`) to its client, with its own policy, or there is no policy-based action approval (`ask()` questions with `approval` still require it). Channels are passed as `approval: { channels, inlineWaitMs }`, where each channel implements `HumanApprovalChannel`. The inventory policy and the Home Assistant channel are not exported by this package. With no channel, elicitation is the only way to approve.

### Known limitations

- The Home Assistant driver (`@opennest/plugin-homeassistant`) rejects action arguments named after an HA target key (`entity_id`, `device_id`, `area_id`, `floor_id`, `label_id`) or named `target`, and always applies the configured `target` last, so an argument cannot redirect a service call to another entity. When an action declares `parameters`, undeclared arguments are rejected. An action **without** declared `parameters` still passes its other arguments to the service as data (they can override the configured `data`), so the service itself decides what they do: declare `parameters` on generic service actions, or do not expose services whose data can reach other entities.

## Tools

| Tool                | Input                                             | Description                                                                                                     |
| ------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `run_dsl`           | `{ dsl: string, dryRun?: boolean }`               | Parse, validate and execute a HomeDSL program. With `dryRun: true` the program is only checked, never executed. |
| `respond`           | `{ response: { type, ... } }`                     | Answer the pending user interaction. The `type` must match the interaction; no id is needed.                    |
| `answer_suggestion` | `{ suggestionId: string, answer: { type, ... } }` | Answer an optional follow-up from a `completed` result's `suggestions[]` (see below).                           |
| `cancel`            | `{}`                                              | Cancel the pending program and reset the session. Safe to call when nothing is pending.                         |
| `get_session`       | `{}`                                              | Read-only summary of the session: variables, `$it`, recent history, pending interaction.                        |

`respond.response` is one of:

```ts
| { type: 'device_selection'; deviceId: string }
| { type: 'confirmation'; confirmed: boolean }
| { type: 'text_input'; text: string }
| { type: 'number_input'; value: number }
| { type: 'choice'; value: string }
| { type: 'action_parameter'; values: Record<string, string> }
| { type: 'approval'; code?: string } // see Approval; `code` is 6 digits
```

`run_dsl`, `respond` and `answer_suggestion` can all lead to an [approval](#approval).

### Suggestions

A `completed` result may carry `suggestions: SuggestionPrompt[]`, optional follow-up questions about what just ran:

```ts
{ id: string; devices: string[] /* device names */ } & (
  | { type: 'text_input'; prompt: string; placeholder?: string }
  | { type: 'number_input'; prompt: string; min?: number; max?: number }
  | { type: 'choice'; prompt: string; choices: { id: string; label: string }[] }
)
```

`answer_suggestion.answer` is `{ type: 'text_input'; text }`, `{ type: 'number_input'; value }` or `{ type: 'choice'; value }` (a `choices[].id`). The result is `completed` (with the follow-up's own entries in `result.executed`, and the remaining open suggestions), `waiting_for_user` (the follow-up paused: resolve with `respond`) or `failed`. Never answer a suggestion on the user's behalf. A new `run_dsl` drops all open suggestions; answering one keeps the others; `get_session` lists the open ones (without internal data). An invalid answer is retryable up to `OPENNEST_MAX_FAILED_RESUMES` times per suggestion, then only that suggestion is dismissed (`suggestion_aborted`).

### Resources

| URI                        | MIME type          | Content                                                                                                                                      |
| -------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `opennest://dsl-reference` | `text/markdown`    | The HomeDSL reference for this inventory.                                                                                                    |
| `opennest://devices`       | `application/json` | Snapshot of the inventory: `id`, `type`, `room`, `name`, and when available `owners`, `tags` and `capabilities` (`{ properties, actions }`). |

## Operator rules (middlewares)

The inventory may declare rules that shape what the agent's programs can do: refuse an action, cap a value, ask the user something first. The server only runs a fixed catalog (`block`, `clamp`, `set`, `confirm`, `ask`); the YAML chooses and configures it and never runs code.

```yaml
timezone: Europe/Paris

middlewares:
  - id: night-heating-cap
    use: clamp
    when: device.type == thermostat and property == temperature and time between 22:00 and 07:00
    config: { max: 19 }
  - use: block
    when: device.type == camera and property == power and value == off
    config: { reason: Cameras stay on }
```

- Rules are checked at startup. A mistake (syntax, unknown key, missing secret) stops the server with a message on stderr naming the path, for example `middlewares[0].when`.
- At startup, one stderr line per rule: `OpenNest rule rule:night-heating-cap (clamp) when device.type == thermostat and property == temperature and time between 22:00 and 07:00` (a multi-line condition is printed on one line). Rules without an `id` are named `rule:<index>:<use>`.
- A blocked action fails with the rule's name and reason; an `ask` or `confirm` rule is a normal `waiting_for_user` answered through `respond`.
- When a rule changes a value that is then written, the `completed` result carries `adjustments: [{ deviceId, property, requested, applied, rule }]`, and the handshake instructions tell the agent to report the applied value to the user. A `failed` result carries them too, for the values written before the failing statement. A rewrite made before a pause is reported when the program completes. Rewrites of a program abandoned with `cancel` are not reported (the session is reset).
- Rules run before any other middleware. Changing rules means restarting the server.
- An `ask` PIN is typed to the agent, which forwards it: use it for convenience, not for real secrets. For those, use a human approval channel.

Full reference (rule language, catalog, templates, secrets): [`@opennest/rules`](../rules/README.md).

## Results

Every tool returns a `ToolResult` envelope, both as JSON text content and as `structuredContent`.

```ts
type ToolResult =
  | {
      status: 'completed'
      result?: RunResultSummary
      session?: SessionSummary
      deviceFailures?: { deviceId: string; message: string }[]
      approval?: ApprovalReceipt // see Approval
    }
  | { status: 'waiting_for_user'; interaction: InteractionPrompt }
  | { status: 'waiting_for_approval'; approval: ApprovalPrompt }
  | {
      status: 'blocked'
      error: {
        code:
          | 'interaction_pending'
          | 'no_pending_interaction'
          | 'no_pending_approval'
        message: string
        interactionType?: string
      }
    }
  | {
      status: 'failed'
      error: { code: string; message: string; hint?: string }
    }
```

- `completed` — the program ran (or `dryRun` checked it). After a run, `result` holds `{ status, executed, errors }`, where `executed` lists only the statements of this program. A successful `dryRun` returns a bare `{ status: 'completed' }` with no `result`. `get_session` returns `session` instead.
- `deviceFailures` — present on `completed` only when a device driver rejected a command (action or property write). The program itself ran, so the status stays `completed`: **report `deviceFailures` to the user**. `execution_failed` covers VM/runtime errors.
- `waiting_for_user` — execution is suspended until the user answers `interaction`.
- `waiting_for_approval` — execution is suspended until the user approves through their own channel (see [Approval](#approval)).
- `blocked` — the call is not allowed in the current state (see error codes).
- `failed` — the call failed; `error.code` is one of the codes below.

### InteractionPrompt

Interaction ids are never exposed: `respond` targets the single pending interaction automatically. `choices[].id` values are device or option ids and are what you send back: as `deviceId` for `device_selection`, as `value` for `choice`.

```ts
type InteractionPrompt =
  | {
      type: 'device_selection'
      prompt: string
      choices: { id: string; label: string }[]
    }
  | { type: 'confirmation'; prompt: string }
  | { type: 'text_input'; prompt: string; placeholder?: string }
  | {
      type: 'number_input'
      prompt: string
      min?: number
      max?: number
      step?: number
    }
  | { type: 'choice'; prompt: string; choices: { id: string; label: string }[] }
  | {
      type: 'action_parameter'
      prompt: string
      missing: {
        name: string
        type: 'string' | 'number' | 'power' | 'enum'
        values?: string[]
      }[]
    }
```

### Error codes

| Code                           | Status    | Meaning                                                                                                                                                                                  |
| ------------------------------ | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse_error`                  | `failed`  | The HomeDSL program has a syntax error.                                                                                                                                                  |
| `validation_error`             | `failed`  | The program parsed but failed static validation (unknown device, unsupported property, ...).                                                                                             |
| `execution_failed`             | `failed`  | The program was valid but the VM/runtime reported errors (device driver failures are `deviceFailures`).                                                                                  |
| `interaction_pending`          | `blocked` | `run_dsl` or `answer_suggestion` was called while an interaction is pending. `respond` or `cancel` first.                                                                                |
| `no_pending_interaction`       | `blocked` | `respond` was called with nothing pending. (Also a retryable `failed` code, see below.)                                                                                                  |
| `interaction_id_mismatch`      | `failed`  | The answer targeted a stale interaction. Retryable.                                                                                                                                      |
| `interaction_type_mismatch`    | `failed`  | The answer `type` does not match the pending interaction or suggestion. Retryable; for a suggestion it spends no budget.                                                                 |
| `unknown_device_id`            | `failed`  | A `device_selection` answer named a device that is not among the choices. Retryable.                                                                                                     |
| `no_pending_program`           | `failed`  | The session lost its suspended program. Retryable.                                                                                                                                       |
| `no_session`                   | `failed`  | The core could not resume because there is no active session.                                                                                                                            |
| `invalid_response`             | `failed`  | An answer to a text/number/choice question was rejected (empty, out of range, unknown option). Retryable.                                                                                |
| `suggestion_not_found`         | `failed`  | `answer_suggestion` named a suggestion that was answered or dropped by a newer command. Not retryable.                                                                                   |
| `suggestion_unavailable`       | `failed`  | The suggestion's name is not registered in this runtime (e.g. after a restart). Not retryable.                                                                                           |
| `suggestion_aborted`           | `failed`  | Too many invalid answers to one suggestion; only it was dismissed (session and siblings kept).                                                                                           |
| `interaction_aborted`          | `failed`  | Too many invalid answers (`OPENNEST_MAX_FAILED_RESUMES`), three wrong approval codes for one request, or an approved action could not be resumed; the program was cancelled. Start over. |
| `approval_required`            | `failed`  | `respond` used another `type` while an approval is pending. Only the user can approve.                                                                                                   |
| `approval_unavailable`         | `failed`  | No channel can reach the user, the question needs a secret, or approvals are paused after repeated failures (10 minutes); the program was cancelled. Not retryable.                      |
| `approval_denied`              | `failed`  | The user denied the action; it was not run and the program stopped.                                                                                                                      |
| `approval_expired`             | `failed`  | The request expired; the program was cancelled. Call `run_dsl` again to send a new one.                                                                                                  |
| `invalid_code`                 | `failed`  | The approval code is wrong or missing; the approval stays pending. Retryable up to three wrong codes per request.                                                                        |
| `no_pending_approval`          | `blocked` | `respond` with `type: "approval"` while no approval is pending.                                                                                                                          |
| `unsupported_interaction_type` | `failed`  | The runtime suspended on an interaction type this server cannot present.                                                                                                                 |
| `core_error`                   | `failed`  | Unexpected error from the OpenNest core.                                                                                                                                                 |

Malformed tool input (schema violations, e.g. `respond` without `deviceId`) is rejected by the MCP layer as an `isError` transport error with plain text; it is not a `ToolResult` and does not consume the retry budget.

Retryable state errors can be repeated up to `OPENNEST_MAX_FAILED_RESUMES` times; beyond that the server cancels the interaction and returns `interaction_aborted`. `answer_suggestion` keeps a separate counter per suggestion that only `invalid_response` increments (a wrong answer `type` neither counts nor resets it); beyond the limit only that suggestion is dismissed (`suggestion_aborted`).

## Interaction protocol

1. Call `run_dsl` with a HomeDSL program.
2. If the result is `completed`, you are done. If it is `failed`, fix the program using `error.message` and call `run_dsl` again.
3. If the result is `waiting_for_user` (for example an ambiguous device, a confirmation or a missing parameter), **relay `interaction.prompt` to the user** and wait for their answer. Do not guess it.
4. Call `respond` with the answer whose `type` matches `interaction.type` (e.g. `{ "response": { "type": "device_selection", "deviceId": "light_living_room_2" } }`).
5. The result of `respond` may be `completed`, `failed`, or another `waiting_for_user` — repeat from step 3.
6. If the result is `waiting_for_approval`, tell the user where to approve, then call `respond` with `{ "type": "approval" }` (adding the `code` they read to you in code mode). See [Approval](#approval).
7. While an interaction or an approval is pending, `run_dsl` and `answer_suggestion` return `blocked` / `interaction_pending`. Answer with `respond`, or call `cancel` to abandon the program.
8. `get_session` shows the current state at any time without side effects.

## Sessions are ephemeral

The session (variables, `$it`, history, pending interaction) lives in memory in the server process. It is not persisted: restarting the server, or your client restarting it, starts a fresh session. A single session is shared by all calls on the connection, and calls are executed one at a time.

## Development

From the monorepo root:

```bash
pnpm install
pnpm --filter "@opennest/mcp..." run build   # compile the server and its dependencies
pnpm --filter @opennest/mcp run test         # vitest

OPENNEST_YAML=packages/vm/__fixtures__/inventory.yaml node packages/mcp/dist/cli.js
```
