export { OpenNestClient } from './client.js'
export type {
  OpenNestClientOptions,
  OpenNestClientFromYamlOptions,
  DSLFeedback,
  ResumeAnswer,
} from './client.js'

export { toRunResult } from './result.js'
export type {
  DeviceSummary,
  ExecutedStatementSummary,
  RunResult,
  SuggestionSummary,
} from './result.js'

export { ParseError } from '@opennest/lang-core'
export type {
  Program,
  ParseErrorInfo,
  PromptOptions,
} from '@opennest/lang-core'

export {
  createApprovalMiddleware,
  createAsk,
  createConfirmationMiddleware,
  defineSuggestion,
  DefaultVMEventBus,
} from '@opennest/vm'
export type {
  Device,
  Session,
  VMResult,
  VMError,
  VMStatus,
  UserInteraction,
  UserResponse,
  DeviceSelectionInteraction,
  Middleware,
  VMEventBus,
  VMEvent,
  ExecutedStatement,
  StateChange,
  PlannedAction,
  AskQuestion,
  AskScope,
  AskAnswer,
  AskFn,
  SuggestionQuestion,
  SuggestionAnswer,
  SuggestionApply,
  SuggestionDefinition,
  SuggestionResponse,
  JsonValue,
} from '@opennest/vm'

export type {
  DeviceRegistry,
  OpenNestPlugin,
  PromptDefinitions,
} from '@opennest/devices'
