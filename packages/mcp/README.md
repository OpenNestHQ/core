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

| Variable                      | Default         | Description                                                                                                                                                                                           |
| ----------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENNEST_YAML`               | `opennest.yaml` | Path to the device inventory (relative to the working directory).                                                                                                                                     |
| `OPENNEST_MAX_FAILED_RESUMES` | `2`             | Invalid answers tolerated before giving up: per pending interaction (`respond`, then it is cancelled) and per suggestion (`answer_suggestion`, then only that suggestion is dismissed). Integer >= 1. |

The inventory is loaded once at startup. If it is missing, unreadable or invalid, or if one of its plugins cannot be loaded, the server prints a message to stderr and exits with code 1 without serving. stdout is reserved for the MCP protocol; all diagnostics go to stderr.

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
```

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
    }
  | { status: 'waiting_for_user'; interaction: InteractionPrompt }
  | {
      status: 'blocked'
      error: {
        code: 'interaction_pending' | 'no_pending_interaction'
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

| Code                           | Status    | Meaning                                                                                                                  |
| ------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------ |
| `parse_error`                  | `failed`  | The HomeDSL program has a syntax error.                                                                                  |
| `validation_error`             | `failed`  | The program parsed but failed static validation (unknown device, unsupported property, ...).                             |
| `execution_failed`             | `failed`  | The program was valid but the VM/runtime reported errors (device driver failures are `deviceFailures`).                  |
| `interaction_pending`          | `blocked` | `run_dsl` or `answer_suggestion` was called while an interaction is pending. `respond` or `cancel` first.                |
| `no_pending_interaction`       | `blocked` | `respond` was called with nothing pending. (Also a retryable `failed` code, see below.)                                  |
| `interaction_id_mismatch`      | `failed`  | The answer targeted a stale interaction. Retryable.                                                                      |
| `interaction_type_mismatch`    | `failed`  | The answer `type` does not match the pending interaction or suggestion. Retryable; for a suggestion it spends no budget. |
| `unknown_device_id`            | `failed`  | A `device_selection` answer named a device that is not among the choices. Retryable.                                     |
| `no_pending_program`           | `failed`  | The session lost its suspended program. Retryable.                                                                       |
| `no_session`                   | `failed`  | The core could not resume because there is no active session.                                                            |
| `invalid_response`             | `failed`  | An answer to a text/number/choice question was rejected (empty, out of range, unknown option). Retryable.                |
| `suggestion_not_found`         | `failed`  | `answer_suggestion` named a suggestion that was answered or dropped by a newer command. Not retryable.                   |
| `suggestion_unavailable`       | `failed`  | The suggestion's name is not registered in this runtime (e.g. after a restart). Not retryable.                           |
| `suggestion_aborted`           | `failed`  | Too many invalid answers to one suggestion; only it was dismissed (session and siblings kept).                           |
| `interaction_aborted`          | `failed`  | Too many invalid answers (`OPENNEST_MAX_FAILED_RESUMES`); the interaction was cancelled. Start over.                     |
| `unsupported_interaction_type` | `failed`  | The runtime suspended on an interaction type this server cannot present.                                                 |
| `core_error`                   | `failed`  | Unexpected error from the OpenNest core.                                                                                 |

Malformed tool input (schema violations, e.g. `respond` without `deviceId`) is rejected by the MCP layer as an `isError` transport error with plain text; it is not a `ToolResult` and does not consume the retry budget.

Retryable state errors can be repeated up to `OPENNEST_MAX_FAILED_RESUMES` times; beyond that the server cancels the interaction and returns `interaction_aborted`. `answer_suggestion` keeps a separate counter per suggestion that only `invalid_response` increments (a wrong answer `type` neither counts nor resets it); beyond the limit only that suggestion is dismissed (`suggestion_aborted`).

## Interaction protocol

1. Call `run_dsl` with a HomeDSL program.
2. If the result is `completed`, you are done. If it is `failed`, fix the program using `error.message` and call `run_dsl` again.
3. If the result is `waiting_for_user` (for example an ambiguous device, a confirmation or a missing parameter), **relay `interaction.prompt` to the user** and wait for their answer. Do not guess it.
4. Call `respond` with the answer whose `type` matches `interaction.type` (e.g. `{ "response": { "type": "device_selection", "deviceId": "light_living_room_2" } }`).
5. The result of `respond` may be `completed`, `failed`, or another `waiting_for_user` — repeat from step 3.
6. While an interaction is pending, `run_dsl` and `answer_suggestion` return `blocked` / `interaction_pending`. Answer with `respond`, or call `cancel` to abandon the program.
7. `get_session` shows the current state at any time without side effects.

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
