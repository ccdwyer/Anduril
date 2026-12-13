import * as Schema from "effect/Schema";

export const FactoryProjectRole = Schema.Literals([
  "pm",
  "developer",
  "operator",
  "owner",
  "workflow_admin",
  "gate_approver",
]);
export type FactoryProjectRole = typeof FactoryProjectRole.Type;

// S3-10: Strict total ordering: owner > gate_approver > operator > workflow_admin > developer > pm
// workflow_admin MUST be strictly weaker than gate_approver (preventing self-approval downgrade).
export const STRICT_ROLE_STRENGTH: Readonly<Record<FactoryProjectRole, number>> = {
  pm: 1,
  developer: 2,
  workflow_admin: 3,
  operator: 4,
  gate_approver: 5,
  owner: 6,
};

export const meetsGateRole = (roles: readonly FactoryProjectRole[], required: FactoryProjectRole) =>
  roles.some((role) => STRICT_ROLE_STRENGTH[role] >= STRICT_ROLE_STRENGTH[required]);

/** The role a decision card needs: its required role, or the role in a `role:<role>` owner. */
export const decisionGateRole = (card: {
  readonly requiredRole?: FactoryProjectRole | undefined;
  readonly owner: string;
}): string | undefined =>
  card.requiredRole ?? (card.owner.startsWith("role:") ? card.owner.slice(5) : undefined);

// Whether a PM's gate may ever release a build is an open product call; change it only here.
export const RELEASE_GATE_MIN_ROLE: FactoryProjectRole = "gate_approver";

const isFactoryProjectRole = Schema.is(FactoryProjectRole);

/** Whether approving a gate that needs this role releases a build (opens or merges its PR). */
export const isReleaseGateRole = (role: string | undefined): boolean =>
  isFactoryProjectRole(role) &&
  STRICT_ROLE_STRENGTH[role] >= STRICT_ROLE_STRENGTH[RELEASE_GATE_MIN_ROLE];

// A PM chat's build merges only through this gate; delivery and workflow selection share it.
export const CHAT_RELEASE_NODE_ID = "review";
export const CHAT_RELEASE_GATE_ID = "release";
export const CHAT_RELEASE_STEP_ID = `step:${CHAT_RELEASE_NODE_ID}`;
export const CHAT_RELEASE_DECISION_SUFFIX = `:${CHAT_RELEASE_NODE_ID}:${CHAT_RELEASE_GATE_ID}`;
export const chatReleaseDecisionId = (runId: string) =>
  `gate:${runId}${CHAT_RELEASE_DECISION_SUFFIX}`;
export const isChatReleaseDecisionId = (decisionId: string) =>
  decisionId.startsWith("gate:") && decisionId.endsWith(CHAT_RELEASE_DECISION_SUFFIX);

/** Why a workflow's build could never merge from a PM chat, or null when it can. */
export const chatReleaseProblem = (workflow: {
  readonly nodes: ReadonlyArray<{
    readonly nodeId: string;
    readonly kind: string;
    readonly approvalGate?: { readonly gateId: string; readonly requiredRole: FactoryProjectRole };
  }>;
}): string | null => {
  const gate = workflow.nodes.find(
    (node) =>
      node.nodeId === CHAT_RELEASE_NODE_ID &&
      node.kind === "approval_gate" &&
      node.approvalGate?.gateId === CHAT_RELEASE_GATE_ID,
  )?.approvalGate;
  if (!gate) return `it has no "${CHAT_RELEASE_GATE_ID}" gate on a "${CHAT_RELEASE_NODE_ID}" step`;
  if (!isReleaseGateRole(gate.requiredRole))
    return `its release gate needs only the ${gate.requiredRole} role`;
  return null;
};
