import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { EnvironmentId, FactoryRequestId } from "@t3tools/contracts";
import type { FactoryActivityView } from "@t3tools/shared/factoryActivity";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useLiveRegion } from "../../hooks/useLiveRegion";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import {
  formatElapsedDurationLabel,
  formatRelativeElapsed,
  formatShortTimestamp,
} from "../../timestampFormat";
import { activityPanelView } from "./activityView";
import { factoryActivityEnvironment } from "./state";

const RECENT_SHOWN = 5;

type Translate = ReturnType<typeof useGT>;

/**
 * B1-5: what one request's builder is doing, for the PM. It shows nothing until the request has
 * factory activity. While this browser is offline it keeps the last state it received and says so,
 * so a dropped connection never reads as the runner losing contact.
 */
export function FactoryActivityPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
}) {
  const { data } = useEnvironmentQuery<FactoryActivityClientState, unknown>(
    factoryActivityEnvironment.activity({
      environmentId: props.environmentId,
      input: { requestId: props.requestId },
    }),
  );
  const { presentation } = useEnvironmentPresentation(props.environmentId);
  const now = useNowSecond();
  const gt = useGT();
  const { regionRef, announce } = useLiveRegion();
  const offline = presentation?.connection.phase !== "connected";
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
      : [offline ? gt`You are offline` : null, modeLine, stateLabel(view, gt)]
          .filter((part) => part !== null)
          .join(". ");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the state to the aria-live region after commit
  useEffect(() => {
    if (spoken !== null) announce(spoken);
  }, [spoken, announce]);

  return (
    <>
      {/* Mounted before any activity, and no role="status": Orca 50 drops its updates in Chromium. */}
      <div ref={regionRef} aria-live="polite" className="sr-only" />
      {data === null || view === null ? null : (
        <section
          // R3 (Fable, 16:59 UTC): the highest event sequence this render shows, for the display
          // latency harness. A number only.
          data-factory-rendered-seq={data.projection.cursor}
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
          <p className="font-medium">{stateLabel(view, gt)}</p>
          <CheckInGap view={view} now={now} />
          <Corrections view={view} now={now} />
          <StopFailures view={view} />
          <LastAction view={view} serverOffsetMs={data.serverOffsetMs} />
          <RecentActions data={data} />
        </section>
      )}
    </>
  );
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
      return gt`Contact lost`;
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

/** Counts up in seconds from the 30 s stale threshold (plan 3.2). */
function CheckInGap({ view, now }: { readonly view: FactoryActivityView; readonly now: number }) {
  const gt = useGT();
  const messages = useMessages();
  if (view.state !== "contact_lost" || view.sinceCheckInMs === undefined) return null;
  const lastCheckIn = new Date(now - view.sinceCheckInMs).toISOString();
  const duration = formatElapsedDurationLabel(lastCheckIn, now, messages);
  return <p className="mt-1 text-muted-foreground">{gt`No check-in for ${{ duration }}`}</p>;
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
}: {
  readonly view: FactoryActivityView;
  readonly serverOffsetMs: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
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
  return <p className="mt-1 text-muted-foreground">{text}</p>;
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
