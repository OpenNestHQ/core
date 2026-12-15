// ──── Assurance levels ────

/** How strongly an approval proves that a human gave it, weakest to strongest. */
export const ASSURANCE_LEVELS = [
  'client_elicitation',
  'out_of_band_code',
  'device_signature',
] as const

export type AssuranceLevel = (typeof ASSURANCE_LEVELS)[number]

/** Whether the human answers the channel itself, or through the caller. */
export type AnswerPath = 'direct' | 'relayed'

// ──── Approval requirement ────

/** Where an approval may be asked, and of whom. */
export interface ApprovalRoute {
  channels?: string[]
  approvers?: string[]
}

/** One planned action, in the plain form shown to the person who approves. */
export interface ApprovalSubjectAction {
  deviceId: string
  deviceName: string
  deviceType: string
  room: string
  owners: string[]
  operation:
    'set_property' | 'increment_property' | 'read_property' | 'invoke_action'
  /** The property or the method. */
  name: string
  value?: string
  args?: Record<string, string>
}

/** What is being approved: a batch of actions, or the answer to a question. */
export type ApprovalSubject =
  | { kind: 'actions'; actions: ApprovalSubjectAction[] }
  | {
      kind: 'question'
      key: string
      type: 'text_input' | 'number_input' | 'choice'
      message: string
      min?: number
      max?: number
      options?: { value: string; label: string }[]
    }

/** Attached to an interaction that only a human may answer. */
export interface ApprovalRequirement {
  level: AssuranceLevel
  secret?: boolean
  subject: ApprovalSubject
  route?: ApprovalRoute
  /** Name of the rule that decided the level (`rule:<id>`); absent when the middleware is used without rules. */
  rule?: string
}

// ──── Channels ────

/** An approval the runtime needs from a human, for one paused interaction. */
export interface ApprovalRequest {
  requestId: string
  interactionId: string
  requirement: ApprovalRequirement
  /** Subject rendered by the runtime; the only text a channel may show. */
  text: string
  /** People who may approve, resolved by the runtime (`to`, else owners, else defaultApprovers). Set by the runtime from Task 7 on. */
  approvers?: string[]
}

/** How the answer comes back: a code relayed by the caller, or a push reply. */
export type ApprovalMethod = 'code' | 'push'

/** A request a channel has sent. Times are milliseconds since the epoch. */
export interface ApprovalTicket {
  requestId: string
  channel: string
  method: ApprovalMethod
  expiresAt: number
}

export type ApprovalCheck =
  | { status: 'approved' }
  | { status: 'denied' }
  | { status: 'invalid' }
  | { status: 'expired' }
  | { status: 'pending' }

/** A way to reach a human that the agent cannot answer for them. */
export interface HumanApprovalChannel {
  readonly name: string
  /** The assurance an approval through this channel gives. */
  readonly level: AssuranceLevel
  /** Whether the human answers the channel directly or through the caller. */
  readonly answerPath: AnswerPath
  supports(request: ApprovalRequest): boolean
  /** Sends the request to the human. */
  request(request: ApprovalRequest): Promise<ApprovalTicket>
  /** Reads the answer; `waitMs` is how long a push channel may wait for it. */
  check(
    ticket: ApprovalTicket,
    input: { code?: string; waitMs?: number },
  ): Promise<ApprovalCheck>
  /** Forgets the ticket and whatever the channel holds for it. */
  release(ticket: ApprovalTicket): void
}
