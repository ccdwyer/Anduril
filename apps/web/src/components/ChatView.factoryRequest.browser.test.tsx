import "../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { NodeId, RuntimeRequestId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_DECISION_WS_METHODS } from "@t3tools/contracts/factoryDecisionsRpc";
import { FACTORY_EXECUTION_WS_METHODS } from "@t3tools/contracts/factoryExecution";
import {
  FACTORY_IDEATION_WS_METHODS,
  FactoryIdeationError,
} from "@t3tools/contracts/factoryIdeation";
import { FACTORY_INTAKE_WS_METHODS } from "@t3tools/contracts/factoryIntake";
import { FACTORY_PROVIDERS_WS_METHODS } from "@t3tools/contracts/factoryProviders";
import { FACTORY_ROLES_WS_METHODS } from "@t3tools/contracts/factoryRoles";
import { FACTORY_STEERING_WS_METHODS } from "@t3tools/contracts/factorySteeringRpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

/** Shown controls inside `root` that, scrolled to, sit off screen or under another element. */
function unreachableControls(root: Element) {
  const controls = [
    ...root.querySelectorAll<HTMLElement>("a[href], button, input, select, summary, textarea"),
  ].filter((control) => control.checkVisibility());
  expect(controls.length).toBeGreaterThan(0);
  return controls.flatMap((control) => {
    control.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = control.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const onScreen =
      rect.left >= 0 &&
      rect.top >= 0 &&
      rect.right <= window.innerWidth &&
      rect.bottom <= window.innerHeight;
    // A disabled button takes no pointer events, so the hit lands on its own container.
    const uncovered =
      hit && (control.contains(hit) || (control.matches(":disabled") && hit.contains(control)));
    return onScreen && uncovered
      ? []
      : [
          `${control.dataset.testid ?? control.outerHTML.slice(0, 80)} under ${hit?.outerHTML.slice(0, 80)}`,
        ];
  });
}

// One file for these app tests: the app's shell subscription outlives a test, so every test
// installs the same threads and the first install lists them all.
const phoneThread = threadWithHistory("thread-factory-phone", 0);
const chatA = { ...threadWithHistory("thread-request-a", 0), title: "New request" };
const chatB = { ...threadWithHistory("thread-request-b", 0), title: "New request" };
const builderThread = { ...threadWithHistory("thread-request-builder", 6), title: "Builder" };
const workflowThread = threadWithHistory("thread-finished-workflow", 1);
/** A chat whose only entry is a builder's unanswered question. */
const askingThread = ((): FakeThread => {
  const thread = threadWithHistory("thread-builder-asks", 1);
  const last = thread.items.at(-1)!;
  const requestId = RuntimeRequestId.make("builder-question");
  const nodeId = NodeId.make("builder-node");
  return {
    ...thread,
    runs: thread.runs.map((run) => ({ ...run, status: "running" })),
    items: [
      {
        ...last,
        id: TurnItemId.make("builder-ask"),
        nodeId,
        type: "user_input_request",
        requestId,
        questions: [
          {
            id: "colour",
            header: "Colour",
            question: "Which colour should the button be?",
            options: [{ label: "Blue", description: "Like the header" }],
            multiSelect: false,
          },
        ],
      } as FakeThread["items"][number],
    ],
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live" } as never,
        createdAt: last.updatedAt,
        resolvedAt: null,
      },
    ],
  };
})();

const prUrl = "https://example.com/pull/4";
const checkPause = {
  runId: "run-paused",
  nodeId: "check",
  check: "lint",
  waiting: true,
  presses: 0,
  pressesLeft: 10,
  endsAtMs: 0,
  hostName: "Studio",
  reason: "check_tool_missing",
  approvalWaiting: false,
  canRerun: true,
};
const blockedRequests = (
  [
    [{ execution: "pr_ci_failed", prUrl }, "GitHub · Checks failed", prUrl],
    [{ execution: "pr_changes_requested", prUrl }, "GitHub · Changes requested", prUrl],
    [{ execution: "pr_conflict", prUrl }, "Resolve conflicts", prUrl],
    [{ execution: "pr_closed", prUrl }, "Closed", prUrl],
    [{ repositoryHold: true }, "Project folder and branch", "#factory-repository"],
    [{ webVerifierHold: "server" }, "Verification blocked", "#factory-web-verifier"],
    [{ controlHold: "drain" }, "New requests paused", "section=board"],
    [{ workerPaused: true }, "Paused on this server", "section=connections"],
    [{ budgetHold: "max_cost_usd" }, "Request spending limit reached", "Budgets & Outcomes"],
    [{ run: "running", checkPause }, "Check couldn’t run", "See how to fix it"],
  ] as const
).map(([fields, label, destination], index) => {
  const thread = threadWithHistory("blocked-" + index, 0);
  const item = {
    workItemId: thread.id,
    requestId: thread.id,
    projectId: PROJECT_ID,
    source: "manual",
  };
  return { thread, item, label, destination, operation: { ...item, ...fields } };
});

/** The fake environment with an owner who sees every Factory tool, including the organization's. */
function ownerEnvironment(): Disposable {
  const item = {
    workItemId: "ticket",
    projectId: PROJECT_ID,
    requestId: builderThread.id,
    source: "manual",
  };
  const held = [
    installFakeEnvironment(
      [
        phoneThread,
        chatA,
        chatB,
        builderThread,
        workflowThread,
        askingThread,
        ...blockedRequests.map((r) => r.thread),
      ],
      { acceptCommands: true },
    ),
    answerRpc(FACTORY_INTAKE_WS_METHODS.listWorkItems, () =>
      Effect.succeed({
        workItems: [item, ...blockedRequests.map((r) => r.item)],
        operations: [
          ...blockedRequests.map((r) => r.operation),
          {
            ...item,
            runId: "run",
            intake: "dispatched",
            execution: "running",
            run: "waiting_approval",
            verification: "verified",
            pendingApprovals: 1,
            head: "abc",
          },
        ],
      }),
    ),
    answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
      Effect.succeed({
        principal: {
          actorId: "olga",
          displayName: "Olga Owner",
          globalOperator: false,
          rolesByProject: { [PROJECT_ID]: ["owner"] },
        },
      }),
    ),
    answerRpc(FACTORY_ROLES_WS_METHODS.listProjectMembers, () =>
      Effect.succeed({
        members: [],
        readiness: { actorId: "olga", projectId: PROJECT_ID, actions: { queueBuild: "allowed" } },
        submission: { actorId: "olga", projectId: PROJECT_ID, access: "allowed" },
        requestAccess: { steer: "allowed", approve: "allowed" },
      }),
    ),
    answerRpc(FACTORY_PROVIDERS_WS_METHODS.listCompatibilityMatrix, () =>
      Effect.succeed({
        generatedAtMs: 0,
        rows: ["anthropic_claude_code", "openai_codex", "meta_muse_code"].flatMap((family) =>
          ["linux", "macos", "windows"].map((os) => ({
            family,
            harnessName: family,
            os,
            status: "untested",
            enabledForDeployment: false,
            profile: null,
            updatedAtMs: null,
          })),
        ),
      }),
    ),
  ];
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return { [Symbol.dispose]: () => held.reverse().forEach((item) => item[Symbol.dispose]()) };
}

it("keeps every control of a first request reachable and uncovered on a phone in German", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(390, 844);
  const thread = phoneThread;
  using _environment = ownerEnvironment();
  const base = {
    sessionId: "session-phone",
    projectId: PROJECT_ID,
    requestId: thread.id,
    ownerActorId: "olga",
    intentRevision: 1,
    annotations: [],
    engineerNotes: [],
    yoloSensitive: [],
  };
  const brief = "Willkommenstext über der Anmeldeschaltfläche anzeigen.";
  const question = (status: "open" | "answered") => ({
    questionId: "visible-web-1",
    text: "Welcher genaue Text soll auf dem Startbildschirm erscheinen?",
    whyItMatters: brief,
    answerText: status === "answered" ? "Sicher bezahlen" : null,
    status,
    audience: "product",
    ownerDecides: true,
  });
  let session: Record<string, unknown> | null = null;
  let updates = 0;
  const step = (next: Record<string, unknown>) => {
    session = { ...base, updatedAtMs: (updates += 1), ...next };
    return Effect.succeed({ session });
  };
  using _session = answerRpc(FACTORY_IDEATION_WS_METHODS.getSession, () =>
    session
      ? Effect.succeed({ session })
      : Effect.fail(new FactoryIdeationError({ reason: "not_found", message: "No session" })),
  );
  using _start = answerRpc(FACTORY_IDEATION_WS_METHODS.startSession, () =>
    step({ stage: "discuss", currentVersion: 0, versions: [], questions: [question("open")] }),
  );
  using _answers = answerRpc(FACTORY_IDEATION_WS_METHODS.submitAnswers, () =>
    step({
      stage: "discuss",
      currentVersion: 1,
      questions: [question("answered")],
      versions: [
        {
          sessionId: base.sessionId,
          stage: "discuss",
          versionNumber: 1,
          versionId: "discussion-v1",
          content: { summary: "Zeige „Sicher bezahlen“ auf dem Web-Startbildschirm." },
        },
      ],
    }),
  );
  const accepted: unknown[] = [];
  // Like the server: the guided change is accepted and frozen exactly as shown, in one step.
  using _accept = answerRpc(
    FACTORY_IDEATION_WS_METHODS.acceptVersion,
    (input: { shownCriterion: Record<string, unknown> }) => {
      accepted.push(input.shownCriterion);
      return step({
        stage: "ready_for_build",
        currentVersion: 2,
        questions: [question("answered")],
        versions: [],
        frozenCriteriaSha256: "a".repeat(64),
        frozenCriteria: [{ criterionId: "change", ...input.shownCriterion }],
      });
    },
  );

  try {
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}#factory-plan-change`],
      }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false, locale: "de" });
    const slot = page.getByTestId("factory-ideation-slot");
    const briefBox = page.getByTestId("factory-ideation-brief");
    await expect.element(briefBox).toBeVisible();
    const panel = slot.element().closest("[data-factory-chat-scroll]")!;

    // The organization's provider matrix is an owner tool, not part of the request.
    expect(document.querySelector('[data-testid="compat-matrix-table"]')).toBeNull();
    // Nothing to review yet, so a new request starts with only its own box and the way back.
    const review = page.getByTestId("factory-review-build");
    const tools = page.getByRole("button", { name: "Weitere Factory-Tools" });
    await expect.element(tools).toHaveAttribute("aria-expanded", "false");
    await expect.element(review).not.toBeVisible();
    await expect.element(page.getByRole("link", { name: "Factory-Board" }).first()).toBeVisible();

    expect(unreachableControls(slot.element())).toEqual([]);
    await briefBox.fill(brief);
    await userEvent.click(tools);
    await expect.element(review).toBeVisible();
    // With no conversation yet, the opened tools take the room instead of leaving it empty.
    const header = document.querySelector("[data-chat-header]")!.getBoundingClientRect();
    expect(panel.getBoundingClientRect().top - header.bottom).toBeLessThan(80);
    await userEvent.click(tools);
    await expect.element(review).not.toBeVisible();
    await expect.element(briefBox).toHaveValue(brief);
    await userEvent.click(page.getByTestId("factory-ideation-start-btn"));

    const answer = page.getByTestId("question-input-visible-web-1");
    await expect.element(answer).toBeVisible();
    expect(unreachableControls(slot.element())).toEqual([]);
    await answer.fill("Sicher bezahlen");
    await expect
      .element(page.getByTestId("guided-criterion"))
      .toHaveTextContent(`${brief} · web · Displays "Sicher bezahlen"`);
    expect(unreachableControls(slot.element())).toEqual([]);
    await userEvent.click(page.getByTestId("submit-answers-btn"));

    // One deliberate click freezes the criterion shown, which leaves the brief ready for a build.
    await vi.waitFor(() => expect(session?.stage).toBe("ready_for_build"));
    expect(accepted).toEqual([
      {
        platform: "web",
        title: brief,
        steps: ["Inspect the start screen."],
        expectedObservations: ['Displays "Sicher bezahlen"'],
      },
    ]);
    await expect.element(page.getByTestId("accept-version-btn")).not.toBeInTheDocument();
    expect(unreachableControls(slot.element())).toEqual([]);
    expect(unreachableControls(panel)).toEqual([]);

    await userEvent.click(tools);
    // Opened on request, the matrix scrolls sideways in its own box rather than widening the panel.
    await userEvent.click(page.getByTestId("factory-compat-toggle"));
    await expect.element(page.getByTestId("compat-matrix-table")).toBeInTheDocument();
    expect(panel.scrollWidth).toBe(panel.clientWidth);
    await userEvent.click(tools);
  } finally {
    await page.viewport(innerWidth, innerHeight);
  }
});

it("keeps two same-title request chats apart when switching between them", async () => {
  using _environment = ownerEnvironment();
  const sessions = new Map<string, Record<string, unknown>>();
  const questionStage = (requestId: string, brief: string, text: string) => ({
    sessionId: `session-${requestId}`,
    projectId: PROJECT_ID,
    requestId,
    ownerActorId: "olga",
    intentRevision: 1,
    updatedAtMs: 1,
    annotations: [],
    engineerNotes: [],
    yoloSensitive: [],
    stage: "discuss",
    currentVersion: 0,
    versions: [],
    questions: [
      {
        questionId: "visible-web-1",
        text,
        whyItMatters: brief,
        answerText: null,
        status: "open",
        audience: "product",
        ownerDecides: true,
      },
    ],
  });
  sessions.set(chatA.id, questionStage(chatA.id, "Greet returning customers", "Alpha wording?"));
  const starts: Array<{ readonly requestId: string; readonly brief: string }> = [];
  using _session = answerRpc(
    FACTORY_IDEATION_WS_METHODS.getSession,
    (input: { readonly requestId: string }) => {
      const session = sessions.get(input.requestId);
      return session
        ? Effect.succeed({ session })
        : Effect.fail(new FactoryIdeationError({ reason: "not_found", message: "No session" }));
    },
  );
  using _start = answerRpc(
    FACTORY_IDEATION_WS_METHODS.startSession,
    (input: { readonly requestId: string; readonly brief: string }) => {
      starts.push({ requestId: input.requestId, brief: input.brief });
      const session = questionStage(input.requestId, input.brief, "Bravo wording?");
      sessions.set(input.requestId, session);
      return Effect.succeed({ session });
    },
  );

  const chat = (id: string) => `/${ENVIRONMENT_ID}/${id}#factory-plan-change`;
  const router = getRouter(createMemoryHistory({ initialEntries: [chat(chatA.id)] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const answer = page.getByTestId("question-input-visible-web-1");
  await expect.element(page.getByText("Alpha wording?")).toBeVisible();
  await answer.fill("Welcome back");

  // Same title, other request: its own empty brief, nothing from the first chat.
  router.history.push(chat(chatB.id));
  const brief = page.getByTestId("factory-ideation-brief");
  await expect.element(brief).toHaveValue("");
  await expect.element(page.getByText("Alpha wording?")).not.toBeInTheDocument();
  await brief.fill("Show the store hours");
  await userEvent.click(page.getByTestId("factory-ideation-start-btn"));
  await expect.element(page.getByText("Bravo wording?")).toBeVisible();

  router.history.push(chat(chatA.id));
  await expect.element(page.getByText("Alpha wording?")).toBeVisible();
  await expect.element(page.getByText("Bravo wording?")).not.toBeInTheDocument();
  await expect.element(answer).toHaveValue("Welcome back");
  router.history.push(chat(chatB.id));
  await expect.element(page.getByText("Bravo wording?")).toBeVisible();
  expect(starts).toEqual([{ requestId: chatB.id, brief: "Show the store hours" }]);
});

it.each([
  [1280, 800],
  [390, 844],
])("keeps the last message above the Factory panel at %ix%i", async (width, height) => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(width, height);
  using _environment = ownerEnvironment();
  try {
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${builderThread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const toggle = page.getByRole("button", { name: "More factory tools" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByTestId("factory-review-build")).not.toBeVisible();
    await userEvent.click(toggle);
    await expect.element(page.getByRole("button", { name: "Review build" })).toBeVisible();
    expect(page.getByTestId("factory-org-operator-panels").element().textContent).not.toContain(
      PROJECT_ID,
    );
    await userEvent.click(toggle);
    expect(document.activeElement).toBe(toggle.element());
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    const overlay = document.querySelector<HTMLElement>('[data-chat-composer-overlay="true"]')!;
    const lastBubble = () =>
      [...document.querySelectorAll<HTMLElement>("[data-message-id]")].at(-1);
    await expect
      .poll(() => lastBubble()?.textContent)
      .toContain("Answer 5 for thread-request-builder");
    const clear = () => {
      const bubble = lastBubble()!.getBoundingClientRect();
      const panel = overlay.querySelector<HTMLElement>("[data-chat-composer-stack]")!;
      return Math.ceil(bubble.bottom) <= Math.floor(panel.getBoundingClientRect().top);
    };
    await expect.poll(clear).toBe(true);
    // A board card that loads after the conversation grows the panel; the last message stays clear.
    const card = document.createElement("div");
    card.style.height = "240px";
    page.getByRole("button", { name: "Review build" }).element().parentElement!.append(card);
    await expect.poll(clear).toBe(true);
    // Sending pins the new turn near the top with end space below it.
    await userEvent.click(
      page.getByRole("button", { name: "Expand composer" }).or(page.getByRole("textbox").last()),
    );
    await userEvent.keyboard("Also check the footer");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => lastBubble()?.textContent).toContain("Also check the footer");
    await expect.poll(clear).toBe(true);
    card.style.height = "320px";
    await expect.poll(clear).toBe(true);
    await userEvent.click(toggle);
  } finally {
    await page.viewport(innerWidth, innerHeight);
  }
});

it.each([
  ["factory-review-build", "factory-review-build", "false"],
  ["factory-budgets", "factory-org-operator-panels", "true"],
])("opens the panel a Board link names (%s)", async (hash, panel, allTools) => {
  using _environment = ownerEnvironment();
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${builderThread.id}#${hash}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId(panel)).toBeVisible();
  const toggle = page.getByRole("button", { name: "More factory tools" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", allTools);
  if (allTools === "true") return;

  // The review stands alone, and the other tools open below it.
  const review = page.getByTestId("factory-review-build");
  await expect.element(review).toHaveAttribute("aria-expanded", "true");
  const tools = page.getByTestId("factory-org-operator-panels");
  await expect.element(tools).not.toBeVisible();
  await userEvent.click(toggle);
  await expect.element(tools).toBeVisible();
  await userEvent.click(toggle);
  await expect.element(review).toBeVisible();
  await userEvent.click(review);
  await expect.element(review).not.toBeVisible();
  await expect.element(toggle).toHaveFocus();
});

it.each([
  ["running", "A build is ready", "Review build"],
  ["budget_exceeded", "Budget exceeded", "Budgets & Outcomes"],
  ["checking", "Checking", "View progress"],
])("shows one priority action for %s in a collapsed request", async (status, label, action) => {
  using _environment = ownerEnvironment();
  const requestId = status === "running" ? builderThread.id : chatB.id;
  using _composer = activeComposer();
  using _run = answerRpc(FACTORY_EXECUTION_WS_METHODS.getCorrelation, () =>
    Effect.succeed({ correlation: { requestId, projectId: PROJECT_ID, status } }),
  );
  using _decisions = answerRpc(FACTORY_DECISION_WS_METHODS.listForRequest, () =>
    Effect.succeed({
      decisions:
        status === "checking"
          ? []
          : [
              {
                state: "open",
                decisionId: "gate:ready",
                stepId: "review",
                permittedActions: ["approve", "reject"],
                rationale: null,
                alternativesConsidered: [],
                scopeStepIds: ["review"],
                sourceThreadId: requestId,
                intentRevision: 0,
                headRevision: "abc",
                supersedes: null,
                supersededBy: null,
                action: null,
                openedAtMs: 0,
                decidedAt: null,
                approvalValid: false,
                owner: "olga",
                project: PROJECT_ID,
                requestId,
                build: "build-1",
                title: "Approve?",
              },
            ],
    }),
  );
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${requestId}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const toggle = page.getByRole("button", { name: "More factory tools" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  const compact = toggle.element().parentElement!;
  await expect.poll(() => compact.textContent).toContain(label);
  expect(compact.querySelector("button")?.textContent).toBe(action);
  if (status === "running") {
    await userEvent.click(toggle);
    await expect
      .element(
        page.getByText(
          "Your change is built and passed its checks. Try it, then approve it or send it back.",
        ),
      )
      .toBeVisible();
    await userEvent.click(toggle);
  }
  if (status === "budget_exceeded") {
    const more = page.getByRole("button", { name: /^\d+ more$/ });
    await userEvent.click(more);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(toggle).toHaveFocus();
    await userEvent.click(toggle);
  }
});

function activeComposer() {
  return answerRpc(FACTORY_STEERING_WS_METHODS.getComposerState, () =>
    Effect.succeed({
      active: true,
      author: null,
      intentRevision: 0,
      controlMode: "open",
      controlReason: null,
      controlSetAtMs: null,
      liftIncomplete: null,
      unconfirmedContinuations: null,
      targets: [],
      receipts: [],
      unheldSends: [],
      unrecordedAgentMessages: [],
      detectionGaps: [],
      stopHolds: [],
      failedStops: [],
    }),
  );
}

it.each(blockedRequests)(
  "links a blocked request to its resolution for $label",
  async ({ thread, label, destination }) => {
    using _environment = ownerEnvironment();
    const requestId = thread.id;
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${requestId}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const toggle = page.getByRole("button", { name: "More factory tools" });
    await expect.element(toggle).toBeVisible();
    const compact = toggle.element().parentElement!;
    await expect.poll(() => compact.textContent).toContain(label);
    expect(
      compact.querySelector("a")?.href ?? compact.querySelector("button")?.textContent,
    ).toContain(destination);
  },
);

it.each(["automatic", "manual"])(
  "recovers from a stale first refresh with %s follow-up",
  async (mode) => {
    using _environment = ownerEnvironment();
    using _composer = activeComposer();
    const requestId = builderThread.id;
    let caughtUp = false;
    using _run = answerRpc(FACTORY_EXECUTION_WS_METHODS.getCorrelation, () =>
      Effect.succeed({
        correlation: {
          projectId: PROJECT_ID,
          requestId,
          status: "merged",
          mergeCommitSha: "abc",
          mergeMethod: "merge",
          interpretedRunId: caughtUp ? "run" : "old",
        },
      }),
    );
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${requestId}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const toggle = page.getByRole("button", { name: "More factory tools" });
    await expect.element(toggle).toBeVisible();
    const compact = toggle.element().parentElement!;
    await expect.poll(() => compact.textContent).toContain("Refreshing…");
    if (mode === "manual") {
      await expect
        .poll(() => compact.textContent, { timeout: 8000 })
        .toContain("Status unavailable");
    }
    caughtUp = true;
    if (mode === "manual")
      await userEvent.click(
        page.getByRole("status").getByRole("button", { name: "Refresh", exact: true }),
      );
    await expect.poll(() => compact.textContent, { timeout: 5000 }).toContain("Merged");
  },
);

/** A phone folds the chat box to one button, so its frame says whether it is on screen. */
const chatBoxFrame = () =>
  document.querySelector('[data-slot="composer-shell"]')?.checkVisibility() ?? false;

it("offers only the request box on the New request page", async () => {
  using _environment = ownerEnvironment();
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${chatA.id}#factory-plan-change`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("factory-ideation-slot")).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).not.toBeInTheDocument();
  expect(chatBoxFrame()).toBe(false);

  // The same empty chat, opened as an ordinary one.
  router.history.push(`/${ENVIRONMENT_ID}/${chatA.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();
  expect(chatBoxFrame()).toBe(true);
});

it.each([
  ["a finished workflow chat", workflowThread.id, "Message Thread thread-finished-workflow", true],
  [
    "a request that already exists",
    blockedRequests[0]!.thread.id,
    "Message Thread blocked-0",
    false,
  ],
  ["a builder's question", askingThread.id, "Which colour should the button be?", true],
  ["a build that runs before the request list says so", chatB.id, "Factory steering", true],
])("keeps the chat box for %s behind a New request link", async (_, id, shown, planning) => {
  using _environment = ownerEnvironment();
  using _composer = id === chatB.id ? activeComposer() : undefined;
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${id}#factory-plan-change`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const requestBox = expect.element(page.getByTestId("factory-ideation-slot"));
  await (planning ? requestBox.toBeVisible() : requestBox.not.toBeVisible());
  await expect
    .element(page.getByLabelText(shown).or(page.getByText(shown)).first())
    .toBeInTheDocument();
  expect(chatBoxFrame()).toBe(true);
});
