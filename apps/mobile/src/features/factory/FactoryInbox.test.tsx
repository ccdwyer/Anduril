import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { answerDeadlineText, waitText } from "@t3tools/shared/factoryInbox";
import { getGT } from "gt-react-native";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { useOpenedItem } from "./useOpenedItem";

it("gives the server's deadline only to people who may answer", async () => {
  const gt = await getGT();
  const question = { threadId: ThreadId.make("factory:builder"), askedAtMs: 0 };
  const time = (atMs: number) => `T${atMs}`;
  expect(answerDeadlineText({ ...question, answerByMs: 5 }, false, gt, time)).toBeNull();
  expect(answerDeadlineText({ ...question, answerByMs: 5 }, true, gt, time)).toBe(
    "Answer by T5. After that, this build stops if it still waits for the answer.",
  );
  expect(answerDeadlineText(question, true, gt, time)).toBe(
    "Answer while the builder is still working. After that the question closes.",
  );
});

it("says how long a request has waited, and never that an unknown wait is short", async () => {
  const gt = await getGT();
  const wait = (state: "on_track" | "due_soon" | "overdue" | "unknown", minutes: number | null) =>
    waitText(
      {
        state,
        ageMs: minutes === null ? null : minutes * 60_000,
        dueAtMs: null,
        changesAtMs: null,
      },
      gt,
    );
  expect(wait("on_track", 0)).toEqual({ long: false, text: "Just now" });
  expect(wait("on_track", 5)).toEqual({ long: false, text: "Waiting 5m" });
  expect(wait("due_soon", 12)).toEqual({ long: true, text: "Waiting 12m" });
  expect(wait("overdue", 130)).toEqual({ long: true, text: "Waiting 2h" });
  expect(wait("overdue", 3 * 1440)).toEqual({ long: true, text: "Waiting 3d" });
  expect(wait("unknown", 90)).toEqual({ long: false, text: "Waiting 1h" });
  expect(wait("unknown", null)).toEqual({ long: false, text: "Waiting time unknown" });
});

it("drops an opened question once it is answered, then holds the review that follows", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  function Screen({ current }: { current?: string }) {
    const { row } = useOpenedItem(current, true, (opened) => opened.startsWith("question"));
    return <>{row ?? "gone"}</>;
  }
  const show = (current?: string) => {
    act(() => root.render(<Screen {...(current ? { current } : {})} />));
    return container.textContent;
  };
  try {
    expect(show("question 1")).toBe("question 1");
    expect(show("question 2")).toBe("question 2");
    expect(show()).toBe("gone");
    expect(show("review 1")).toBe("review 1");
    expect(show("review 2")).toBe("review 1");
  } finally {
    act(() => root.unmount());
  }
});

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
