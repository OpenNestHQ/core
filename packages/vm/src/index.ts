import './interactions/register-defaults.js'

export { executeCommand } from './commands/dispatch.js'
export type {
  VMCommand,
  RunProgramCommand,
  ExecuteActionCommand,
  ExecuteStatementCommand,
  ResumeInteractionCommand,
  CancelExecutionCommand,
  AnswerSuggestionCommand,
} from './commands/types.js'

export { validateProgram } from './validate.js'
export { createSession } from './state.js'

export type {
  Device,
  StateChange,
  ExecutedStatement,
  Session,
  VMError,
  VMStatus,
  VMResult,
  VMContext,
  ResolutionIntent,
  ResolutionFilter,
  ExcludedDevice,
  ResolutionResult,
} from './types.js'

export type {
  ExecutionStatus,
  ActionExecution,
  VerificationStatus,
  Verification,
  ActionOutcome,
  VerificationStrategy,
  PollVerificationStrategy,
  EventVerificationStrategy,
} from '@opennest/lang-core'
export {
  DEFAULT_POLL_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
} from './execution.js'

export type {
  UserInteraction,
  UserResponse,
  DeviceSelectionInteraction,
  DeviceSelectionDevice,
  ConfirmationInteraction,
  TextInputInteraction,
  NumberInputInteraction,
  ChoiceInteraction,
  ActionParameterInteraction,
  MissingParameter,
  DeviceSelectionResponse,
  ConfirmationResponse,
  TextInputResponse,
  NumberInputResponse,
  ChoiceResponse,
  ActionParameterResponse,
} from './interactions/types.js'

export { ASSURANCE_LEVELS } from '@opennest/lang-core'
export {
  isAssuranceLevel,
  compareAssurance,
  strongestLevel,
  toSubjectAction,
} from './interactions/approval.js'
export type {
  AssuranceLevel,
  AnswerPath,
  ApprovalRoute,
  ApprovalSubjectAction,
  ApprovalSubject,
  ApprovalRequirement,
  ApprovalRequest,
  ApprovalMethod,
  ApprovalTicket,
  ApprovalCheck,
  HumanApprovalChannel,
} from '@opennest/lang-core'

export { InteractionError } from './interactions/errors.js'
export { createAsk, isAskContext } from './interactions/ask.js'
export type {
  AskQuestion,
  AskScope,
  AskAnswer,
  AskFn,
  AskContext,
  AskStore,
} from './interactions/ask.js'
export { defineSuggestion } from './suggestions/define.js'
export type {
  SuggestionQuestion,
  SuggestionAnswer,
  SuggestionApply,
  SuggestionDefinition,
  SuggestionCandidate,
  OpenSuggestion,
  JsonValue,
  SuggestionResponse,
  SuggestionErrorCode,
  FollowUpStep,
  PendingFollowUp,
} from './suggestions/types.js'
export { checkInputAnswer } from './interactions/input-answer.js'
export type { InteractionErrorCode } from './interactions/errors.js'

export { noopMiddleware } from './middleware/noop.js'
export { block, skip, pause } from './middleware/outcomes.js'
export { createConfirmationMiddleware } from './middleware/confirmation.js'
export type { ConfirmationMiddlewareConfig } from './middleware/confirmation.js'
export { createApprovalMiddleware } from './middleware/approval.js'
export type {
  ApprovalMiddlewareConfig,
  ApprovalNeed,
} from './middleware/approval.js'
export {
  BlockSignal,
  SkipSignal,
  PauseSignal,
  ExpandSignal,
} from './middleware/types.js'
export type {
  Middleware,
  MiddlewareContext,
  PlannedAction,
  SetPropertyAction,
  IncrementPropertyAction,
  ReadPropertyAction,
  InvokeActionAction,
  PipelineOutcome,
  ExecuteOutcome,
  BlockedOutcome,
  SkippedOutcome,
  PausedOutcome,
} from './middleware/types.js'

export { NodeStatus, NodeKind } from './trace/index.js'
export { DefaultExecutionTracer } from './trace/index.js'
export { DefaultVMEventBus } from './trace/index.js'
export type {
  ExecutionNode,
  ExecutionTrace,
  ExecutionTracer,
  VMEvent,
  ProgramBeginEvent,
  ProgramEndEvent,
  StatementBeginEvent,
  StatementEndEvent,
  MiddlewareBeginEvent,
  MiddlewareEndEvent,
  VMEventBus,
} from './trace/index.js'
