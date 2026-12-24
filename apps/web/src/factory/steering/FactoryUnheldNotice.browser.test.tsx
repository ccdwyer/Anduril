import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import type { SteeringDetectionGap } from "@t3tools/contracts/factorySteeringRpc";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import type { FactoryComposerSnapshot } from "./factoryComposerModel";
import { FactoryUnheldNotice } from "./FactoryUnheldNotice";

const environmentId = EnvironmentId.make("environment-local");
const viewed = ThreadId.make("thread-root");
const child = ThreadId.make("thread-ios");

const snapshot = (lists: Partial<FactoryComposerSnapshot>): FactoryComposerSnapshot => ({
  active: false,
  intentRevision: FactoryIntentRevision.make(0),
  controlMode: "open",
  controlReason: null,
  controlSetAtMs: null,
  liftIncomplete: null,
  unconfirmedContinuations: null,
  targets: [],
  rootNotRunning: false,
  records: [],
  unheldSends: [],
  unrecordedAgentMessages: [],
  detectionGaps: [],
  stopHolds: [],
  failedStops: [],
  ...lists,
});

const notice = (lists: Partial<FactoryComposerSnapshot>) => (
  <FactoryUnheldNotice
    snapshot={snapshot(lists)}
    environmentId={environmentId}
    viewedThreadId={viewed}
    formatServerDateTime={(ms) => `t${ms}`}
  />
);

const gap = (gap: Partial<SteeringDetectionGap>): SteeringDetectionGap => ({
  cause: "pruned",
  threadId: null,
  startMs: 10,
  endMs: 20,
  detectedAtMs: 30,
  ...gap,
});

// Q10 (Fable, 15:52 and 17:17 UTC): the PM sees what reached the request outside steering, and
// the periods the check could not see, as approximate and as a limit of the check.
it("lists unheld messages and the periods the check could not see", async () => {
  await using screen = await render(
    notice({
      unheldSends: [
        { threadId: viewed, messageId: MessageId.make("message:1"), atMs: 1 },
        { threadId: child, messageId: MessageId.make("message:2"), atMs: 2 },
      ],
      unrecordedAgentMessages: [
        { threadId: child, messageId: MessageId.make("message:3"), atMs: 3 },
      ],
      detectionGaps: [
        gap({}),
        gap({ cause: "thread-deleted", threadId: child, startMs: null, endMs: 40 }),
      ],
    }),
  );
  const region = screen.getByRole("region", { name: "Outside steering" });
  await expect.element(region).toBeVisible();
  const text = region.element().textContent;
  expect(text).toContain("2 messages went in without a receipt or hold");
  expect(text).toContain("t1, in this thread");
  expect(text).toContain("1 agent message has no send on record");
  expect(text).toContain("The check could not see 2 periods");
  expect(text).toContain("Times are approximate, to within a few seconds.");
  expect(text).toContain("About t10 to t20, across the factory");
  expect(text).toContain("Until about t40, in a deleted thread of this request");
  // Messages in another thread link to it; the deleted thread has nothing to link to.
  const links = region.getByRole("link", { name: "Open that thread" }).all();
  expect(links).toHaveLength(2);
  expect(links[0]?.element().getAttribute("href")).toBe(`/${environmentId}/${child}`);
});

it("shows nothing while every list is empty", async () => {
  await using screen = await render(notice({}));
  await expect
    .element(screen.getByRole("region", { name: "Outside steering" }))
    .not.toBeInTheDocument();
});

// Sol U1: a gap shorter than a minute must not read "10:42 to 10:42", and a permanent entry keeps
// its date.
it("shows the date and seconds of each gap", async () => {
  const at = (seconds: number) => new Date(2026, 11, 6, 10, 42, seconds).getTime();
  await using screen = await render(
    <FactoryUnheldNotice
      snapshot={snapshot({ detectionGaps: [gap({ startMs: at(5), endMs: at(50) })] })}
      environmentId={environmentId}
      viewedThreadId={viewed}
      formatServerDateTime={(ms) =>
        formatDateTimeTimestamp(new Date(ms).toISOString(), "24-hour", true)
      }
    />,
  );
  const region = screen.getByRole("region", { name: "Outside steering" });
  await expect.element(region).toBeVisible();
  const text = region.element().textContent;
  expect(text).toContain("10:42:05");
  expect(text).toContain("10:42:50");
  expect(text).toContain("2026");
});
