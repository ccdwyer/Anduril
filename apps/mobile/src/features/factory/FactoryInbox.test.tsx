import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { useOpenedItem } from "./useOpenedItem";

it("keeps the opened build and note when polling updates a row, then removes it before the reply", async () => {
  const reply = Promise.withResolvers<void>();
  const container = document.createElement("div");
  const root = createRoot(container);
  function Screen({ updated }: { updated?: number }) {
    const { row, note, setNote } = useOpenedItem(updated ? { updated } : undefined);
    const [sent, setSent] = useState(false);
    return row ? (
      <button
        onClick={() => {
          setNote("Ready");
          void reply.promise.then(() => setSent(true));
        }}
      >
        {row.updated}:{note}:{sent ? "submitted" : "waiting"}
      </button>
    ) : null;
  }
  try {
    act(() => root.render(<Screen updated={1} />));
    act(() => container.querySelector("button")!.click());
    act(() => root.render(<Screen updated={2} />));
    expect(container.textContent).toBe("1:Ready:waiting");
    act(() => root.render(<Screen />));
    expect(container.textContent).toBe("1:Ready:waiting");
    await act(async () => {
      reply.resolve();
      await reply.promise;
    });
    act(() => root.render(<Screen />));
    expect(container.textContent).toBe("1:Ready:submitted");
  } finally {
    act(() => root.unmount());
  }
});

it("retains the opened review offline but drops the row and draft when access is revoked", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  function Screen({ access }: { access: "online" | "offline" | "hidden" }) {
    const { row, note, setNote } = useOpenedItem(
      access === "online" ? "proof" : undefined,
      access !== "hidden",
    );
    return (
      <button onClick={() => setNote("draft")}>
        {row}
        {note}
      </button>
    );
  }
  try {
    act(() => root.render(<Screen access="online" />));
    act(() => container.querySelector("button")!.click());
    act(() => root.render(<Screen access="offline" />));
    expect(container.textContent).toBe("proofdraft");
    act(() => root.render(<Screen access="hidden" />));
    expect(container.textContent).toBe("");
    act(() => root.render(<Screen access="offline" />));
    expect(container.textContent).toBe("");
  } finally {
    act(() => root.unmount());
  }
});
