import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import { createIntakeWorkflow } from "@t3tools/contracts/factoryAuthoring";
import {
  FactoryIntakeError,
  MANUAL_PM_PUSH_OCCURRENCE_KEY,
  type FactoryIntakeSubmitManualPushInput,
  type FactoryWorkItem,
} from "@t3tools/contracts/factoryIntake";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useContext, type ReactNode } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useAccessUnanswered } from "../../state/session";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { isWorkflowAuthoringAdmin } from "../authoring/AdminRouteGuard";
import { factoryAuthoringEnvironment } from "../authoring/authoringRpc";
import { factoryIdeationEnvironment } from "../ideation/ideationRpc";
import { MobileVerifierHelp } from "./MobileVerifierNotice";
import { ManualPushComposer } from "./ManualPushComposer";
import { RerunCheck } from "./RerunCheck";
import { RestartBuild } from "./RestartBuild";
import { healthBeforeQueue, useServerHealth, WorkersLink } from "./serverHealth";
import { useRefetchOnRequestActivity } from "./useRefetchOnRequestActivity";
import {
  admissionGuidance,
  approvalGuidance,
  chatProgress,
  stoppedRunGuidance,
  verifierFix,
} from "./WorkItemQueuePanel";
import { factoryIntakeEnvironment, submitManualPmPush } from "./intakeRpc";
import { factoryLocation } from "../workspace/factoryLocation";
import { memberName } from "../org/memberName";
import { projectTickets } from "../workspace/operationsModel";

const isFactoryIntakeError = Schema.is(FactoryIntakeError);

/** A queue refusal the composer explains; any other failure leaves the outcome unknown. */
export const shownQueueRefusal = (error: unknown) =>
  isFactoryIntakeError(error) &&
  (error.reason === "invalid_input" ||
    error.reason === "plugin_disabled" ||
    error.reason === "not_permitted" ||
    error.reason === "repository_required")
    ? error
    : null;

interface ChatIntakeProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  requestId: FactoryRequestId;
  defaultOpen?: boolean;
  refreshQueue?: () => void;
  quick?: {
    sessionId: string;
    revision: number;
    hash: string;
    queuedWorkItemId?: string | undefined;
    queueFailure?: FactoryIntakeError | "unknown" | undefined;
  };
  editingBrief?: boolean;
  beforeQueue?: ReactNode;
}

export function ChatIntake(props: ChatIntakeProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { environmentId, requestId, projectId } = props;

  const caller = useEnvironmentQuery(factoryRolesEnvironment.whoami({ environmentId, input: {} }));
  const principal = caller.error ? null : caller.data?.principal;
  const roles = principal?.rolesByProject[projectId] ?? [];
  const isOwner = !props.quick && roles.includes("owner");
  const canQueue =
    principal?.globalOperator ||
    roles.includes("owner") ||
    roles.includes("pm") ||
    roles.includes("operator");
  const brief = useEnvironmentQuery(
    canQueue
      ? factoryIdeationEnvironment.getSession({
          environmentId,
          input: { requestId },
        })
      : null,
  );
  const session = brief.data?.session;
  const allowed = useAtomValue(
    factoryIntakeEnvironment.submitManualPush.permissionAtom(environmentId),
  );
  const access = useEnvironmentQuery(
    canQueue && principal
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, submissionFor: principal.actorId },
        })
      : null,
  );
  const submission = access.data?.submission;
  const rosterName = (actorId: string) => {
    const member = access.data?.members.find(
      (m) => m.projectId === projectId && m.actorId === actorId,
    );
    return member ? memberName(member, gt) : null;
  };
  const permission =
    access.error ||
    submission?.actorId !== principal?.actorId ||
    submission?.projectId !== projectId
      ? null
      : submission.access;
  const actorKey = JSON.stringify([
    "factory-manual-push",
    environmentId,
    projectId,
    requestId,
    principal?.actorId,
  ]);
  const checking = useAccessUnanswered(environmentId, actorKey, [caller, brief, access]);
  const blocked = checking ? (
    gt`Checking approval and project access…`
  ) : !principal ? (
    gt`Could not confirm your Factory account. Refresh to check access.`
  ) : !canQueue ? (
    gt`Ask a project owner for intake access.`
  ) : permission === "role_required" ? (
    <>
      {gt`You can draft a brief. Ask a project owner for permission to submit work.`}{" "}
      <Link
        className="underline"
        {...factoryLocation(environmentId, projectId, "board")}
        hash="factory-submit-access"
      >
        {gt`Project setup`}
      </Link>
    </>
  ) : permission === "read_only" || !allowed ? (
    gt`This is a read-only connection. Ask the administrator for permission to operate.`
  ) : permission !== "allowed" ? (
    gt`Permission check unavailable. Refresh or contact the server administrator.`
  ) : brief.error ||
    !session ||
    session.projectId !== projectId ||
    session.requestId !== requestId ||
    (props.quick &&
      (session.sessionId !== props.quick.sessionId ||
        session.intentRevision !== props.quick.revision ||
        session.frozenCriteriaSha256 !== props.quick.hash)) ? (
    gt`No verified brief for this chat. Approve a brief here, then refresh.`
  ) : session.ownerActorId !== principal.actorId ? (
    gt`Only the person who started this brief can queue it.`
  ) : session.questions.some((question) => question.status === "open") ? (
    gt`Answer pending questions`
  ) : session.stage !== "ready_for_build" ||
    !session.frozenCriteria?.length ||
    !session.frozenCriteriaSha256 ||
    !/^[a-f0-9]{64}$/.test(session.frozenCriteriaSha256) ? (
    gt`Approve the current brief in this chat, then refresh.`
  ) : null;
  const refreshBrief = () => {
    caller.refresh();
    if (canQueue) {
      brief.refresh();
      access.refresh();
    }
  };
  const definitions = useEnvironmentQuery(
    isOwner
      ? factoryAuthoringEnvironment.listDefinitions({ environmentId, input: { projectId } })
      : null,
  );

  const queue = useEnvironmentQuery(
    props.quick && permission === "allowed"
      ? factoryIntakeEnvironment.listWorkItems({
          environmentId,
          input: { projectId, requestId, includeOperations: true, controlsFor: principal?.actorId },
        })
      : null,
  );
  const queueUnanswered = useAccessUnanswered(environmentId, actorKey, [queue]);
  useRefetchOnRequestActivity(environmentId, requestId, queue.refresh);
  const runFailed = !!queue.data?.operations?.some(
    (op) => op.projectId === projectId && op.requestId === requestId && op.run === "failed",
  );
  // Read setup only for a failed run: a missing provider is why a fresh install's first build fails.
  const readiness = useEnvironmentQuery(
    runFailed && principal
      ? factoryRolesEnvironment.listProjectMembers({
          environmentId,
          input: { projectId, readinessFor: principal.actorId },
        })
      : null,
  );
  const setup = readiness.error ? undefined : readiness.data?.readiness;
  const noProvider =
    setup?.projectId === projectId &&
    setup.actorId === principal?.actorId &&
    setup.defaultProvider !== undefined &&
    setup.defaultProvider !== "configured" &&
    setup.defaultProvider !== "checking";
  const canFixIntake = roles.includes("owner") || !!principal?.globalOperator;
  const health = useServerHealth(environmentId, projectId);
  const workers = {
    environmentId,
    health,
    link:
      canFixIntake || roles.includes("operator") ? (
        <WorkersLink environmentId={environmentId} projectId={projectId}>
          {gt`Connections → Workers`}
        </WorkersLink>
      ) : null,
  };
  const matchesSubmission = (item: FactoryWorkItem, incidentKey: string) =>
    item.projectId === projectId &&
    item.requestId === requestId &&
    !!principal &&
    item.pmActorId === principal.actorId &&
    item.source === "manual" &&
    item.trigger === "manual" &&
    item.occurrenceKey === MANUAL_PM_PUSH_OCCURRENCE_KEY &&
    item.incidentKey === incidentKey;
  const setupLink = (verifier: boolean) => (
    <Link
      className="underline"
      {...factoryLocation(environmentId, projectId, "board")}
      hash={verifier ? "factory-web-verifier" : "factory-repository"}
    >
      {verifier ? gt`Browser check` : gt`Project folder and branch`}
    </Link>
  );
  const controls = queue.data?.controls;
  const statusUnavailable =
    !!queue.error ||
    (!!controls && (controls.actorId !== principal?.actorId || controls.projectId !== projectId));
  const findReceipt = (id: string) => {
    const item =
      !statusUnavailable &&
      queue.data?.workItems.find((candidate) => matchesSubmission(candidate, id));
    if (!item) {
      // The accepted brief can render before the list includes its submission.
      const workItemId = props.quick?.queuedWorkItemId;
      return workItemId ? { workItemId, issue: null } : undefined;
    }
    const operations = queue.data?.operations?.filter(
      (op) =>
        op.projectId === projectId &&
        op.requestId === requestId &&
        op.workItemId === item.workItemId,
    );
    const ticket = projectTickets({ workItems: [item], operations }, projectId)[0];
    const operation = ticket?.operation;
    const receiptAction = {
      environmentId,
      operation,
      refresh: props.refreshQueue ?? queue.refresh,
    };
    const action = (
      <>
        <RestartBuild {...receiptAction} />
        <RerunCheck {...receiptAction} />
      </>
    );
    if (operations?.length && !operation)
      return {
        action,
        workItemId: item.workItemId,
        issue: `${gt`Status unavailable`} · ${gt`If status stays unavailable, ask a project operator to check this request on the board.`}`,
      };
    const stopped = stoppedRunGuidance(ticket, gt, noProvider);
    if (stopped) return { action, workItemId: item.workItemId, issue: stopped };
    if (operation?.mobileVerifierPlatform && operation.mobileVerifierHold)
      return {
        action,
        workItemId: item.workItemId,
        issue: (
          <>
            <MobileVerifierHelp
              environmentId={environmentId}
              projectId={projectId}
              platform={operation.mobileVerifierPlatform}
              hold={operation.mobileVerifierHold}
            />{" "}
            {approvalGuidance(operation, gt)}
          </>
        ),
      };
    if (operation?.repositoryHold || operation?.webVerifierHold)
      return {
        action,
        workItemId: item.workItemId,
        issue: (
          <>
            {admissionGuidance(operation, gt)} {setupLink(!operation.repositoryHold)}
          </>
        ),
      };
    const progress = chatProgress(ticket, gt, rosterName);
    const unlinked = !item.workflowRunId && !operation?.runId;
    const issue =
      operation?.intake &&
      ((!progress && unlinked) || !["pending", "claimed", "dispatched"].includes(operation.intake))
        ? admissionGuidance(operation, gt, workers)
        : null;
    return { action, workItemId: item.workItemId, issue, progress };
  };
  const handleSubmitManualPush = async (input: FactoryIntakeSubmitManualPushInput) => {
    const result = await submitManualPmPush(registry, environmentId, { ...input, requestId }).catch(
      () => undefined,
    );
    if (props.refreshQueue) props.refreshQueue();
    else queue.refresh();
    if (!result || AsyncResult.isFailure(result)) {
      refreshBrief();
      if (isOwner) definitions.refresh();
      const refusal = shownQueueRefusal(
        result && Option.getOrNull(Cause.findErrorOption(result.cause)),
      );
      if (refusal) throw refusal;
      return;
    }
    if (!AsyncResult.isSuccess(result)) return;
    if (!matchesSubmission(result.value.workItem, input.clientSubmissionId)) return;
    return result.value;
  };

  return (
    <ManualPushComposer
      key={JSON.stringify([actorKey, props.quick])}
      renderSetupHelp={(error) => {
        if (error.excludedChat)
          return (
            <>
              {gt`This chat was created while Factory was stopped, so it can never be queued. Copy your approved brief, then start a new request.`}{" "}
              {(roles.includes("owner") || roles.includes("pm")) && (
                <Link
                  className="underline"
                  {...factoryLocation(environmentId, projectId, "board")}
                  hash="factory-new-request"
                >
                  {gt`New request`}
                </Link>
              )}
            </>
          );
        if (error.requiredWorkflowId) {
          const recommended =
            error.requiredWorkflowId === createIntakeWorkflow(projectId).workflowId;
          const workflowId = error.requiredWorkflowVersion
            ? `${error.requiredWorkflowId} · v${error.requiredWorkflowVersion}`
            : error.requiredWorkflowId;
          if (!principal?.globalOperator && !isWorkflowAuthoringAdmin(roles))
            return recommended
              ? gt`Ask a project owner to publish the recommended workflow in Project setup.`
              : gt`Ask a project owner to publish ${{ workflowId }} in Designer.`;
          return (
            <>
              {recommended
                ? gt`Before queuing, publish the recommended workflow.`
                : gt`Before queuing, publish ${{ workflowId }}.`}{" "}
              <Link
                className="underline"
                {...factoryLocation(environmentId, projectId, "designer")}
                hash={recommended ? "factory-default-workflow" : ""}
              >
                {gt`Designer`}
              </Link>
            </>
          );
        }
        if (error.mobileVerifierPlatform && error.mobileVerifierHold)
          return (
            <MobileVerifierHelp
              environmentId={environmentId}
              projectId={projectId}
              platform={error.mobileVerifierPlatform}
              hold={error.mobileVerifierHold}
            />
          );
        const verifier = error.reason === "plugin_disabled" ? "server" : error.webVerifierHold;
        if (!verifier && error.reason !== "repository_required") return null;
        return (
          <>
            {verifier === "server"
              ? gt`The browser check is turned off on this server. Ask the server administrator to turn it on and restart the server, then retry.`
              : verifier
                ? verifierFix(verifier, gt)
                : gt`Ask a project owner to check the repository before queuing.`}{" "}
            {setupLink(!!verifier)}
          </>
        );
      }}
      approval={
        blocked || !session?.frozenCriteria || !session.frozenCriteriaSha256
          ? { message: blocked ?? gt`Refresh to verify the brief.`, refresh: refreshBrief }
          : {
              revision: session.intentRevision,
              hash: session.frozenCriteriaSha256,
              criteria: session.frozenCriteria,
              refresh: refreshBrief,
            }
      }
      projectId={projectId}
      {...(isOwner
        ? {
            workflows: definitions.error ? [] : (definitions.data?.definitions ?? []),
            workflowError: definitions.isPending
              ? gt`Checking published workflows…`
              : definitions.error
                ? gt`Could not load published workflows. Refresh to try again.`
                : null,
            refreshWorkflows: definitions.refresh,
          }
        : {})}
      {...(props.quick
        ? {
            quick: {
              sessionId: props.quick.sessionId,
              editingBrief: props.editingBrief === true,
              beforeQueue: (
                <>
                  {healthBeforeQueue(health, gt, workers.link)}
                  {props.beforeQueue}
                </>
              ),
              findReceipt,
              statusPending: queue.isPending,
              statusUnanswered: queueUnanswered,
              statusUnavailable,
              refresh: queue.refresh,
              queueFailure: props.quick.queueFailure,
            },
          }
        : principal
          ? { draftKey: actorKey }
          : {})}
      defaultOpen={props.defaultOpen ?? false}
      onSubmitManualPush={handleSubmitManualPush}
    />
  );
}
