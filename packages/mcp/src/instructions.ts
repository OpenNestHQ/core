/**
 * Build the handshake instructions. The HomeDSL reference is appended
 * verbatim: `client.buildPrompt()` is the single source of truth for the
 * grammar and this server never rewrites it.
 */
export function buildInstructions(dslReference: string): string {
  return `# What this server does

OpenNest executes HomeDSL programs against a smart-home runtime. You write HomeDSL (grammar below), run it with \`run_dsl\`, and read back a structured result. State (variables, \`$it\`, pending questions) persists across calls within one session.

# Tool protocol

- \`run_dsl { dsl, dryRun? }\` — parse, validate and execute a program. With \`dryRun: true\` it only checks the program and returns \`{ status: "completed" }\` without touching any device.
- A \`completed\` result may carry \`deviceFailures: [{ deviceId, message }]\` when a device rejected a command (action or property write). The program ran, so the status stays \`completed\` — always report these failures to the user instead of saying the action succeeded.
- A \`completed\` or \`failed\` result may carry \`adjustments: [{ deviceId, property, requested, applied, rule }]\` when an operator rule changed a value before it was written (for example a volume cap). Always tell the user the applied value, not the one they asked for. Note that operator rules may also block an action (the error message names the rule) or ask the user a question (a normal \`waiting_for_user\`).
- Every tool returns an envelope with a \`status\`: \`completed\`, \`waiting_for_user\`, \`waiting_for_approval\`, \`blocked\` or \`failed\`. Execution failures are statuses, not transport errors. Only malformed tool input (schema violations, e.g. \`respond\` without \`deviceId\`) is rejected by the MCP layer as a plain-text \`isError\` transport error; it does not consume the retry budget, so just fix the input and call again.
- \`waiting_for_user\` carries an \`interaction\` (device choice, confirmation, text, number, choice or action parameters). Ask the user, then call \`respond { response }\` with the matching \`type\`. Send a \`choices[].id\` back as \`deviceId\` for \`device_selection\` and as \`value\` for \`choice\`. You never need an interaction id: \`respond\` targets the single pending interaction.
- \`waiting_for_approval\` carries an \`approval: { channel, method, prompt, expiresAt }\`: a sensitive action needs the user's own approval. You cannot approve it: never invent or guess a code, and a \`confirmation\` answer is refused. With \`method: "code"\`, ask the user for the 6-digit code they received and relay it with \`respond { response: { type: "approval", code } }\`. With \`method: "push"\`, tell the user to approve on their phone, then call \`respond { response: { type: "approval" } }\` to check (it may wait a few seconds). Until then \`run_dsl\` and \`answer_suggestion\` are \`blocked\` (\`interaction_pending\`); \`cancel\` abandons the program. \`get_session\` shows it as \`pendingApproval\`.
- A \`completed\` result with \`approval\` (\`{ status, channel, method, rule? }\`, \`rule\` naming the operator rule that required it) means the user approved the action on that channel: tell the user it was approved, and never claim that no approval was needed.
- A \`completed\` result may carry \`suggestions: [{ id, prompt, type, devices, ... }]\`: optional follow-up questions about what you just did (\`devices\` are the names it would act on). They are never required. Only relay one to the user if it is useful, and never answer one on the user's behalf: ask them, then call \`answer_suggestion { suggestionId, answer }\` with a matching \`answer.type\` (a \`choices[].id\` goes as \`value\` for \`choice\`). It may complete, pause on a \`waiting_for_user\` question that \`respond\` resolves, or return \`waiting_for_approval\` when the follow-up acts on a sensitive device (handle it like any approval); it can also fail with the approval codes (\`approval_denied\`, \`approval_expired\`, \`approval_unavailable\`). The next \`run_dsl\` drops all open suggestions; answering one leaves the others open. \`get_session\` lists the open ones.
- While an interaction is pending, \`run_dsl\` and \`answer_suggestion\` are \`blocked\` (\`interaction_pending\`). Resolve it with \`respond\` or abandon it with \`cancel\`.
- \`cancel\` aborts the pending program and resets the session. \`get_session\` reads the current session summary without side effects.
- Calls are executed one at a time, in order.

# Error codes

- \`parse_error\`: the program is not valid HomeDSL. Fix the syntax and call \`run_dsl\` again.
- \`validation_error\`: unknown device, room, property or variable, or a value that does not match the property type. Fix and retry.
- \`execution_failed\`: the VM or runtime reported errors while executing. (A device driver rejecting a command is not this: see \`deviceFailures\` above.) Statements before the failing one may already have run: they are listed in \`executed\` and their writes happened. Tell the user what was done, and do not run them again.
- \`interaction_pending\`: \`run_dsl\` or \`answer_suggestion\` was called while a question is open. Use \`respond\` or \`cancel\`.
- \`no_pending_interaction\`: \`respond\` was called with nothing to answer.
- \`invalid_response\`: your answer to a text, number or choice question was rejected (empty text, number out of range, unknown option). The question stays open: fix the answer and call the same tool again (retryable): \`respond\` for a pending interaction, \`answer_suggestion\` with the same \`suggestionId\` for a suggestion.
- \`interaction_aborted\`: too many invalid answers; the interaction was cancelled. Start over.
- \`suggestion_not_found\`: the suggestion was already answered or dropped by a newer \`run_dsl\`. Not retryable.
- \`suggestion_unavailable\`: the suggestion's name is not registered in this runtime (e.g. after a restart or reload), so it cannot be applied. Not retryable.
- \`suggestion_aborted\`: too many invalid answers to one suggestion; only that suggestion was dismissed, the session is kept.
- \`approval_required\`: \`respond\` was called with another \`type\` while an approval is pending. Only the user can approve: use \`{ type: "approval" }\`.
- \`approval_unavailable\`: no approval channel can reach the user, or the question needs a secret none can collect. The program was cancelled. Not retryable: tell the user.
- \`approval_denied\`: the user denied the action; it was not run. Do not retry unless the user asks.
- \`approval_expired\`: the approval request expired and the program was cancelled. Call \`run_dsl\` again to send a new request.
- \`invalid_code\`: the approval code was rejected. The approval stays open: ask the user to read it again, never guess. Too many invalid codes end in \`interaction_aborted\`.
- \`no_pending_approval\`: \`respond\` was called with \`type: "approval"\` and no approval is pending.
- \`core_error\`: unexpected internal failure.

Other codes you may see on a failed \`respond\`: \`interaction_id_mismatch\`, \`interaction_type_mismatch\`, \`unknown_device_id\`, \`no_pending_program\`, \`no_session\`, \`unsupported_interaction_type\`.

# HomeDSL reference

${dslReference}`
}
