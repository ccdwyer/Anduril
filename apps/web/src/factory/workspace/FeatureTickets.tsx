import { featureGuidance, ticketStatus, skippedTicketReview } from "@t3tools/shared/factoryInbox";
import { ComparisonNote } from "../evidence/ComparisonNote";
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { parseWebExpectation, webStepSentence } from "@t3tools/contracts/factoryIdeation";
import type {
  FactoryFeatureProgress,
  FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import { factoryEvidenceEnvironment } from "../evidence/evidenceRpc";
import { restartIntakeWorkItem } from "../intake/intakeRpc";
import { useFactoryComposerConnection } from "../steering/useFactoryComposerConnection";
import { useStopCommand } from "../steering/FactorySteeringComposer";
import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";
import { toastManager } from "../../components/ui/toast";

type TicketStopProps = {
  ticket: FactoryFeatureProgress["tickets"][number];
  environmentId: EnvironmentId;
  refresh?: (() => void) | undefined;
};

export function TicketStop(props: TicketStopProps) {
  const { ticket, environmentId } = props;
  const requestId =
    ticket.state === "building" && ticket.restartAttemptId && ticket.requestId
      ? FactoryRequestId.make(ticket.requestId)
      : null;
  const connection = useFactoryComposerConnection(requestId ? { environmentId, requestId } : null);
  if (
    !requestId ||
    !connection ||
    connection === "checking" ||
    !connection.author ||
    !connection.snapshot.active ||
    !connection.snapshot.canStop
  )
    return null;
  return <ConnectedTicketStop {...props} connection={connection} requestId={requestId} />;
}

function ConnectedTicketStop({
  ticket,
  environmentId,
  refresh,
  requestId,
  connection,
}: TicketStopProps & {
  requestId: FactoryRequestId;
  connection: FactoryComposerConnection;
}) {
  const gt = useGT();
  const stop = useStopCommand(environmentId, requestId, connection);
  const [pending, setPending] = useState(false);
  const target = connection.snapshot.targets.find((t) => t.attemptId === ticket.restartAttemptId);
  if (!target) return null;
  return (
    <Button
      size="compact"
      variant="outline"
      disabled={pending}
      onClick={async () => {
        setPending(true);
        try {
          await stop(target.stepId);
        } catch {
          toastManager.add({ type: "error", title: gt`The factory did not accept that` });
        }
        setPending(false);
        refresh?.();
      }}
    >{gt`Stop ${{ label: ticket.title }}`}</Button>
  );
}

export function FeatureTickets({
  operation,
  environmentId,
  refresh,
  restart = restartIntakeWorkItem,
  report,
  renderBuild,
}: {
  operation: FactoryWorkItemOperation;
  report?: { ticketId: string; note: string; close: () => void; unavailable: boolean };
  renderBuild?: (requestId: string, candidateId: string) => React.ReactNode;
  environmentId?: EnvironmentId | undefined;
  refresh?: (() => void) | undefined;
  restart?: typeof restartIntakeWorkItem | undefined;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [selected, setSelected] = useState(report?.ticketId ?? "");
  const [note, setNote] = useState(report?.note ?? "");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const feature = operation.feature;
  if (!feature) return null;
  const title = (id: string) => feature.tickets.find((t) => t.id === id)?.title ?? id;
  const notice = feature.notice;
  const eligible = (t: FactoryFeatureProgress["tickets"][number]) =>
    !!(
      !t.workflowChangedFrom &&
      feature.canRebuild &&
      environmentId &&
      t.rebuilds?.includes(t.id) &&
      ["verified", "failed", "proof"].includes(t.state)
    );
  if (selected && !pending && !feature.tickets.some((t) => t.id === selected && eligible(t))) {
    setSelected("");
    setNote("");
  }
  async function rebuild() {
    if (!environmentId || !feature?.canRebuild || !selected || pending || report?.unavailable)
      return;
    setPending(true);
    const result = await restart(registry, environmentId, {
      projectId: operation.projectId,
      workItemId: operation.workItemId,
      feature: {
        id: feature.id,
        generation: feature.generation,
        ticketId: selected,
        note: note.trim(),
      },
    }).catch(() => undefined);
    setFailed(!result || !AsyncResult.isSuccess(result));
    setPending(false);
    if (!report) {
      setSelected("");
      setNote("");
    }
    refresh?.();
    if (result && AsyncResult.isSuccess(result)) report?.close();
  }
  const failedCheck = notice?.code === "verification" && operation.verification === "failed";
  const tickets = report
    ? feature.tickets.filter((t) => t.id === report.ticketId)
    : feature.tickets;
  return (
    <section className="w-full space-y-2 rounded-lg border p-3 text-xs">
      {!report && <h4 className="font-semibold">{gt`Ticket details`}</h4>}
      {!report && failedCheck && !operation.stoppedStartAction && (
        <CombinedCheck
          operation={operation}
          environmentId={environmentId}
          fallback={featureGuidance(feature, gt)}
        />
      )}
      <ul className="space-y-2">
        {tickets.map((t) => (
          <li key={t.id} className="space-y-1 wrap-anywhere">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="font-medium">{t.title}</span>
              <span className="text-muted-foreground">
                {operation.stoppedStartAction && t.state !== "verified"
                  ? gt`Stopped`
                  : ticketStatus(t, feature, gt)}
              </span>
              {environmentId && t.restartAttemptId && (
                <TicketStop ticket={t} environmentId={environmentId} refresh={refresh} />
              )}
              {eligible(t) && selected !== t.id && (
                <Button
                  size="compact"
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    setSelected(t.id);
                    setNote("");
                    setFailed(false);
                  }}
                >{gt`Rebuild ticket`}</Button>
              )}
            </div>
            {t.state === "verified" &&
              t.requestId &&
              t.candidateId &&
              renderBuild?.(t.requestId, t.candidateId)}
            {t.reviewSkipped && <p>{skippedTicketReview(gt)}</p>}
            {t.checks?.map((check) => (
              <p key={check.criterionId} className="text-muted-foreground">
                {check.expectation} ·{" "}
                {t.state === "proof"
                  ? gt`Not checked`
                  : check.result === "pass"
                    ? gt`Passed`
                    : check.result === "fail"
                      ? gt`Failed`
                      : check.result === "blocked"
                        ? gt`Blocked`
                        : gt`Not checked`}{" "}
                {t.state !== "proof" && check.artifactId && (
                  <a
                    href={`/api/factory/evidence/${encodeURIComponent(check.artifactId)}/content`}
                    target="_blank"
                    rel="noreferrer"
                    className="underline"
                  >{gt`Open proof`}</a>
                )}
                {t.state === "verified" && check.comparison && (
                  <ComparisonNote result={check.comparison} />
                )}
              </p>
            ))}
            {selected === t.id && eligible(t) && t.rebuilds && (
              <div className="space-y-2">
                <label>
                  {gt`Note for the builder (optional)`}
                  <Input
                    maxLength={1000}
                    disabled={pending}
                    value={note}
                    onChange={(event) => setNote(event.currentTarget.value)}
                  />
                </label>
                <p>{gt`This rebuilds the ticket and any tickets that depend on it. Charges may apply.`}</p>
                <ul className="list-disc pl-5">
                  {t.rebuilds.map((id) => (
                    <li key={id}>
                      {title(id)}
                      {feature.tickets.some(
                        (other) =>
                          other.id === id &&
                          (other.state === "building" || other.state === "unknown"),
                      ) && (
                        <p>{gt`This build will stop. You’ll be charged for the new build too.`}</p>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="compact"
                    disabled={pending || report?.unavailable}
                    onClick={() => void rebuild()}
                  >{gt`Confirm rebuild`}</Button>
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={pending}
                    onClick={() => (report ? report.close() : setSelected(""))}
                  >{gt`Cancel`}</Button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {!report && notice && !failedCheck && !operation.stoppedStartAction && (
        <p className="wrap-anywhere">
          {notice.code === "verification" && operation.verification === "blocked"
            ? gt`Open Review build to see why verification stopped and what to do next.`
            : featureGuidance(feature, gt)}
        </p>
      )}
      {failed && <p role="alert">{gt`Check the build's latest state before trying again.`}</p>}
    </section>
  );
}

function checkSteps(expectation: string) {
  const parsed = parseWebExpectation(expectation);
  if (parsed) return parsed.sequence.steps.map((step) => webStepSentence(step));
  const button = /^After clicking "([^"]+)", the page shows "/.exec(expectation)?.[1];
  return button ? [webStepSentence({ kind: "button", name: button })] : [];
}

function CombinedCheck({
  operation: { requestId, runId, feature },
  environmentId,
  fallback,
}: {
  operation: FactoryWorkItemOperation;
  environmentId: EnvironmentId | undefined;
  fallback: React.ReactNode;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    environmentId && requestId && runId
      ? factoryEvidenceEnvironment.getRunReport({ environmentId, input: { requestId, runId } })
      : null,
  );
  const report = query.error ? undefined : query.data;
  const criterion = report?.criteria.find(
    (c) =>
      c.requestId === requestId &&
      c.intentRevision === report.acceptance.intentRevision &&
      c.scopeStepIds.some((id) => id === "whole-feature"),
  );
  const failure =
    criterion &&
    report?.verdicts.find(
      (v) =>
        v.requestId === requestId &&
        v.runId === runId &&
        v.intentRevision === criterion.intentRevision &&
        v.criterionId === criterion.criterionId &&
        v.valid &&
        v.invalidatedAtMs === null &&
        v.executed &&
        v.verdict === "fail" &&
        !v.blockedCause,
    );
  if (!failure || !feature?.tickets.every((t) => t.state === "verified")) return <p>{fallback}</p>;
  const steps = new Set(checkSteps(criterion.expectationText));
  const names = feature.tickets
    .filter((t) => t.checks?.some((c) => checkSteps(c.expectation).some((step) => steps.has(step))))
    .map((t) => t.title)
    .join(", ");
  return (
    <div className="space-y-1 wrap-anywhere">
      <p className="font-medium">{gt`Every ticket passed on its own, but they don't work together yet.`}</p>
      <p>
        {gt`Expected:`} {criterion.expectationText}
      </p>
      <p>
        {gt`Observed:`} {failure.observedSummary || gt`No observation recorded.`}
      </p>
      <div className="flex flex-wrap gap-2">
        {failure.artifactIds.map((id, index) => (
          <a
            key={id}
            href={`/api/factory/evidence/${encodeURIComponent(id)}/content`}
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            {gt`Open proof`}
            {failure.artifactIds.length > 1 && ` ${index + 1}`}
          </a>
        ))}
      </div>
      {names && <p>{gt`This check uses steps from: ${{ names }}.`}</p>}
      {feature.canRebuild && <p>{gt`Choose a ticket to rebuild.`}</p>}
    </div>
  );
}
