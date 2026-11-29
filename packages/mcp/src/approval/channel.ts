import type { ApprovalRequirement, AssuranceLevel } from '@opennest/vm'

/** An approval the runtime needs from a human, for one paused interaction. */
export interface ApprovalRequest {
  requestId: string
  interactionId: string
  requirement: ApprovalRequirement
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
