import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, FactoryRequestId } from "@t3tools/contracts/factory";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { useFactoryComposerConnection } from "./useFactoryComposerConnection";

// Both queries answer with `answer.data`: null for a composer state that never answers (each
// activity frame rerenders with a fresh pending fetch), or one object read as both answers.
const answer = vi.hoisted(() => ({
  data: null as unknown,
  failures: new Map<string, unknown>(),
  refresh: () => {},
}));
vi.mock(import("./steeringRpc"), async (original) => ({
  ...(await original()),
  factorySteeringEnvironment: {
    composerState: ({ input }: { input: { requestId: string } }) => input.requestId,
  } as never,
}));
vi.mock(import("../../state/query"), () => ({
  useEnvironmentQuery: ((key: string) => ({
    data: key === null ? null : answer.data,
    failure: answer.failures.get(key) ?? null,
    isSuccess: key !== null && !answer.failures.has(key),
    error: null,
    refresh: answer.refresh,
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

it.each(["viewed", "parent"] as const)(
  "hides cached steering after the %s request loses access and restores it on a fresh grant",
  async (scope) => {
    const parent = FactoryRequestId.make("parent");
    const key = scope === "viewed" ? input.requestId : parent;
    answer.data = {
      requestId: parent,
      active: true,
      author: "alice",
      targets: [],
      receipts: [],
      liftIncomplete: null,
      unconfirmedContinuations: null,
    };
    await using screen = await render(<Probe frame={0} />);
    const status = () => screen.container.querySelector("output")?.textContent;
    expect(status()).toBe("factory");
    try {
      answer.failures.set(key, { _tag: "FactorySteeringStateError", message: "Store unavailable" });
      await screen.rerender(<Probe frame={1} />);
      expect(status()).toBe("factory");
      answer.failures.set(
        key,
        scope === "viewed"
          ? { _tag: "FactorySteeringStateError", message: "not_permitted: request access revoked" }
          : { _tag: "EnvironmentAuthorizationError" },
      );
      await screen.rerender(<Probe frame={2} />);
      expect(status()).toBe("stock");
      answer.failures.set(key, { _tag: "EnvironmentRpcUnavailableError" });
      await screen.rerender(<Probe key="reopened" frame={3} />);
      expect(status()).toBe("stock");
      answer.failures.clear();
      await screen.rerender(<Probe frame={4} />);
      expect(status()).toBe("factory");
      answer.failures.set(key, { _tag: "EnvironmentRpcUnavailableError" });
      await screen.rerender(<Probe frame={5} />);
      expect(status()).toBe("factory");
    } finally {
      answer.failures.clear();
    }
  },
);

// Sol W6: activity frames refetch the composer state but never restart the first-answer
// deadline, so a server that keeps sending activity but never answers hands the stock composer
// back on time.
it("hands back the stock composer at the deadline while activity keeps arriving", async () => {
  answer.data = null;
  answer.refresh = () => {};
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
  answer.refresh = () => {};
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

// Sol S2: finishing a lift appends no factory event, so the state is polled while one is owed,
// and no longer once it clears.
it("refetches the state while a freeze lift is unfinished", async () => {
  const refresh = vi.fn();
  answer.refresh = refresh;
  const state = (liftIncomplete: unknown) => ({
    active: false,
    author: null,
    intentRevision: FactoryIntentRevision.make(0),
    controlMode: "open",
    controlReason: null,
    controlSetAtMs: null,
    liftIncomplete,
    unconfirmedContinuations: null,
    targets: [],
    receipts: [],
    unheldSends: [],
    unrecordedAgentMessages: [],
    detectionGaps: [],
    stopHolds: [],
    failedStops: [],
  });
  answer.data = state({ sends: 0, continuations: 0 });
  using _timers = fakeTimers();
  await using screen = await render(<Probe frame={0} />);
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(refresh).toHaveBeenCalledTimes(2);

  answer.data = state(null);
  await screen.rerender(<Probe frame={1} />);
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(refresh).toHaveBeenCalledTimes(2);
});
