import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { RemoteCheckCursor } from "@t3tools/contracts/factoryFleet";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { remoteUnknownText, remoteCheckText } from "@t3tools/shared/factoryInbox";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { fetchFactoryHttp } from "../factoryHttp";

function invalidResponse(): never {
  throw new Error("Invalid remote check response");
}

const jobState = Schema.Literals([
  "queued",
  "running",
  "indeterminate",
  "failed",
  "passed",
  "cancelled",
]);
const pageSize = 100;
const decodeEvents = Schema.decodeUnknownSync(
  Schema.Struct({
    actorId: SteeringAuthorId,
    projectId: ProjectId,
    events: Schema.Array(
      Schema.Struct({
        projectId: ProjectId,
        cursor: Schema.Int.check(Schema.isGreaterThan(0)),
        jobId: Schema.NonEmptyString,
        state: jobState,
        atMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 })),
      }),
    ).check(Schema.isMaxLength(pageSize)),
  }),
);
function notRunText(
  { reason, program }: { readonly reason: string; readonly program?: string },
  gt: ReturnType<typeof useGT>,
) {
  switch (reason) {
    case "check_changed":
      return gt`The check’s file on this worker is missing, changed or can’t be read. Restore it, or remove the worker and add it again.`;
    case "source_unavailable":
      return gt`This worker could not get this version of the project. Check its Git, its access to the repository and its free disk space.`;
    case "source_refused":
      return gt`This version of the project contains a special file, or a link that does not lead to something inside it. A worker does not run those. Remove it from the project.`;
    case "worker_problem":
      return gt`This worker could not prepare the check. Check its free disk space and permissions. It may also have taken too long.`;
    case "check_not_started":
      return program
        ? gt`This worker could not start the check. The program its first line names, “${{ program }}”, may be missing there, or the check’s file is for another kind of computer.`
        : gt`This worker could not start the check. The program its first line names may be missing there, or the check’s file is for another kind of computer.`;
    case "check_tool_missing":
      return program
        ? gt`The check stopped because “${{ program }}” was not found or could not be run. It may be missing on this worker, or this change may have removed it from the project.`
        : gt`The check stopped because a program it needs was not found or could not be run. It may be missing on this worker, or this change may have removed it from the project.`;
    default:
      return gt`This worker could not run the check.`;
  }
}
const checkView = Schema.Struct({
  job: Schema.Struct({
    jobId: Schema.NonEmptyString,
    projectId: ProjectId,
    actionId: Schema.NonEmptyString,
    requestId: Schema.NonEmptyString,
    stepId: Schema.NonEmptyString,
    revision: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)),
  }),
  state: jobState,
  indeterminateReason: Schema.optionalKey(Schema.String),
  checkNotRun: Schema.optionalKey(
    Schema.Struct({ reason: Schema.String, program: Schema.optionalKey(Schema.String) }),
  ),
  updatedAtMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 })),
  ),
  workerId: Schema.NullOr(Schema.NonEmptyString),
  receipt: Schema.NullOr(
    Schema.Struct({
      outputSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    }),
  ),
});
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    actorId: SteeringAuthorId,
    projectId: ProjectId,
    canCancel: Schema.Boolean,
    next: Schema.optionalKey(RemoteCheckCursor),
    outcome: Schema.optionalKey(checkView),
    jobs: Schema.Array(checkView).check(Schema.isMaxLength(pageSize)),
  }),
);

interface Scope {
  workers?: readonly { workerId: string; hostName: string }[] | undefined;
  serverOffsetMs?: number | undefined;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  actorId: SteeringAuthorId;
}

export function RemoteChecks({
  environmentId,
  projectId,
  actorId,
  workers,
  serverOffsetMs,
}: Omit<Scope, "actorId"> & { actorId?: SteeringAuthorId | undefined }) {
  if (!actorId) return null;
  return (
    <ChecksDisclosure
      key={JSON.stringify([environmentId, projectId, actorId])}
      environmentId={environmentId}
      projectId={projectId}
      actorId={actorId}
      workers={workers}
      serverOffsetMs={serverOffsetMs}
    />
  );
}

function ChecksDisclosure(scope: Scope) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-xl border border-border bg-card p-4"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">{gt`Remote workflow checks`}</summary>
      {open && <Queue {...scope} />}
    </details>
  );
}

function Queue({ environmentId, projectId, actorId, workers, serverOffsetMs = 0 }: Scope) {
  const gt = useGT();
  const [readAt, setReadAt] = useState(0);
  const [pages, setPages] = useState<readonly string[]>([]);
  const beforeJobId = pages.at(-1);
  const [showHistory, setShowHistory] = useState(false);
  const [data, setData] = useState<ReturnType<typeof decode> | null>(null);
  const [error, setError] = useState<"list" | "cancel" | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const navigate = (path: readonly string[]) => {
    setConfirm(null);
    setData(null);
    setError(null);
    setShowHistory(false);
    setPages(path);
  };
  const request = useRef<(jobId?: string) => void>(() => {});
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll the authenticated project queue while visible and serialize updates with cancellation.
  useEffect(() => {
    const controller = new AbortController();
    let pending: AbortController | undefined;
    let mutating = false;
    async function load(jobId?: string) {
      if (document.hidden || mutating || (pending && !jobId)) return;
      pending?.abort();
      const current = new AbortController();
      pending = current;
      if (jobId) {
        mutating = true;
        setCancelling(jobId);
        setConfirm(null);
      }
      try {
        const response = await fetchFactoryHttp(environmentId, "/api/factory/remote-checks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            jobId
              ? { projectId, action: "cancel", jobId, expectedActorId: actorId, beforeJobId }
              : { projectId, action: "list", beforeJobId },
          ),
          signal: AbortSignal.any([current.signal, AbortSignal.timeout(12000)]),
        });
        if (!response.ok) invalidResponse();
        const next = decode(await response.json());
        if (
          next.actorId !== actorId ||
          next.projectId !== projectId ||
          next.jobs.some(({ job }) => job.projectId !== projectId || job.jobId === beforeJobId) ||
          (next.next !== undefined && next.next !== next.jobs.at(-1)?.job.jobId)
        )
          invalidResponse();
        // A newer arrival can move the cancelled check beyond the list boundary.
        // Older servers can only confirm it when the job still appears in the page.
        const listed = next.jobs.find((item) => item.job.jobId === jobId);
        const outcome = next.outcome ?? listed;
        if (
          jobId &&
          (!outcome ||
            outcome.job.jobId !== jobId ||
            outcome.job.projectId !== projectId ||
            outcome.state === "running" ||
            outcome.state === "queued" ||
            (listed && listed.state !== outcome.state))
        )
          invalidResponse();
        if (!current.signal.aborted) {
          setReadAt(Date.now());
          setError(null);
          setData(jobId && outcome && !listed ? { ...next, jobs: [outcome, ...next.jobs] } : next);
          setConfirm((id) =>
            next.canCancel &&
            next.jobs.some(
              ({ job, state }) => job.jobId === id && (state === "running" || state === "queued"),
            )
              ? id
              : null,
          );
        }
      } catch {
        if (!current.signal.aborted) {
          setData(null);
          setShowHistory(false);
          setError(jobId ? "cancel" : "list");
          setConfirm(null);
        }
      }
      if (!current.signal.aborted) {
        pending = undefined;
        mutating = false;
        setCancelling(null);
      }
    }
    request.current = (id) => void load(id);
    const refresh = () => void load();
    refresh();
    const timer = window.setInterval(refresh, 8000);
    document.addEventListener("visibilitychange", refresh, { signal: controller.signal });
    return () => {
      pending?.abort();
      controller.abort();
      window.clearInterval(timer);
    };
  }, [actorId, environmentId, projectId, beforeJobId]);
  const next = data?.next;
  const labels = {
    queued: gt`Queued`,
    running: gt`Running`,
    indeterminate: gt`Indeterminate`,
    failed: gt`Failed`,
    passed: gt`Passed`,
    cancelled: gt`Cancelled`,
  };
  return (
    <div className="mt-3 space-y-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted-foreground">{gt`This project’s checks refresh every 8 seconds while visible.`}</p>
        <Button
          size="compact"
          variant="outline"
          disabled={!!cancelling}
          onClick={() => request.current()}
        >{gt`Refresh checks`}</Button>
      </div>
      {error ? (
        <p role="alert">
          {error === "cancel"
            ? gt`Cancellation unconfirmed. Refresh to check the current result before retrying.`
            : gt`Could not verify access to these checks. Refresh to try again.`}
        </p>
      ) : !data ? (
        <p role="status">{gt`Loading checks…`}</p>
      ) : !data.jobs.length ? (
        <p>{gt`No remote checks for this project yet.`}</p>
      ) : (
        <ul className="max-h-96 divide-y divide-border overflow-y-auto">
          {data.jobs.map((entry) => {
            const { job, state, indeterminateReason, workerId, receipt, updatedAtMs } = entry;
            const { checkNotRun } = entry;
            const build = job.actionId === "build.codex";
            const review = job.actionId === "review.codex";
            const agent = build || review;
            const name = workers?.find((w) => w.workerId === workerId)?.hostName ?? workerId;
            const waiting =
              !agent && state === "running" && name && updatedAtMs !== undefined
                ? remoteCheckText(
                    name,
                    updatedAtMs,
                    readAt + serverOffsetMs - updatedAtMs > 12000,
                    gt,
                  )
                : null;
            return (
              <li className="space-y-1 break-all py-3" key={job.jobId}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong>
                    {build ? gt`Codex build` : review ? gt`Codex review` : job.actionId}
                  </strong>
                  <span
                    className={
                      waiting
                        ? "font-medium break-normal wrap-anywhere"
                        : state === "failed" || state === "indeterminate"
                          ? "font-medium text-destructive"
                          : "font-medium"
                    }
                  >
                    {build && state === "passed"
                      ? gt`Patch returned`
                      : review && state === "passed"
                        ? gt`Review returned`
                        : checkNotRun
                          ? gt`Couldn’t run`
                          : (waiting ?? labels[state])}
                  </span>
                </div>
                {build && state === "passed" && (
                  <p className="break-normal">{gt`The worker returned a patch. Check the workflow for verification and integration status.`}</p>
                )}
                {agent ? (
                  <p>{gt`Request ${{ request: job.requestId }} · Dispatch ${{ dispatch: job.stepId }}`}</p>
                ) : (
                  <p>{gt`Request ${{ request: job.requestId }} · Step ${{ step: job.stepId }}`}</p>
                )}
                {agent && workerId && ["failed", "indeterminate", "cancelled"].includes(state) && (
                  <p className="break-normal">{gt`Usage is unconfirmed. Reconcile this dispatch before retrying. The budget reservation may still be open.`}</p>
                )}
                {!waiting && (
                  <p>{name ? gt`Worker ${{ worker: name }}` : gt`No worker assigned`}</p>
                )}
                <p className="text-muted-foreground">
                  {gt`Revision`} <code>{job.revision}</code>
                </p>
                {receipt && (
                  <p className="text-muted-foreground">
                    {gt`Output SHA-256`} <code>{receipt.outputSha256}</code>
                  </p>
                )}
                {checkNotRun && (
                  <p className="break-normal">
                    {notRunText(checkNotRun, gt)}{" "}
                    {gt`The code was not judged. Fix this, or pause this worker in Connections → Workers so another one takes the check. If the request still waits for this check, run it again there. Otherwise start a new run.`}
                  </p>
                )}
                {state === "indeterminate" && !checkNotRun && (
                  <p className="break-normal">
                    {!agent && indeterminateReason === "snapshot_integrity"
                      ? gt`Nothing ran: the project snapshot failed its integrity check. The server owner should check the server’s checkout of this revision and the worker’s Git and free disk space. Retrying this step will not help. Start a new run.`
                      : !agent && indeterminateReason === "snapshot_too_large"
                        ? gt`Nothing ran: the project snapshot would check out more than 256 MiB. This check cannot pass as set up, so retrying or starting a new run will not help. The server owner should use a provisioned repository or shrink the tree.`
                        : !agent && indeterminateReason === "snapshot_missing"
                          ? gt`Nothing ran: the coordinator staged no snapshot for this job because its route does not send one, while the worker’s action expects one. The server owner can turn on Send this server’s snapshot of each revision for this check in Connections → Workers, or remove syncFrom from the worker’s manifest. Retrying this step will not help. Start a new run after that.`
                          : remoteUnknownText(gt)}
                  </p>
                )}
                {data.canCancel &&
                  (state === "running" || state === "queued") &&
                  (confirm === job.jobId ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="break-normal">
                        {build
                          ? gt`Cancel this build? The provider may still charge for work already started.`
                          : review
                            ? gt`Cancel this review? The provider may still charge for work already started.`
                            : gt`Cancel this check? Work already started may continue on the worker.`}
                      </p>
                      <Button size="compact" variant="outline" onClick={() => setConfirm(null)}>
                        {build ? gt`Keep build` : review ? gt`Keep review` : gt`Keep check`}
                      </Button>
                      <Button
                        size="compact"
                        variant="destructive"
                        onClick={() => request.current(job.jobId)}
                      >{gt`Confirm cancellation`}</Button>
                    </div>
                  ) : (
                    <Button
                      size="compact"
                      variant="outline"
                      disabled={!!cancelling}
                      onClick={() => setConfirm(job.jobId)}
                    >
                      {cancelling === job.jobId
                        ? gt`Cancelling…`
                        : build
                          ? gt`Cancel build`
                          : review
                            ? gt`Cancel review`
                            : gt`Cancel check`}
                    </Button>
                  ))}
              </li>
            );
          })}
        </ul>
      )}
      {(beforeJobId || next) && (
        <div className="flex flex-wrap gap-2">
          {beforeJobId && (
            <Button
              variant="outline"
              size="compact"
              disabled={!!cancelling}
              onClick={() => navigate(pages.slice(0, -1))}
            >{gt`Newer checks`}</Button>
          )}
          {next && (
            <Button
              variant="outline"
              size="compact"
              disabled={!!cancelling}
              onClick={() => navigate([...pages, next])}
            >{gt`Older checks`}</Button>
          )}
        </div>
      )}
      {data && (
        <details
          className="border-t border-border pt-3"
          onToggle={(event) => setShowHistory(event.currentTarget.open)}
        >
          <summary className="cursor-pointer font-medium">{gt`Job history`}</summary>
          {showHistory && (
            <History
              environmentId={environmentId}
              projectId={projectId}
              actorId={actorId}
              labels={labels}
            />
          )}
        </details>
      )}
    </div>
  );
}

type Events = ReturnType<typeof decodeEvents>["events"];
function History({
  environmentId,
  projectId,
  actorId,
  labels,
}: Scope & { labels: Record<typeof jobState.Type, string> }) {
  const gt = useGT();
  const [events, setEvents] = useState<Events>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [caughtUp, setCaughtUp] = useState(false);
  const request = useRef<() => void>(() => {});
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel authenticated history reads when the disclosure closes or its scope changes.
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    let after = 0;
    async function load() {
      if (pending || controller.signal.aborted) return;
      pending = true;
      setLoading(true);
      setFailed(false);
      try {
        const response = await fetchFactoryHttp(environmentId, "/api/factory/remote-checks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId, action: "events", after }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        });
        if (!response.ok) invalidResponse();
        const next = decodeEvents(await response.json());
        if (next.actorId !== actorId || next.projectId !== projectId) invalidResponse();
        let cursor = after;
        for (const event of next.events) {
          if (event.projectId !== projectId || event.cursor <= cursor) invalidResponse();
          cursor = event.cursor;
        }
        if (controller.signal.aborted) return;
        after = cursor;
        setEvents((previous) => [...previous, ...next.events].slice(-pageSize));
        setCaughtUp(next.events.length < pageSize);
      } catch {
        if (controller.signal.aborted) return;
        after = 0;
        setEvents([]);
        setFailed(true);
      }
      pending = false;
      if (!controller.signal.aborted) setLoading(false);
    }
    request.current = () => void load();
    request.current();
    return () => controller.abort();
  }, [environmentId, projectId, actorId]);
  return (
    <div className="mt-2 space-y-2">
      {failed ? (
        <p role="alert">{gt`Could not verify this project’s history. Try again.`}</p>
      ) : events.length ? (
        <>
          <p className="text-muted-foreground">{gt`Showing up to 100 transitions, oldest first.`}</p>
          <ol key={events[0]?.cursor} className="max-h-72 divide-y divide-border overflow-y-auto">
            {events.map((event) => (
              <li key={event.cursor} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2">
                <time
                  className="text-muted-foreground tabular-nums"
                  dateTime={new Date(event.atMs).toISOString()}
                >
                  {new Date(event.atMs).toLocaleString()}
                </time>
                <code className="min-w-0 flex-1 break-all">{event.jobId}</code>
                <span className="font-medium">
                  {event.state === "passed" ? gt`Worker finished` : labels[event.state]}
                </span>
              </li>
            ))}
          </ol>
        </>
      ) : (
        !loading && <p>{gt`No job transitions yet.`}</p>
      )}
      <Button size="compact" variant="outline" disabled={loading} onClick={() => request.current()}>
        {loading
          ? gt`Loading history…`
          : failed
            ? gt`Retry history`
            : caughtUp
              ? gt`Check for updates`
              : gt`Load next 100`}
      </Button>
    </div>
  );
}
