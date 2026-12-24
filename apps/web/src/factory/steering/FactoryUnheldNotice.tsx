import { Link } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  SteeringDetectionGap,
  SteeringUnheldMessage,
} from "@t3tools/contracts/factorySteeringRpc";
import { part, plural, useGT } from "gt-react";

import type { FactoryComposerSnapshot } from "./factoryComposerModel";

type Translate = ReturnType<typeof useGT>;

/**
 * Q10 (Fable, 15:52 and 17:17 UTC): the PM sees every message that reached the request with no
 * receipt or hold, and every period the check could not see. A message voids the request's scored
 * trials; a gap voids the trials it overlaps, of its request or, with no thread, of every request.
 * So the notice shows whether or not a run is active and cannot be dismissed.
 */
export function FactoryUnheldNotice(props: {
  readonly snapshot: FactoryComposerSnapshot;
  readonly environmentId: EnvironmentId;
  readonly viewedThreadId: ThreadId;
  readonly formatServerDateTime: (serverMs: number) => string;
}) {
  const gt = useGT();
  const { unheldSends, unrecordedAgentMessages, detectionGaps } = props.snapshot;
  if (unheldSends.length + unrecordedAgentMessages.length + detectionGaps.length === 0) {
    return null;
  }
  const unheldCount = unheldSends.length;
  const agentCount = unrecordedAgentMessages.length;
  const gapCount = detectionGaps.length;
  return (
    <section
      aria-label={gt`Outside steering`}
      className="mb-2 space-y-2 rounded-md border border-warning/32 bg-warning-surface px-3 py-2 text-xs text-warning-foreground wrap-anywhere"
    >
      {unheldCount > 0 ? (
        <div>
          <p className="font-medium">
            {gt`${plural(
              { unheldCount },
              {
                one: part`${{ unheldCount }} message went in without a receipt or hold`,
                other: part`${{ unheldCount }} messages went in without a receipt or hold`,
              },
            )}`}
          </p>
          <MessageList {...props} messages={unheldSends} />
        </div>
      ) : null}
      {agentCount > 0 ? (
        <div>
          <p className="font-medium">
            {gt`${plural(
              { agentCount },
              {
                one: part`${{ agentCount }} agent message has no send on record`,
                other: part`${{ agentCount }} agent messages have no send on record`,
              },
            )}`}
          </p>
          <MessageList {...props} messages={unrecordedAgentMessages} />
        </div>
      ) : null}
      {gapCount > 0 ? (
        <div>
          <p className="font-medium">
            {gt`${plural(
              { gapCount },
              {
                one: part`The check could not see ${{ gapCount }} period`,
                other: part`The check could not see ${{ gapCount }} periods`,
              },
            )}`}
          </p>
          <p>
            {gt`Times are approximate, to within a few seconds. This is a limit of the check, not a fault in the run.`}
          </p>
          <ul className="max-h-[20vh] list-disc overflow-y-auto ps-4">
            {detectionGaps.map((gap, index) => (
              // Gaps carry no id; the server sends them in the order it found them.
              // oxlint-disable-next-line react/no-array-index-key -- append-only, never reordered
              <li key={index}>{gapText(gap, props.formatServerDateTime, gt)}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function MessageList(props: {
  readonly messages: ReadonlyArray<SteeringUnheldMessage>;
  readonly environmentId: EnvironmentId;
  readonly viewedThreadId: ThreadId;
  readonly formatServerDateTime: (serverMs: number) => string;
}) {
  const gt = useGT();
  return (
    <ul className="max-h-[20vh] list-disc overflow-y-auto ps-4">
      {props.messages.map((message) => {
        const time = props.formatServerDateTime(message.atMs);
        return (
          <li key={message.messageId}>
            {message.threadId === props.viewedThreadId ? (
              gt`${{ time }}, in this thread`
            ) : (
              <>
                {gt`${{ time }}, in another thread of this request:`}{" "}
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId: props.environmentId, threadId: message.threadId }}
                  className="underline underline-offset-2"
                >
                  {gt`Open that thread`}
                </Link>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A null start means from the start of the factory's records; a deleted thread is not linked. */
function gapText(
  gap: SteeringDetectionGap,
  formatServerDateTime: (serverMs: number) => string,
  gt: Translate,
): string {
  const end = formatServerDateTime(gap.endMs);
  if (gap.startMs === null) {
    return gap.threadId === null
      ? gt`Until about ${{ end }}, across the factory`
      : gt`Until about ${{ end }}, in a deleted thread of this request`;
  }
  const start = formatServerDateTime(gap.startMs);
  return gap.threadId === null
    ? gt`About ${{ start }} to ${{ end }}, across the factory`
    : gt`About ${{ start }} to ${{ end }}, in a deleted thread of this request`;
}
