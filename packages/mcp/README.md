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

At startup the server also prints on stderr (and still starts) one line per approval channel (`OpenNest approval channel <name> (<level>, <answerPath>) from <plugin>`) and these warnings: once per owner of a device some `approve` rule covers who has no entry in the `approvers` of the channels able to carry it (`approval.channels.<name>.approvers`), once for covered devices without owners when `approval.defaultApprovers` is not set, once per name in `defaultApprovers` that no channel reaches, once when covered devices need more than `client_elicitation` but no approval channel is configured (`N sensitive devices, no approval channel: their writes will be refused`), and once when channels are configured but none can carry the level (or `via`) of some covered devices (`N sensitive devices need an approval level no configured channel can carry: their writes will be refused`). It also prints a notice for each device of type `lock`, `door`, `garage_door`, `alarm` or `alarm_panel` that no `approve` rule covers (`OpenNest notice: <id> (<type>) has no approve rule: the agent can operate it with its own confirmation.`). Warnings and notices name approvers, owners and device ids, never a token or a notify service.

Once the devices are ready, each approval channel may check its config against the outside world (the Home Assistant channel checks that the approvers' notify services exist). An error stops the startup like an invalid `approval` section (`Invalid approval section in <yaml>: <errors joined by "; ">`); a check that cannot run only prints `Approval warning: <message>`. While serving, a send that fails (before the next channel is tried) prints `OpenNest approval channel <name>: send failed: <message>`; tool results do not change.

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

At startup the server waits for Home Assistant to accept the token before serving. If Home Assistant cannot be reached within 15 s (wrong `url`, Home Assistant down) or refuses the token, it prints `Failed to initialize devices from <inventory>: <reason>` on stderr and exits with code 1.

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

**No approval is required by default.** Only `use: approve` entries of the inventory's `middlewares:` section (and `ask` entries carrying `approval`) require one; see the [`@opennest/rules` README](../rules/README.md#human-approval). They run after the other rules, in one `rule:approval` step, so the user approves the values that will actually be written. Reads never need approval. Devices of commonly sensitive types that no rule covers are reported at startup (see above).

A starter set, to adapt to your inventory:

```yaml
middlewares:
  - id: locks
    use: approve
    when: device.type == lock and method in [unlock, open]
    level: out_of_band_code
  - id: garage
    use: approve
    when: device.type == garage_door and method == open
    level: out_of_band_code
  - id: alarm
    use: approve
    when: device.type == alarm_panel and method == disarm
    level: out_of_band_code
```

### The `approval` section

A top-level section of the inventory, next to `drivers` and `devices`, parsed by `@opennest/rules`. It holds switches and channel settings, no policy. Its former `defaults`, `rules` and `homeassistant` keys are removed: a YAML still using them fails at startup.

```yaml
plugins:
  - '@opennest/plugin-homeassistant'

drivers:
  homeassistant:
    url: http://homeassistant.local:8123
    token: <long-lived-access-token>

approval:
  inlineWaitSeconds: 20 # push approvals only, capped at 60
  defaultApprovers: [alice] # for devices without owners
  channels:
    homeassistant: # provided by the plugin that declares it
      mode: code # or actionable
      codeTtlSeconds: 300 # capped at 3600
      approvers:
        alice: notify.mobile_app_alice
```

Each key under `approval.channels` must be provided by a loaded plugin (otherwise startup fails and names the loaded plugins); the plugin checks its own settings. `elicitation` is reserved for the MCP client's own dialog and takes no settings. Rules choose a channel with `via` and the people with `to`; startup fails, naming the path, when `via` names an unconfigured or too weak channel, or when a `to` name has no channel able to reach it.

### Channels

**Who approves**: the `to` of the rule when it sets one; otherwise, per action, the device `owners`, or `defaultApprovers` for a device without owners (an owned device never falls back to them). For a batch, only the approvers common to every action.

**Which channel**: those at or above the required level (and named by the rule's `via`, when set) that can reach one of the approvers, from the strongest down; equal levels keep their order in `approval.channels`, so that order matters. **One channel per request**: if a request cannot be sent, the next one is tried, but once sent it is never repeated on another channel (no fan-out); an unanswered one expires. When `to` lists several approvers, the request goes to all of them and the first answer decides. MCP elicitation comes last, if the level is `client_elicitation`, the rule's `via` allows `elicitation` and the client supports it. If none is left, the program is cancelled (`approval_unavailable`).

Questions that require approval (`ask` with `approval`) are never sent to a configured channel: a channel can only approve or deny an action, while a question needs a value, which only elicitation carries. They are asked through elicitation when the client supports it, and otherwise refused (`approval_unavailable`). Startup refuses, with the rule's path, `to` or a `via` other than `elicitation` on such a question, and a level above `client_elicitation` (except for secret questions). **Secret questions are always refused** in this proof of concept.

**Answer path.** Each configured channel declares who sees the answer: `direct` (the answer reaches the server without passing through the agent or the MCP client, e.g. Home Assistant `mode: actionable` buttons) or `relayed` (the answer is typed to the agent, which forwards it: Home Assistant `mode: code`, and MCP elicitation, which goes through the client). Plain approvals accept both: a code is bound to the request, single use and short-lived, so seeing it only lets the agent approve what the user was just shown. Only secrets (`ask` with `approval: { secret: true }`) need a `direct` channel; without one, startup fails with the rule's path. At run time secret questions are still refused (`approval_unavailable`), as nothing yet keeps a secret away from the session and results.

### Home Assistant channel

Provided by `@opennest/plugin-homeassistant` under `approval.channels.homeassistant`. It uses the `url` and `token` of `drivers.homeassistant`, which must be set. The notification describes the actions, rendered by the server from the planned actions, never from text written by the agent. Each action is one line that starts with the device from the inventory, for example `Front door (lock in entrance): run unlock(code="<pin>")` or `Garage (door in entrance): set position to "100"`. Values chosen by the agent are quoted, capped at 40 characters (then `…`), and control, format and bidirectional characters are removed from every field. Elicitation dialogs use the same text.

- **`mode: code`** (default; any `notify` service): the notification carries a 6-digit one-time code, valid for `codeTtlSeconds` (default 300, at most 3600). The user gives it to the agent, which calls `respond` with `{ "type": "approval", "code": "<6-digit code>" }`. A wrong or missing code returns `invalid_code`; the third wrong code for a request cancels the program (`interaction_aborted`), whatever `OPENNEST_MAX_FAILED_RESUMES` says. When three approval requests end this way or expire within 10 minutes (a request cancelled after a wrong code or past its expiry counts too), new approval requests are refused for 10 minutes (`approval_unavailable`). A code cannot deny: use `cancel`.
- **`mode: actionable`** (Home Assistant companion app): the notification carries **Approve** and **Deny** buttons, and no code. The request also lasts `codeTtlSeconds`. The server listens for `mobile_app_notification_action` events over a websocket (Home Assistant may require an administrator token for that subscription). Limits:
  - a tap made while the websocket is down is lost, and the request expires;
  - if the subscription is refused, it is only retried on the next reconnection;
  - a `notify` target that is not a companion app shows no buttons, so its requests can only expire.

The notification is dismissed on the companion app (`notify.mobile_app_*` targets only) once the request is approved, denied, expired or cancelled. A notification still open when the server shuts down stays on the phone.

**Who is notified**: the services of the request's approvers (see [Channels](#channels)) in `approvers`; if none of them has one, the channel cannot be used. When there are several targets, the request succeeds if at least one accepts the notification (failures of the others are not reported), and any one recipient can approve.

### What the agent sees

The result is `waiting_for_approval`:

```ts
{
  status: 'waiting_for_approval'
  approval: {
    channel: string // e.g. 'homeassistant'
    method: 'code' | 'push'
    prompt: string // what to tell the user, and how to call `respond`
    expiresAt: string // ISO 8601
  }
}
```

- `method: 'code'`: ask the user for the code and relay it. Never guess it.
- `method: 'push'`: the tool call first waits up to `inlineWaitSeconds` (default 20 s, at most 60 s) for the tap; the single tool queue is held, so other tools wait meanwhile. If it returns `waiting_for_approval`, ask the user to approve on their phone, then call `respond` with `{ "type": "approval" }` to check (same wait).

While an approval is pending, `run_dsl` and `answer_suggestion` are `blocked` (`interaction_pending`), any other `respond` type gets `approval_required` (without spending the budget), `get_session` shows `pendingApproval` instead of `pendingInteraction`, and `cancel` abandons the program. Codes never appear in results or in `get_session`. After `expiresAt`, `get_session` no longer shows the approval but the program is still pending: `respond` with `{ "type": "approval" }` returns `approval_expired` and cancels it.

When the user approves during a tool call (a push tap within the inline wait, a code or push approval confirmed with `respond`, or an accepted elicitation) and the program then completes, the `completed` result says so:

```ts
{
  status: 'completed'
  // ...result, deviceFailures, suggestions
  approval?: {
    status: 'approved'
    channel: string // e.g. 'homeassistant', or 'MCP client'
    method: 'code' | 'push' | 'elicitation'
    rule?: string // the rule that required the approval, e.g. 'rule:locks'
  }
}
```

It never carries a code or any other request data. The agent should tell the user the action was approved. It is absent when no approval was resolved during that call, including when the program paused on a question after the approval and completed in a later call. If one call resolves several approvals, the last one is reported.

### Elicitation

Elicitation is the last resort. Channels at or above the required level are tried first, so a configured Home Assistant channel takes a `client_elicitation` action approval whenever it has a target for it. The client's own dialog is used only when no channel supports the request or every send fails, the level is `client_elicitation`, and the client declares form-mode elicitation; the agent then does not receive `waiting_for_approval`. For an action, accepting with `approve: true` runs it; anything else is a denial.

**Elicitation trusts the MCP client.** A client hook or a full-access mode can accept it with no human involved. That is why it is used only for `client_elicitation`.

The `opennest-mcp` command serves the 2025-era protocol (`elicitation/create`): the tool queue is held while the user answers, for at most 300 s, after which it counts as a denial. The 2026-07-28 multi round-trip elicitation is available to embedders of `createOpenNestServer`, provided the same server instance receives the call and its retry (for example `serveStdio` with a factory, over one connection).

### Embedding

`createOpenNestServer` does **not** install the guard: the CLI does, from the rules. An embedder must add `createApprovalMiddleware` (re-exported by `@opennest/sdk`) to its client, with its own policy, or use `parseRules` from `@opennest/rules` with its `approval` option, or there is no policy-based action approval (`ask()` questions with `approval` still require it). Channels are passed as `approval: { channels, inlineWaitMs, defaultApprovers, onChannelError? }`, where each channel implements `HumanApprovalChannel`; equal levels keep the order of `channels`. `onChannelError(channel, error)` is called for each failed send (diagnostics only; an error it throws is ignored). With no channel, elicitation is the only way to approve.

### Known limitations

- When an earlier rule (`clamp`, `set`, `ask`) rewrites a sensitive action of a multi-action batch (an `@all` target list), the user approves the rewritten action, but the other actions keep their planned values in the prompt: once they are rewritten in turn, a second approval is asked for them. Approved values are never replaced by others.
- Secret questions are refused at run time, even with a `direct` channel configured.
- Elicitation is `relayed` and trusts the MCP client: it is only used for `client_elicitation`.
- **Rate limit.** At most 6 approval requests reach a human in any 10 minutes (each request a channel sent, and each elicitation dialog offered, counted per server process). Beyond that the program is cancelled with `approval_unavailable` (`Too many approval requests: approvals are paused for a few minutes.`) and no notification is sent, until the oldest request leaves the 10-minute window. This limits push fatigue: a stream of requests the user ends up accepting without reading.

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
      executed?: RunResultSummary['executed'] // execution_failed only
    }
```

- `completed` — the program ran (or `dryRun` checked it). After a run, `result` holds `{ status, executed, errors }`, where `executed` lists only the statements of this program. A successful `dryRun` returns a bare `{ status: 'completed' }` with no `result`. `get_session` returns `session` instead.
- `deviceFailures` — present on `completed` only when a device driver rejected a command (action or property write). The program itself ran, so the status stays `completed`: **report `deviceFailures` to the user**. `execution_failed` covers VM/runtime errors.
- `waiting_for_user` — execution is suspended until the user answers `interaction`.
- `waiting_for_approval` — execution is suspended until the user approves through their own channel (see [Approval](#approval)).
- `blocked` — the call is not allowed in the current state (see error codes).
- `failed` — the call failed; `error.code` is one of the codes below. On `execution_failed`, `executed` lists the statements of this program that ran before the failure (present only when there are some): their writes happened, so they must not be run again.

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
| `approval_unavailable`         | `failed`  | No channel can reach the user, the question needs a secret, approvals are paused after repeated failures (10 minutes), or too many approval requests were sent (6 per 10 minutes); the program was cancelled. Not retryable. |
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
2. If the result is `completed`, you are done. If it is `failed`, fix the program using `error.message` and call `run_dsl` again, leaving out the statements listed in `executed` (they already ran).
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
