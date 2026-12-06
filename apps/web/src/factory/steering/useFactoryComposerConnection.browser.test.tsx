import { EnvironmentId, FactoryRequestId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { useFactoryComposerConnection } from "./useFactoryComposerConnection";

// The composer state never answers; each activity frame rerenders with a fresh pending fetch.
const unanswered = vi.hoisted(() => () => ({
  data: null,
  failure: null,
  error: null,
  refresh: () => {},
}));
vi.mock(import("../../state/query"), () => ({ useEnvironmentQuery: unanswered as never }));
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
