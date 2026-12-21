import { requestProgressText } from "@t3tools/shared/factoryInbox";
import type { RequestProgress } from "@t3tools/shared/factoryBoardStatus";
import { formatRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import type { FactoryActivityView } from "@t3tools/shared/factoryActivity";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { useLiveRegion } from "../../hooks/useLiveRegion";
import {
  formatDateTimeTimestamp,
  formatElapsedDurationLabel,
  formatShortTimestamp,
} from "../../timestampFormat";
import { activityPanelView } from "./activityView";

const RECENT_SHOWN = 5;

type Translate = ReturnType<typeof useGT>;
type Messages = ReturnType<typeof useMessages>;

function progressLabel(
  progress: RequestProgress | undefined,
  state: FactoryActivityView["state"] | undefined,
  gt: Translate,
) {
  const text = requestProgressText(progress, gt);
  if (text) return text;
  switch (progress) {
    case "merged":
      return gt`Merged`;
    case "pullRequest":
      return gt`Pull request open`;
    case "startFailed":
      return gt`Failed to start`;
    case "rebuild":
      return gt`Build failed. Rebuild this ticket.`;
    case "checking":
      return gt`Checking build`;
    case "queued":
      return gt`Queued`;
    case "building":
      return state === undefined || state === "idle" ? gt`Building` : null;
    case "unconfirmed":
      return gt`Remote outcome unconfirmed`;
    case "stopped":
      return gt`Build stopped`;
    case "blocked":
      return state === "idle" || state === "needs_you" ? gt`Build stopped` : null;
    case "waiting":
      return gt`Waiting for review`;
    case "finished":
      return state === "needs_you" || state === "idle"
        ? gt`See the request for its outcome.`
        : null;
    default:
      return null;
  }
}

export interface FactoryActivityPanelViewProps {
  readonly notice?: string | null | undefined;
  readonly progress?: RequestProgress | undefined;
  readonly data: FactoryActivityClientState | null;
  readonly now: number;
  readonly offline?: boolean;
  readonly failed?: boolean;
  readonly retrying?: boolean;
  /** The server refused the stream: never had access, or lost it after seeing activity. */
  readonly refused?: boolean;
  readonly onRetry?: () => void;
  readonly timestampFormat?: TimestampFormat;
  /** Open decisions behind "Needs you" that the viewer cannot make, and who makes them. */
  readonly decidedBy?: {
    readonly keys: readonly string[];
    readonly describe: (detail: string) => string;
    /** The viewer is also allowed to make the decision shown. */
    readonly alsoYou?: boolean;
  };
}

/**
 * Pure presentation body of `FactoryActivityPanel` (B1-5). Renders the PM-visible activity state
 * from a `FactoryActivityClientState` and a coordinator-aligned clock `now` with zero network or
 * connection side effects, so both live `ChatView` and deterministic walkthrough harnesses mount
 * the exact same panel implementation.
 */
export function FactoryActivityPanelView({
  data,
  now,
  offline = false,
  failed = false,
  retrying = false,
  refused = false,
  onRetry,
  timestampFormat = "locale",
  decidedBy,
  notice,
  progress,
}: FactoryActivityPanelViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const { regionRef, announce, clear } = useLiveRegion();
  // The frame held at disconnect stays frozen until a newer one arrives. The marker is set once
  // per disconnect, because the reconnect snapshot can land before the phase reads connected.
  const [heldFrame, setHeldFrame] = useState<FactoryActivityClientState | null>(null);
  const disconnected = offline || failed;
  if (disconnected && heldFrame === null && data !== null) setHeldFrame(data);
  if (!disconnected && heldFrame !== null && data !== heldFrame) setHeldFrame(null);
  const frozen = disconnected || (data !== null && data === heldFrame);
  const connectionLine = offline
    ? gt`You are offline`
    : refused
      ? data === null
        ? gt`You do not have access to this request`
        : gt`You no longer have access to this request`
      : failed && !retrying
        ? gt`Live updates unavailable`
        : frozen
          ? gt`Waiting for a fresh update`
          : null;
  const full =
    data === null || data.projection.cursor === 0 ? null : activityPanelView(data, now, frozen);
  const theirs = decidedBy?.keys.filter((key) => data?.projection.needsYou[key] !== undefined);
  const view =
    data && full?.state === "needs_you" && theirs?.length
      ? activityPanelView(
          {
            ...data,
            projection: {
              ...data.projection,
              needsYou: Object.fromEntries(
                Object.entries(data.projection.needsYou).filter(([key]) => !theirs.includes(key)),
              ),
            },
          },
          now,
          frozen,
        )
      : full;
  const elsewhere =
    decidedBy && theirs?.[0] && full?.state === "needs_you" && view?.state !== "needs_you"
      ? decidedBy.describe(data?.projection.needsYou[theirs[0]] ?? "")
      : null;
  const outcome =
    notice ?? (view?.controlMode === "freeze" ? null : progressLabel(progress, view?.state, gt));
  const stateText = (shown: FactoryActivityView) => outcome ?? elsewhere ?? stateLabel(shown, gt);
  const nextText = (shown: FactoryActivityView) =>
    elsewhere
      ? decidedBy?.alsoYou
        ? gt`Next: you can also decide`
        : gt`Next: nothing is needed from you`
      : nextActorLabel(shown, gt);
  const modeLine =
    view?.controlMode === "freeze"
      ? gt`Factory frozen. After a restart, a running build may start another paid turn.`
      : view?.controlMode === "drain"
        ? gt`Factory draining: no new requests start`
        : null;
  // A worker can be building before it emits its first activity.
  const initialStatus = view === null && !connectionLine ? outcome : null;
  const visible = view !== null || (failed && !offline) || !!initialStatus;
  const spoken = !visible
    ? null
    : (connectionLine ??
      (view === null
        ? initialStatus
        : [
            modeLine,
            stateText(view),
            outcome ? null : nextText(view),
            view.stopFailures?.length ? gt`Stop failed. Check the runner before retrying.` : null,
            view.corrections?.some((item) => item.phase === "waiting_on_tool")
              ? gt`Correction waiting for a tool`
              : null,
            view.corrections?.some((item) => item.phase === "delivered")
              ? gt`Correction delivered, not yet acted on`
              : null,
          ]
            .filter((part) => part !== null)
            .join(". ")));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the state to the aria-live region after commit
  useEffect(() => {
    if (spoken !== null) announce(spoken);
    return clear;
  }, [spoken, announce, clear]);

  const waitDuration =
    view !== null && view.waitingForMs !== undefined && view.state !== "contact_lost"
      ? formatWaitDuration(view.waitingForMs, messages)
      : null;

  return (
    <>
      {/* Mounted before any activity, and no role="status": Orca 50 drops its updates in Chromium. */}
      <div ref={regionRef} aria-live="polite" aria-atomic="true" className="sr-only" />
      {!visible ? null : (
        <section
          // R3 (Fable, 16:59 UTC): the highest event sequence this render shows, for the display
          // latency harness. A number only.
          data-factory-rendered-seq={data?.projection.cursor}
          data-testid="factory-activity-panel"
          aria-label={gt`Live progress`}
          className="mb-2 rounded-lg border border-border bg-background p-3 text-xs wrap-anywhere"
        >
          {connectionLine === null ? null : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-foreground">{connectionLine}</p>
              {!offline && !refused && onRetry !== undefined ? (
                <Button
                  type="button"
                  variant="outline"
                  size="compact"
                  disabled={retrying}
                  onClick={onRetry}
                >
                  <T>Retry live updates</T>
                </Button>
              ) : null}
            </div>
          )}
          {initialStatus && (
            <p data-testid="factory-activity-state" className="font-medium">
              {initialStatus}
            </p>
          )}
          {view === null || data === null ? null : frozen ? (
            <>
              <p className="mt-2 text-muted-foreground">
                {gt`Last update received ${{ time: formatDateTimeTimestamp(new Date(data.receivedAt).toISOString(), timestampFormat) }}`}
              </p>
              {view.lastAction === undefined ? null : (
                <p className="mt-1 font-medium">{gt`Last recorded action: ${{ label: view.lastAction }}`}</p>
              )}
            </>
          ) : (
            <>
              {modeLine === null ? null : (
                <p className="mb-2 font-medium text-warning">{modeLine}</p>
              )}
              <p data-testid="factory-activity-state" className="font-medium">
                {stateText(view)}
                {outcome || waitDuration === null ? null : (
                  <span className="font-normal text-muted-foreground">
                    {" ("}
                    <span data-testid="factory-activity-wait-duration">{waitDuration}</span>
                    {")"}
                  </span>
                )}
              </p>
              {!outcome && <CheckInGap view={view} now={now} />}
              {!outcome && (
                <NextActorCue view={view} label={nextText(view)} quiet={elsewhere !== null} />
              )}
              <Corrections view={view} now={now} />
              <StopFailures view={view} />
              {!outcome && (
                <LastAction
                  view={view}
                  serverOffsetMs={data.serverOffsetMs}
                  timestampFormat={timestampFormat}
                />
              )}
            </>
          )}
          {view !== null && data !== null ? <RecentActions data={data} /> : null}
        </section>
      )}
    </>
  );
}

function formatWaitDuration(waitingForMs: number, messages: Messages): string {
  const wholeSecondsMs = Math.max(1_000, Math.floor(Math.max(0, waitingForMs) / 1_000) * 1_000);
  return formatDuration(wholeSecondsMs, messages);
}

function stateLabel(view: FactoryActivityView, gt: Translate): string {
  const detail = view.detail ?? "";
  switch (view.state) {
    case "working":
      return gt`Working`;
    case "waiting_on":
      return gt`Waiting on ${{ detail }}`;
    case "waiting_unknown":
      return gt`No recent action reported`;
    case "longer_than_usual":
      return detail === ""
        ? gt`Longer than usual without a reported action`
        : gt`Longer than usual: waiting on ${{ detail }}`;
    case "appears_stuck":
      return gt`Appears stuck: ${{ detail }}`;
    case "contact_lost":
      return detail === "" ? gt`Contact lost` : gt`Contact lost: waiting on ${{ detail }}`;
    case "needs_you":
      return gt`Needs you: ${{ detail }}`;
    case "blocked":
      return gt`Blocked: ${{ detail }}`;
    case "idle":
      return gt`Idle · No active turn or wait reported`;
    case "paused":
      return gt`Paused: the factory is frozen`;
  }
}

function nextActorLabel(view: FactoryActivityView, gt: Translate): string {
  if (view.state === "paused") return gt`Next: wait for an operator to resume the factory`;
  if (view.state === "needs_you") return gt`Next: review the pending request and respond`;
  if (view.state === "blocked") return gt`Next: resolve the blocker or ask an operator for help`;
  if (view.state === "appears_stuck")
    return gt`Next: check the latest output before stopping or escalating`;
  switch (view.nextActor) {
    case "pm_or_operator":
      return gt`Next: PM/operator, intervene (check runner, stop, or escalate)`;
    case "builder":
      return gt`Next: builder, no intervention needed`;
    case "none":
      return gt`Check the request for its outcome`;
  }
}

/** R17 G3: makes clear at a glance who acts next and whether PM/operator intervention is needed. */
function NextActorCue({
  view,
  label,
  quiet,
}: {
  readonly view: FactoryActivityView;
  readonly label: string;
  readonly quiet: boolean;
}) {
  return (
    <p
      data-testid="factory-activity-next-actor"
      className={
        view.interventionNeeded && !quiet
          ? "mt-1 font-medium text-warning"
          : "mt-1 text-muted-foreground"
      }
    >
      {label}
    </p>
  );
}

/** Counts up in seconds from the 30 s stale threshold (plan 3.2). */
function CheckInGap({ view, now }: { readonly view: FactoryActivityView; readonly now: number }) {
  const gt = useGT();
  const messages = useMessages();
  if (view.state !== "contact_lost" || view.sinceCheckInMs === undefined) return null;
  const lastCheckIn = new Date(now - view.sinceCheckInMs).toISOString();
  const duration = formatElapsedDurationLabel(lastCheckIn, now, messages);
  return (
    <p data-testid="factory-activity-checkin-gap" className="mt-1 text-muted-foreground">
      {gt`No check-in for ${{ duration }}`}
    </p>
  );
}

/** Fable Q4 condition 3: a handed-off correction shows with its age until its verdict. */
function Corrections({ view, now }: { readonly view: FactoryActivityView; readonly now: number }) {
  const gt = useGT();
  const messages = useMessages();
  if (view.corrections === undefined) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-muted-foreground">
      {view.corrections.map((correction) => {
        const since = new Date(now - correction.ageMs).toISOString();
        const age = formatElapsedDurationLabel(since, now, messages);
        const label = correction.label;
        return (
          <li key={correction.commandId}>
            {correction.phase === "waiting_on_tool"
              ? gt`Correction waiting: delivers after ${{ label }}, ${{ age }}`
              : gt`Correction delivered, not yet acted on, ${{ age }}`}
          </li>
        );
      })}
    </ul>
  );
}

/** Fable 04:19 UTC: a failed Stop is a notice on the step, shown until Steering clears it. */
function StopFailures({ view }: { readonly view: FactoryActivityView }) {
  if (view.stopFailures === undefined) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-warning">
      {view.stopFailures.map((failure) => (
        <li key={failure.commandId}>{failure.label}</li>
      ))}
    </ul>
  );
}

function LastAction({
  view,
  serverOffsetMs,
  timestampFormat,
}: {
  readonly view: FactoryActivityView;
  readonly serverOffsetMs: number;
  readonly timestampFormat: TimestampFormat;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (view.lastAction === undefined) return null;
  const label = view.lastAction;
  const age = view.actionAgeMs;
  let text: string;
  if (age !== undefined && age !== "unknown") {
    const elapsed = formatRelativeElapsed(age, messages).label;
    text = gt`Last action: ${{ label }}, ${{ elapsed }}`;
  } else if (view.actionReceivedAt === undefined) {
    text = gt`Last action: ${{ label }}, age unknown`;
  } else {
    // Receive time is shown as a time, never as the action's age (plan 3.2).
    const received = formatShortTimestamp(
      new Date(view.actionReceivedAt - serverOffsetMs).toISOString(),
      timestampFormat,
    );
    text = gt`Last action: ${{ label }}, age unknown (received ${{ received }})`;
  }
  return (
    <p data-testid="factory-activity-last-action" className="mt-1 text-muted-foreground">
      {text}
    </p>
  );
}

function RecentActions({ data }: { readonly data: FactoryActivityClientState }) {
  const gt = useGT();
  const recent = data.projection.recentActions.slice(-RECENT_SHOWN).toReversed();
  if (recent.length === 0) return null;
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-muted-foreground">
        <T>Recent activity</T>
      </summary>
      <ol className="mt-1 space-y-0.5">
        {recent.map((entry) => (
          <li key={entry.seq}>
            {entry.label === "Decision needed" ? gt`Review requested` : entry.label}
          </li>
        ))}
      </ol>
    </details>
  );
}
