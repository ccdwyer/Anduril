import { EnvironmentId, FactoryIntentRevision, FactoryRequestId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { useFactoryComposerConnection } from "./useFactoryComposerConnection";

// Both queries answer with `answer.data`: null for a composer state that never answers (each
// activity frame rerenders with a fresh pending fetch), or one object read as both answers.
const answer = vi.hoisted(() => ({ data: null as unknown }));
vi.mock(import("../../state/query"), () => ({
  useEnvironmentQuery: (() => ({
    data: answer.data,
    failure: null,
    error: null,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), () => ({
  useClientSettings: (() => "locale") as never,
}));

const input = {
  environmentId: EnvironmentId.make("environment-local"),
  requestId: FactoryRequestId.make("request-w6"),
};

function Probe(props: { readonly frame: number }) {
  const connection = useFactoryComposerConnection(input);
  return (
    <output data-frame={props.frame}>
      {connection === null ? "stock" : connection === "checking" ? "checking" : "factory"}
    </output>
  );
}

// Sol W6: activity frames refetch the composer state but never restart the first-answer
// deadline, so a server that keeps sending activity but never answers hands the stock composer
// back on time.
it("hands back the stock composer at the deadline while activity keeps arriving", async () => {
  answer.data = null;
  using _timers = fakeTimers();
  await using screen = await render(<Probe frame={0} />);
  const status = () => (screen.container.querySelector("output") as HTMLElement).textContent;
  expect(status()).toBe("checking");

  for (let frame = 1; frame <= 4; frame++) {
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await screen.rerender(<Probe frame={frame} />);
  }
  expect(status()).toBe("checking");

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  await screen.rerender(<Probe frame={5} />);
  expect(status()).toBe("stock");
});

// Sol U4: entries outside steering show the server's recorded time, however far the measured
// clock offset is from zero.
it("formats outside-steering times as the server recorded them", async () => {
  const at = Date.UTC(2026, 11, 6, 10, 42, 5);
  answer.data = {
    active: false,
    author: null,
    intentRevision: FactoryIntentRevision.make(0),
    controlMode: "open",
    targets: [],
    receipts: [],
    unheldSends: [],
    unrecordedAgentMessages: [],
    detectionGaps: [],
    serverOffsetMs: 3_600_000,
  };
  function Times() {
    const connection = useFactoryComposerConnection(input);
    return (
      <output>
        {connection !== null && connection !== "checking"
          ? connection.formatServerDateTime(at)
          : null}
      </output>
    );
  }
  await using screen = await render(<Times />);
  const output = screen.container.querySelector("output") as HTMLElement;
  expect(output.textContent).toBe(
    formatDateTimeTimestamp(new Date(at).toISOString(), "locale", true),
  );
});
