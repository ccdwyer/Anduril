import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import type { FactoryActivityView } from "@t3tools/shared/factoryActivity";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useLiveRegion } from "../../hooks/useLiveRegion";
import {
  formatElapsedDurationLabel,
  formatRelativeElapsed,
  formatShortTimestamp,
} from "../../timestampFormat";
import { activityPanelView } from "./activityView";

const RECENT_SHOWN = 5;

type Translate = ReturnType<typeof useGT>;
type Messages = ReturnType<typeof useMessages>;

export interface FactoryActivityPanelViewProps {
  readonly data: FactoryActivityClientState | null;
  readonly now: number;
  readonly offline?: boolean;
  readonly timestampFormat?: TimestampFormat;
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
  timestampFormat = "locale",
}: FactoryActivityPanelViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const { regionRef, announce } = useLiveRegion();
  // The frame held at disconnect stays frozen until a newer one arrives. The marker is set once
  // per disconnect, because the reconnect snapshot can land before the phase reads connected.
  const [heldFrameAt, setHeldFrameAt] = useState<number | null>(null);
  if (data !== null) {
    if (offline && heldFrameAt === null) setHeldFrameAt(data.receivedAt);
    if (!offline && heldFrameAt !== null && data.receivedAt !== heldFrameAt) setHeldFrameAt(null);
  }
  const frozen = offline || (data !== null && data.receivedAt === heldFrameAt);
  const view =
    data === null || data.projection.cursor === 0 ? null : activityPanelView(data, now, frozen);
  const modeLine =
    view?.controlMode === "freeze"
      ? gt`Factory frozen: no new work starts`
      : view?.controlMode === "drain"
        ? gt`Factory draining: no new requests start`
        : null;
  // Spoken text carries no durations, so it changes only with the state, mode or connection.
  const spoken =
    view === null
      ? null
      : [
          offline ? gt`You are offline` : null,
          modeLine,
          stateLabel(view, gt),
          nextActorLabel(view, gt),
        ]
          .filter((part) => part !== null)
          .join(". ");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the state to the aria-live region after commit
  useEffect(() => {
    if (spoken !== null) announce(spoken);
  }, [spoken, announce]);

  const waitDuration =
    view !== null && view.waitingForMs !== undefined && view.state !== "contact_lost"
      ? formatWaitDuration(view.waitingForMs, messages)
      : null;

  return (
    <>
      {/* Mounted before any activity, and no role="status": Orca 50 drops its updates in Chromium. */}
      <div ref={regionRef} aria-live="polite" className="sr-only" />
      {data === null || view === null ? null : (
        <section
          // R3 (Fable, 16:59 UTC): the highest event sequence this render shows, for the display
          // latency harness. A number only.
          data-factory-rendered-seq={data.projection.cursor}
          data-testid="factory-activity-panel"
          aria-label={gt`Live progress`}
          className="mb-2 rounded-lg border border-border bg-background p-3 text-xs"
        >
          {offline ? (
            <p className="mb-2 font-medium text-warning">
              {gt`You are offline`}{" "}
              <span className="font-normal text-muted-foreground">
                <T>Showing the last update received before the connection dropped.</T>
              </span>
            </p>
          ) : null}
          {modeLine === null ? null : <p className="mb-2 font-medium text-warning">{modeLine}</p>}
          <p data-testid="factory-activity-state" className="font-medium">
            {stateLabel(view, gt)}
            {waitDuration === null ? null : (
              <span className="font-normal text-muted-foreground">
                {" ("}
                <span data-testid="factory-activity-wait-duration">{waitDuration}</span>
                {")"}
              </span>
            )}
          </p>
          <CheckInGap view={view} now={now} />
          <NextActorCue view={view} />
          <Corrections view={view} now={now} />
          <StopFailures view={view} />
          <LastAction
            view={view}
            serverOffsetMs={data.serverOffsetMs}
            timestampFormat={timestampFormat}
          />
          <RecentActions data={data} />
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
      return gt`Waiting, reason unknown`;
    case "longer_than_usual":
      return detail === ""
        ? gt`Longer than usual`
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
      return gt`Idle`;
    case "paused":
      return gt`Paused: the factory is frozen`;
  }
}

function nextActorLabel(view: FactoryActivityView, gt: Translate): string {
  switch (view.nextActor) {
    case "pm_or_operator":
      return gt`Next: PM/operator, intervene (check runner, stop, or escalate)`;
    case "builder":
      return gt`Next: builder, no intervention needed`;
    case "none":
      return gt`Next: none, no intervention needed`;
  }
}

/** R17 G3: makes clear at a glance who acts next and whether PM/operator intervention is needed. */
function NextActorCue({ view }: { readonly view: FactoryActivityView }) {
  const gt = useGT();
  return (
    <p
      data-testid="factory-activity-next-actor"
      className={
        view.interventionNeeded ? "mt-1 font-medium text-warning" : "mt-1 text-muted-foreground"
      }
    >
      {nextActorLabel(view, gt)}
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
  const recent = data.projection.recentActions.slice(-RECENT_SHOWN).toReversed();
  if (recent.length === 0) return null;
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-muted-foreground">
        <T>Recent activity</T>
      </summary>
      <ol className="mt-1 space-y-0.5">
        {recent.map((entry) => (
          <li key={entry.seq}>{entry.label}</li>
        ))}
      </ol>
    </details>
  );
}
