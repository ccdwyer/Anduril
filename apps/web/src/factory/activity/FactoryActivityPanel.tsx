import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import {
  FactoryProjectRole,
  isChatReleaseDecisionId,
  meetsGateRole,
  type ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useEffect, useState } from "react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { factoryDecisionEnvironment } from "../decisions/decisionRpc";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { factoryIdeationEnvironment } from "../ideation/ideationRpc";
import { memberName } from "../org/memberName";
import {
  FactoryActivityPanelView,
  type FactoryActivityPanelViewProps,
} from "./FactoryActivityPanelView";
import { factoryActivityEnvironment } from "./state";

type FactoryActivityPanelProps =
  | {
      readonly environmentId: EnvironmentId;
      readonly requestId: FactoryRequestId;
      readonly notice?: string | null | undefined;
      readonly progress?: FactoryActivityPanelViewProps["progress"];
      readonly waitForBinding?: boolean;
    }
  | {
      readonly data: FactoryActivityClientState | null;
      readonly now: number;
      readonly offline?: boolean;
      readonly timestampFormat?: TimestampFormat;
    };

/**
 * B1-5: what one request's builder is doing, for the PM. The Board can report progress before
 * the first activity. While this browser is offline it keeps the last state it received and says so,
 * so a dropped connection never reads as the runner losing contact.
 */
export function FactoryActivityPanel(props: FactoryActivityPanelProps) {
  if ("data" in props) {
    return (
      <FactoryActivityPanelView
        data={props.data}
        now={props.now}
        offline={props.offline ?? false}
        {...(props.timestampFormat === undefined ? {} : { timestampFormat: props.timestampFormat })}
      />
    );
  }
  return <ConnectedFactoryActivityPanel {...props} />;
}

/**
 * One request's shared activity subscription. A new chat's request joins its project when the
 * brief starts ideation, and the server refuses activity until then, so chat surfaces wait for a
 * session. A refusal for a session the person cannot read still subscribes and shows.
 */
export function useFactoryRequestActivity(input: {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly waitForBinding: boolean;
}) {
  const target = { environmentId: input.environmentId, input: { requestId: input.requestId } };
  const ideation = useEnvironmentQuery(
    input.waitForBinding ? factoryIdeationEnvironment.getSession(target) : null,
  );
  const failure = ideation.failure;
  const reason =
    failure && typeof failure === "object" && "reason" in failure ? failure.reason : null;
  const unbound = input.waitForBinding && !ideation.data?.session && reason !== "not_permitted";
  const query = useEnvironmentQuery<FactoryActivityClientState, unknown>(
    unbound ? null : factoryActivityEnvironment.activity(target),
  );
  const sessionId = input.waitForBinding ? (ideation.data?.session?.sessionId ?? null) : null;
  const [reopen, setReopen] = useState<{
    readonly sessionId: string;
    readonly phase: "sent" | "pending" | "done";
  } | null>(null);
  const mine = reopen?.sessionId === sessionId ? reopen : null;
  if (sessionId !== null && mine === null)
    setReopen({ sessionId, phase: query.error === null ? "done" : "sent" });
  if (mine?.phase === "sent" && query.isPending) setReopen({ ...mine, phase: "pending" });
  if (mine?.phase === "pending" && !query.isPending) setReopen({ ...mine, phase: "done" });
  const reopening = sessionId !== null && mine?.phase !== "done" && query.data === null;
  const sent = mine?.phase === "sent";
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Other factory queries open this shared subscription before the brief binds the request; reopen it once so that refusal does not stick.
  useEffect(() => {
    if (sent) refresh();
  }, [sent, refresh]);
  return reopening ? { ...query, error: null } : query;
}

// The server ends a stream it will not serve with a not_permitted: message; retrying cannot help.
const isActivityRefusal = (error: unknown) => {
  const message =
    typeof error === "string"
      ? error
      : typeof error === "object" && error !== null && "message" in error
        ? error.message
        : null;
  return typeof message === "string" && message.startsWith("not_permitted:");
};

function ConnectedFactoryActivityPanel(props: {
  readonly notice?: string | null | undefined;
  readonly progress?: FactoryActivityPanelViewProps["progress"];
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly waitForBinding?: boolean;
}) {
  const { data, error, refresh, isPending } = useFactoryRequestActivity({
    environmentId: props.environmentId,
    requestId: props.requestId,
    waitForBinding: props.waitForBinding === true,
  });
  const { presentation } = useEnvironmentPresentation(props.environmentId);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const now = useNowSecond();
  const offline = presentation?.connection.phase !== "connected";
  const decidedBy = useDecidedElsewhere(props.environmentId, props.requestId, data);
  return (
    <FactoryActivityPanelView
      key={JSON.stringify([props.environmentId, props.requestId])}
      notice={props.notice}
      progress={props.progress}
      {...(decidedBy ? { decidedBy } : {})}
      data={data}
      failed={error !== null}
      retrying={error !== null && isPending}
      refused={isActivityRefusal(error)}
      onRetry={refresh}
      now={now}
      offline={offline}
      timestampFormat={timestampFormat}
    />
  );
}

const isRole = Schema.is(FactoryProjectRole);

/**
 * Mirrors settlement: a release gate needs an owner, other cards their required role. A card
 * without a recorded role (older ones) is left to its routed person or an owner.
 */
export function canDecide(principal: ProjectPrincipal, decision: DecisionRecordView) {
  if (principal.globalOperator || decision.owner === principal.actorId) return true;
  const roles = principal.rolesByProject[ProjectId.make(decision.project)] ?? [];
  const release = isChatReleaseDecisionId(decision.decisionId);
  const routedRole = decision.owner.startsWith("role:") ? decision.owner.slice(5) : undefined;
  const required = release ? "owner" : (decision.requiredRole ?? routedRole ?? "owner");
  return isRole(required) && meetsGateRole(roles, required);
}

/** Routed to someone else: the viewer may still be allowed to decide it. */
const routedElsewhere = (principal: ProjectPrincipal, decision: DecisionRecordView) =>
  !decision.owner.startsWith("role:") && decision.owner !== principal.actorId;

/** The open decisions behind "Needs you" that wait on someone else, and who that is. */
function useDecidedElsewhere(
  environmentId: EnvironmentId,
  requestId: FactoryRequestId,
  data: FactoryActivityClientState | null,
) {
  const gt = useGT();
  const pending = data ? Object.keys(data.projection.needsYou) : [];
  const asked = pending.length > 0;
  const caller = useEnvironmentQuery(
    asked ? factoryRolesEnvironment.whoami({ environmentId, input: {} }) : null,
  );
  const list = useEnvironmentQuery(
    asked
      ? factoryDecisionEnvironment.listForRequest({ environmentId, input: { requestId } })
      : null,
  );
  const principal = caller.data?.principal;
  const theirs = principal
    ? (list.data?.decisions ?? [])
        .filter(
          (decision) =>
            decision.state === "open" &&
            decision.requestId === requestId &&
            pending.includes(decision.decisionId) &&
            (!canDecide(principal, decision) || routedElsewhere(principal, decision)),
        )
        .toSorted((a, b) => Number(canDecide(principal, b)) - Number(canDecide(principal, a)))
    : [];
  const first = theirs[0];
  const alsoYou = !!principal && !!first && canDecide(principal, first);
  const routed = first && !first.owner.startsWith("role:") ? first : undefined;
  const roster = useEnvironmentQuery(
    routed
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId: ProjectId.make(routed.project) },
        })
      : null,
  );
  if (!first) return null;
  const member = roster.data?.members.find(
    (entry) => entry.actorId === first.owner && entry.projectId === first.project,
  );
  const role = first.owner.slice(5);
  const name = member ? memberName(member, gt) : null;
  // Whole sentences per case, so each language can inflect the person or role.
  const describe = (detail: string) =>
    name
      ? gt`Waiting on ${{ name }}: ${{ detail }}`
      : routed
        ? gt`Waiting on the assigned approver: ${{ detail }}`
        : role === "owner"
          ? gt`Waiting on the project owner: ${{ detail }}`
          : gt`Waiting on someone with the ${{ role }} role: ${{ detail }}`;
  return { keys: theirs.map((decision) => decision.decisionId), describe, alsoYou };
}
