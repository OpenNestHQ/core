import type { ApprovalRequirement } from '@opennest/vm'

/**
 * The people who may approve `requirement`: the approvers of its route when
 * the rule names them; otherwise, per action, the device owners, or
 * `defaultApprovers` for a device nobody owns (an owned device never falls
 * back to them), keeping only those common to every action of a batch. Only
 * action approvals go to channels; a question is answered through elicitation
 * only, and the function merely stays total for it (the route's approvers,
 * else `defaultApprovers`).
 */
export function resolveApprovers(
  requirement: ApprovalRequirement,
  defaultApprovers: readonly string[],
): string[] {
  const { route, subject } = requirement
  if (route?.approvers !== undefined) return [...new Set(route.approvers)]
  if (subject.kind === 'question') return [...new Set(defaultApprovers)]
  const [first = [], ...rest] = subject.actions.map(({ owners }) =>
    owners.length === 0 ? defaultApprovers : owners,
  )
  return [...new Set(first)].filter(name =>
    rest.every(approvers => approvers.includes(name)),
  )
}
