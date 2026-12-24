import type {
  FactoryDecisionOutcome,
  QueuedFactoryDecision,
} from "@t3tools/client-runtime/state/factory-decision-outbox";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import {
  decisionGateRole,
  FactoryProjectRole,
  isChatReleaseDecisionId,
  isReleaseGateRole,
  meetsGateRole,
  type ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import type { SteeringDecisionAction } from "@t3tools/contracts/factorySteering";
import * as Schema from "effect/Schema";

const isRole = Schema.is(FactoryProjectRole);

/** The server keeps this older release card for a project owner (DecisionRpc.decide). */
const isOwnerReleaseCard = (decision: DecisionRecordView) =>
  isChatReleaseDecisionId(decision.decisionId);

/**
 * Mirrors delivery: only a gate the run itself opened at this step, needing a release role, lets
 * a build ship. A waiver, a weaker gate or another step's card never does.
 */
export function isReleaseGate(decision: DecisionRecordView): boolean {
  if (!decision.stepId.startsWith("step:")) return false;
  const [kind, runId, node, ...gate] = decision.decisionId.split(":");
  return (
    kind === "gate" &&
    (runId ?? "") !== "" &&
    node === decision.stepId.slice(5) &&
    gate.join(":") !== "" &&
    isReleaseGateRole(decisionGateRole(decision))
  );
}

/** The role settlement asks of whoever decides this card, as the web's activity panel reads it. */
function requiredRole(decision: DecisionRecordView): string {
  if (isOwnerReleaseCard(decision)) return "owner";
  return decisionGateRole(decision) ?? "owner";
}

function canDecide(viewer: ProjectPrincipal, decision: DecisionRecordView): boolean {
  if (viewer.globalOperator || decision.owner === viewer.actorId) return true;
  const required = requiredRole(decision);
  const roles = viewer.rolesByProject[ProjectId.make(decision.project)] ?? [];
  return isRole(required) && meetsGateRole(roles, required);
}

function waitingFor(decision: DecisionRecordView) {
  const routedToPerson =
    !isOwnerReleaseCard(decision) &&
    decisionGateRole(decision) === undefined &&
    !decision.owner.startsWith("role:");
  return routedToPerson ? { actorId: decision.owner } : { role: requiredRole(decision) };
}

export type DecisionCardState =
  | { readonly kind: "settled" }
  | { readonly kind: "superseded" }
  | {
      readonly kind: "decided";
      readonly action: SteeringDecisionAction;
      readonly approvalValid: boolean;
      /** This device's decision arrived after the card closed, so it is not the one recorded. */
      readonly notThisDevice?: true;
      /** Who settled it, when the server says. */
      readonly decidedBy?: string;
      /** The person looking settled it, from this device or another. */
      readonly byViewer?: true;
      /** The server names this device's queued command as the one that settled it. */
      readonly recordedHere?: true;
    }
  | { readonly kind: "sending"; readonly action: SteeringDecisionAction }
  | { readonly kind: "refused"; readonly message: string }
  | {
      readonly kind: "waiting";
      readonly waitingFor: { readonly role: string } | { readonly actorId: string };
    }
  | {
      readonly kind: "decide";
      readonly actions: ReadonlyArray<SteeringDecisionAction>;
      /** Why the last tap did not count, shown above the choices again. */
      readonly notice?: FactoryDecisionOutcome;
      /** A person has to look at this build first, which this app cannot show. */
      readonly looksOnWeb?: true;
    };

export interface DecisionCardView {
  readonly state: DecisionCardState;
  /** Approving this card is what lets the build ship. */
  readonly releases: boolean;
}

export function presentDecisionCard(input: {
  readonly decision: DecisionRecordView;
  /** Who is looking, from whoami; null until it answers. */
  readonly viewer: ProjectPrincipal | null;
  /** An owner settled the request: nothing on it may be decided. */
  readonly settled: boolean;
  /** This card's decision in the outbox, if one was tapped here. */
  readonly queued: QueuedFactoryDecision | undefined;
  /** The server refuses to approve this website build until a person has ticked what they see. */
  readonly needsLook?: boolean;
}): DecisionCardView {
  const { decision, viewer, queued } = input;
  const releases = isReleaseGate(decision);
  const view = (state: DecisionCardState): DecisionCardView => ({ state, releases });
  if (decision.supersededBy !== null || decision.action === "superseded")
    return view({ kind: "superseded" });
  if (decision.state === "closed" && decision.action !== null)
    return view({
      kind: "decided",
      action: decision.action,
      approvalValid: decision.approvalValid,
      ...(queued?.outcome?._tag === "DecidedElsewhere" ? { notThisDevice: true as const } : {}),
      ...(decision.decidedBy ? { decidedBy: decision.decidedBy } : {}),
      ...(viewer !== null && decision.decidedBy === viewer.actorId
        ? { byViewer: true as const }
        : {}),
      ...(queued !== undefined &&
      decision.commandId != null &&
      decision.commandId === queued.commandId
        ? { recordedHere: true as const }
        : {}),
    });
  if (input.settled) return view({ kind: "settled" });
  if (queued !== undefined && queued.outcome === undefined)
    return view({ kind: "sending", action: queued.action });
  if (queued?.outcome?._tag === "NotPermitted")
    return view({ kind: "refused", message: queued.outcome.message });
  if (viewer === null || !canDecide(viewer, decision))
    return view({ kind: "waiting", waitingFor: waitingFor(decision) });
  const looksOnWeb =
    input.needsLook && decision.build !== null && !decision.decisionId.startsWith("waiver-");
  return view({
    kind: "decide",
    actions: looksOnWeb
      ? decision.permittedActions.filter((action) => action !== "approve")
      : decision.permittedActions,
    ...(looksOnWeb ? { looksOnWeb: true as const } : {}),
    ...(queued?.outcome === undefined ? {} : { notice: queued.outcome }),
  });
}
