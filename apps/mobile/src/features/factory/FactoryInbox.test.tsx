import { AuthOrchestrationOperateScope, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const session = vi.hoisted(() => ({ scopes: new Set<string>(), dispatch: vi.fn() }));
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ name, params }) },
  useNavigation: () => ({ dispatch: session.dispatch }),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/Notice", () => ({ Notice: () => null }));
vi.mock("./useOpenFactory", () => ({ useOpenFactory: () => null }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_environmentId: string, scope: string) => session.scopes.has(scope),
}));

import { AnswerQuestion } from "./BuilderQuestion";
import { useOpenedItem } from "./useOpenedItem";

it("offers Answer and the server's deadline only to people who may answer", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const environmentId = EnvironmentId.make("env");
  const threadId = ThreadId.make("factory:builder");
  const answerByMs = new Date(2026, 11, 19, 20, 37).getTime();
  const show = (question: { threadId: ThreadId; askedAtMs: number; answerByMs?: number }) =>
    act(() =>
      // A new key re-reads the mocked permission.
      root.render(
        <AnswerQuestion
          key={session.scopes.size}
          environmentId={environmentId}
          question={question}
        />,
      ),
    );
  try {
    show({ threadId, askedAtMs: 0, answerByMs });
    expect(container.textContent).toBe("");
    session.scopes.add(AuthOrchestrationOperateScope);
    show({ threadId, askedAtMs: 0, answerByMs });
    expect(container.textContent).toMatch(/^Answer by 8:37\sPM or this build stops\.Answer$/);
    show({ threadId, askedAtMs: 0 });
    expect(container.textContent).toBe(
      "The build waits for the answer and stops if it takes too long.Answer",
    );
    act(() => container.querySelector("button")!.click());
    expect(session.dispatch).toHaveBeenCalledWith({
      name: "Thread",
      params: { environmentId, threadId },
    });
  } finally {
    act(() => root.unmount());
  }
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
