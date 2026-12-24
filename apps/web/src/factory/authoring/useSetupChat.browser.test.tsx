import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { it, expect, vi } from "vite-plus/test";
import { render, act } from "../../../test/render";
import { useSetupChat } from "./useSetupChat";

const state = vi.hoisted(() => ({
  defaults: vi.fn(),
  turn: vi.fn(),
  project: vi.fn(),
  shell: vi.fn(),
  items: vi.fn(),
  config: vi.fn(),
}));
vi.mock(import("../org/memberSettings"), () => ({ useMemberSettings: state.defaults }));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: state.config,
  useProject: state.project,
  useQuietThreadShell: state.shell,
  useThreadError: () => null,
  useThreadStatus: () => "live" as const,
  useThreadVisibleTurnItems: state.items,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: (() => ["local"]) as never,
  useEnvironmentProviders: (() =>
    new Map([
      [
        "local",
        ["codex", "claudeAgent"].map((driver) => ({
          driver,
          instanceId: driver,
          enabled: true,
          available: true,
          installed: true,
          status: "ready",
          models: [{ slug: "personal-model" }, { slug: "shared-model" }],
          auth: { status: "authenticated" },
        })),
      ],
    ])) as never,
}));
vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: () => state.turn as never,
}));
const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("repo");
const threadId = ThreadId.make("factory-setup-abc");
const modelSelection = { instanceId: "claudeAgent", model: "project-choice" };
const shell = {
  id: threadId,
  projectId,
  environmentId,
  modelSelection,
  interactionMode: "plan",
  runtimeMode: "approval-required",
  worktreePath: null,
};
let chat: ReturnType<typeof useSetupChat>;
function View({ id, project = projectId }: { id: ThreadId | null; project?: ProjectId }) {
  const value = useSetupChat(environmentId, project, id);
  return (
    <div
      ref={(element) => {
        if (element) chat = value;
      }}
    >
      {value.agentLabel}
    </div>
  );
}

function setup() {
  state.defaults.mockReturnValue({ data: { personal: null, shared: null } });
  state.project.mockReturnValue({ id: projectId, environmentId, workspaceRoot: "/repo" });
  state.turn.mockReset().mockResolvedValue({ _tag: "Success" });
  state.shell.mockReset().mockReturnValue(null);
  state.items.mockReset().mockReturnValue([]);
  state.config.mockReturnValue(
    new Map([
      [
        environmentId,
        {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: { repo: { defaultModelSelection: modelSelection } },
          },
        },
      ],
    ]),
  );
}
it("launches in the project root with the project default model and planning permissions", async () => {
  setup();
  await using screen = await render(<View id={null} />);
  expect(screen.container.textContent).toContain("project-choice");
  await act(async () => {
    const { threadId: started, messageId } = await chat.start("Inspect this repository");
    expect(started).toMatch(/^factory-setup-/);
    expect(state.turn).toHaveBeenCalledWith({
      environmentId,
      input: expect.objectContaining({
        threadId: started,
        modelSelection,
        interactionMode: "plan",
        runtimeMode: "approval-required",
        message: expect.objectContaining({
          messageId,
          text: "Inspect this repository",
          role: "user",
        }),
        bootstrap: {
          createThread: expect.objectContaining({
            projectId,
            modelSelection,
            worktreePath: null,
            branch: null,
            interactionMode: "plan",
            runtimeMode: "approval-required",
          }),
        },
      }),
    });
  });
});
it.each([null, threadId])(
  "reuses the unconfirmed setup command for an unchanged retry in %s",
  async (id) => {
    setup();
    if (id) state.shell.mockReturnValue(shell);
    const lost = AsyncResult.failure(Cause.fail(new Error("Connection interrupted")));
    state.turn.mockResolvedValueOnce(lost);
    await using screen = await render(<View id={id} />);
    const submit = (text: string) => (id ? chat.send(text) : chat.start(text));
    await act(async () => {
      await expect(submit("Inspect this repository")).rejects.toThrow("Connection interrupted");
      await submit("Inspect this repository");
      const first = state.turn.mock.calls[0]?.[0];
      const retry = state.turn.mock.calls[1]?.[0];
      expect(retry.input.message.messageId).toBe(first.input.message.messageId);
      expect(first.input.commandId).toBeTruthy();
      expect(retry).toEqual(first);
      state.turn.mockResolvedValueOnce(lost);
      await expect(submit("Inspect this repository")).rejects.toThrow();
      expect(state.turn.mock.calls[2]?.[0].input.commandId).not.toBe(first.input.commandId);
      await submit("Inspect just the tests");
      expect(state.turn.mock.calls[3]?.[0].input.commandId).not.toBe(
        state.turn.mock.calls[2]?.[0].input.commandId,
      );
      state.turn.mockResolvedValueOnce(lost);
      await expect(submit("Check pricing")).rejects.toThrow();
    });
    const personal = { instanceId: "codex", model: "personal-model" };
    state.defaults.mockReturnValue({ data: { personal } });
    if (id) state.shell.mockReturnValue({ ...shell, modelSelection: personal });
    await screen.rerender(<View id={id} />);
    await act(async () => {
      await submit("Check pricing");
    });
    const changed = state.turn.mock.calls[5]?.[0].input;
    expect(changed.modelSelection).toEqual(personal);
    expect(changed.commandId).not.toBe(state.turn.mock.calls[4]?.[0].input.commandId);
  },
);

it("continues the same thread with only its messages and proposed plans", async () => {
  setup();
  state.shell.mockReturnValue(shell);
  state.items.mockReturnValue([
    {
      sourceThreadId: threadId,
      item: { id: "a", type: "user_message", createdBy: "user", text: "Help" },
    },
    { sourceThreadId: "foreign", item: { type: "assistant_message", text: "wrong project" } },
    { sourceThreadId: threadId, item: { type: "reasoning", text: "hidden" } },
    {
      sourceThreadId: threadId,
      item: { id: "b", type: "assistant_message", text: "Which checks?" },
    },
    { sourceThreadId: threadId, item: { id: "c", type: "proposed_plan", markdown: "Draft" } },
  ]);
  await using screen = await render(<View id={threadId} />);
  expect(screen.container.textContent).toContain("project-choice");
  expect(chat.messages).toEqual([
    { id: "a", role: "user", text: "Help" },
    { id: "b", role: "assistant", text: "Which checks?" },
    { id: "c", role: "assistant", text: "Draft" },
  ]);
  await act(async () => {
    const receipt = await chat.send("Run unit tests");
    expect(receipt.messageId).toBe(state.turn.mock.calls[0]?.[0].input.message.messageId);
  });
  expect(state.turn.mock.calls[0]?.[0].input.threadId).toBe(threadId);
  expect(state.turn.mock.calls[0]?.[0].input.bootstrap).toBeUndefined();
});
it("blocks foreign project IDs, other environments, unrelated chats and changed modes", async () => {
  setup();
  for (const overrides of [
    { projectId: "other" },
    { environmentId: "other" },
    { id: "ordinary-chat" },
    { runtimeMode: "full-access" },
    { interactionMode: "default" },
    { worktreePath: "/other" },
  ]) {
    const record = { ...shell, ...overrides };
    state.shell.mockReturnValue(record);
    await using screen = await render(<View id={ThreadId.make(record.id)} />);
    expect(screen.container.textContent).toBeTruthy();
    expect(chat.error).toBeTruthy();
    await expect(chat.send("Continue")).rejects.toThrow();
    expect(state.turn).not.toHaveBeenCalled();
    expect(chat.messages).toEqual([]);
    expect(state.items).toHaveBeenLastCalledWith(null);
  }
});
it("prevents a second submission while a provider run is in progress", async () => {
  setup();
  state.shell.mockReturnValue({ ...shell, latestRun: { status: "running" } });
  await using screen = await render(<View id={threadId} />);
  expect(screen.container.textContent).toBeTruthy();
  expect(chat.busy).toBe(true);
  await expect(chat.send("Continue")).rejects.toThrow();
  expect(state.turn).not.toHaveBeenCalled();
});
it("leaves a failed turn retryable but sends native pending questions to Open chat", async () => {
  setup();
  state.shell.mockReturnValue({
    ...shell,
    runtime: { status: "failed", lastError: "Provider offline" },
  });
  {
    await using screen = await render(<View id={threadId} />);
    expect(screen.container.textContent).toBeTruthy();
    expect(chat.error).toBe("Provider offline");
    expect(chat.canSend).toBe(true);
    await act(async () => {
      await chat.send("Retry");
    });
    expect(state.turn).toHaveBeenCalledTimes(1);
  }
  state.shell.mockReturnValue({ ...shell, hasPendingUserInput: true });
  await using screen = await render(<View id={threadId} />);
  expect(screen.container.textContent).toBeTruthy();
  expect(chat.canSend).toBe(false);
  expect(chat.canOpen).toBe(true);
  await expect(chat.send("Continue")).rejects.toThrow();
  expect(state.turn).toHaveBeenCalledTimes(1);
});

it("only offers a completed answer to a human in the current run", async () => {
  setup();
  const user = { id: "u", type: "user_message", createdBy: "user", runId: "latest", text: "Go" };
  const answer = {
    id: "a",
    type: "assistant_message",
    runId: "latest",
    text: "Set",
    status: "completed",
    streaming: false,
  };
  for (const [status, request, reply, expected] of [
    ["completed", user, answer, "a"],
    ["completed", user, { ...answer, runId: "previous" }, null],
    ["completed", user, { ...answer, streaming: true }, null],
    ["completed", user, { ...answer, status: "failed" }, null],
    ["completed", user, { ...answer, phase: "commentary" }, null],
    ["completed", { ...user, createdBy: "agent" }, answer, null],
    ["interrupted", user, answer, null],
    ["cancelled", user, answer, null],
  ] as const) {
    state.shell.mockReturnValue({ ...shell, latestRun: { status, runId: "latest" } });
    state.items.mockReturnValue(
      [request, reply].map((item) => ({ sourceThreadId: threadId, item })),
    );
    await using screen = await render(<View id={threadId} />);
    expect(screen.container.textContent).toBeTruthy();
    expect(chat.currentReplyId).toBe(expected);
    if (status !== "completed") {
      expect(chat.error).toBeTruthy();
      expect(chat.canSend).toBe(true);
    }
  }
});

it("waits for the shell when the next human message arrives before its run status", async () => {
  setup();
  state.shell.mockReturnValue({ ...shell, latestRun: { runId: "prior", status: "completed" } });
  state.items.mockReturnValue(
    ["prior", "next"].map((runId) => ({
      sourceThreadId: threadId,
      item: {
        type: "user_message",
        createdBy: "user",
        id: runId,
        messageId: "msg-" + runId,
        runId,
        text: "Review",
      },
    })),
  );
  await using screen = await render(<View id={threadId} />);
  expect(chat.busy).toBe(true);
  await expect(chat.send("Duplicate")).rejects.toThrow();
  expect(state.turn).not.toHaveBeenCalled();
  state.shell.mockReturnValue({ ...shell, latestRun: { runId: "next", status: "interrupted" } });
  await screen.rerender(<View id={threadId} />);
  expect(chat.busy).toBe(false);
  expect(chat.canSend).toBe(true);
});

it("keeps pending sends scoped to their setup thread across navigation", async () => {
  setup();
  const other = ThreadId.make("factory-setup-other");
  const first = Promise.withResolvers<{ _tag: "Success" }>();
  const second = Promise.withResolvers<{ _tag: "Success" }>();
  state.turn.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  state.shell.mockReturnValue(shell);
  await using screen = await render(<View id={threadId} />);
  let firstSend!: ReturnType<typeof chat.send>;
  let secondSend!: ReturnType<typeof chat.send>;
  await act(async () => {
    firstSend = chat.send("First");
    await expect(chat.send("Duplicate")).rejects.toThrow();
  });
  expect(chat.busy).toBe(true);
  state.shell.mockReturnValue({ ...shell, id: other });
  await screen.rerender(<View id={other} />);
  expect(chat.busy).toBe(false);
  await act(async () => {
    secondSend = chat.send("Second");
  });
  state.shell.mockReturnValue(shell);
  await screen.rerender(<View id={threadId} />);
  expect(chat.busy).toBe(true);
  state.shell.mockReturnValue({ ...shell, id: other });
  await screen.rerender(<View id={other} />);
  await act(async () => {
    first.resolve({ _tag: "Success" });
    await firstSend;
  });
  expect(chat.busy).toBe(true);
  await act(async () => {
    second.resolve({ _tag: "Success" });
    await secondSend;
  });
  expect(chat.busy).toBe(false);
  expect(state.turn).toHaveBeenCalledTimes(2);
});

it("allows a new setup in another project while the first project is starting", async () => {
  setup();
  const first = Promise.withResolvers<{ _tag: "Success" }>();
  state.turn.mockReturnValueOnce(first.promise);
  await using screen = await render(<View id={null} />);
  let started!: ReturnType<typeof chat.start>;
  await act(async () => {
    started = chat.start("First");
  });
  const other = ProjectId.make("other");
  state.project.mockReturnValue({ id: other, environmentId, workspaceRoot: "/other" });
  await screen.rerender(<View id={null} project={other} />);
  expect(chat.busy).toBe(false);
  await act(async () => {
    await chat.start("Second");
    first.resolve({ _tag: "Success" });
    await started;
  });
  expect(state.turn.mock.calls[1]?.[0].input.bootstrap.createThread.projectId).toBe(other);
});

it("offers provider settings only for a missing provider, without starting a turn", async () => {
  setup();
  state.config.mockReturnValue(new Map());
  await using screen = await render(<View id={null} />);
  expect(chat.error).toContain("Check provider settings");
  expect(chat.settings).toBe("providers");
  await expect(chat.start("Inspect")).rejects.toThrow();
  expect(state.turn).not.toHaveBeenCalled();
  state.defaults.mockReturnValue({ data: null });
  await screen.rerender(<View id={null} />);
  expect(chat.settings).toBeUndefined();
});

it("uses a member choice before a shared agent and blocks an unavailable choice", async () => {
  setup();
  const shared = { instanceId: "codex", model: "shared-model" };
  const personal = { instanceId: "codex", model: "personal-model" };
  state.defaults.mockReturnValue({ data: { personal, shared } });
  await using screen = await render(<View id={null} />);
  expect(screen.container.textContent).toContain("personal-model");
  await act(async () => {
    await chat.start("Inspect repository");
  });
  expect(state.turn.mock.calls[0]?.[0].input.modelSelection).toEqual(personal);
  state.defaults.mockReturnValue({ data: { personal: null, shared } });
  await screen.rerender(<View id={null} />);
  expect(screen.container.textContent).toContain("shared-model");
  state.defaults.mockReturnValue({ data: { personal: { ...personal, model: "missing" }, shared } });
  await screen.rerender(<View id={null} />);
  expect(chat.settings).toBe("member");
  await expect(chat.start("Inspect")).rejects.toThrow();
  expect(state.turn).toHaveBeenCalledTimes(1);
});
