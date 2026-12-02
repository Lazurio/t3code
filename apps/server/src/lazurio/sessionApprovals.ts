/**
 * Lazurio overlay (row 41): `limits.sessionApprovals: false` in the managed policy: no approval may be
 * allowed for the rest of a session or for good, so every action waits for its own decision.
 *
 * @module sessionApprovals
 */
import type {
  ManagedPolicySummary,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts";

// The clients' fallback when a request names no options, less the two this limit removes.
const SINGLE_DECISION_OPTIONS = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
] satisfies ReadonlyArray<ProviderApprovalOption>;

export const sessionApprovalsAllowed = (policy: ManagedPolicySummary | undefined): boolean =>
  policy?.limits?.sessionApprovals !== false;

export const isSessionDecision = (decision: ProviderApprovalDecision | undefined): boolean =>
  decision === "acceptForSession" || decision === "acceptAlways";

/**
 * An approval request as clients may see it under the limit: its own options without the session
 * ones, or an explicit single-decision list, since a client without options falls back to a list
 * that offers "allow for this session".
 */
export function withoutSessionApprovals(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "approval_request") return item;
  const options = (item.options ?? SINGLE_DECISION_OPTIONS).filter(
    (option) => !isSessionDecision(option.decision),
  );
  return { ...item, options };
}

export const sessionDecisionRefusal = (policy: ManagedPolicySummary | undefined): string =>
  `${policy?.organization ?? "Your organization"}'s policy does not allow approving for the rest of the session; approve this action once.`;
