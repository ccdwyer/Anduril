import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render as renderInTab } from "../../../test/render";
import { PmQuestionsCard } from "./PmQuestionsCard";
import { FactoryIdeationSlot } from "./FactoryIdeationSlot";
import { clearUnsentInputEnvironment, unsentKey } from "./unsentInput";
import { useNewRequestPage } from "./useNewRequestPage";

// Each render is a fresh tab: unsent text typed in one case must not appear in the next.
const render: typeof renderInTab = (...args) => {
  clearUnsentInputEnvironment(EnvironmentId.make("local"));
  return renderInTab(...args);
};

const fixture = vi.hoisted(() => ({
  actor: "alice",
  board: {} as { data?: { workItems: { requestId: string }[] }; error?: string },
  writable: true,
  scopeChecking: false,
  unanswered: false,
  platform: "web",
  revision: 1,
  identityError: false,
  requestAccess: { steer: "allowed", approve: "allowed" },
  accessError: false,
  accessActor: "alice",
  refreshAccess: vi.fn(),
  cached: false,
  failure: "",
  stoppedChat: null as { mode: string; setBy: string | null } | null,
  draft: null as { sessionId: string; versionNumber: number; drafts: unknown[] } | null,
  discussions: null as unknown[] | null,
  savedAnswer: null as string | null,
  recommended: null as string | null,
  previousAnswer: {} as Record<string, unknown>,
  noteSession: "",
  budget: "set" as "set" | "none" | "failed",
  brief: "Welcome returning customers above the sign-in button.",
  question: "Which exact words should appear on the web start screen?",
  correcting: false,
  specQuestion: false,
  approved: false,
  displayOnly: false,
  approvalDigest: "a".repeat(64) as string | null,
  refresh: vi.fn(),
  submit: vi.fn(),
  start: vi.fn(),
  accept: vi.fn(),
  approve: vi.fn(),
  submitAccess: "role_required",
  phones: undefined as string[] | undefined,
  roles: ["pm"],
  projectSetup: undefined as Record<string, unknown> | undefined,
  mobileVerifiers: undefined as Record<"ios" | "android", string | null> | undefined,
  queue: vi.fn(),
  idleBuilder: undefined as string | undefined,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => fixture.writable,
  useEnvironmentScopeDenied: () => !fixture.writable && !fixture.scopeChecking,
}));
vi.mock("../fleet/fleetRpc", () => ({
  factoryRolesEnvironment: {
    whoami: () => "identity",
    listProjectMembers: ({ input }: { input: { readinessFor?: string } }) =>
      input.readinessFor ? "setup" : "access",
  },
}));
vi.mock(import("../intake/ChatIntake"), async (original) => ({
  ...(await original()),
  ChatIntake: ({ quick }) => (
    <span
      data-testid="approved-queue"
      data-queued-id={quick?.queuedWorkItemId}
      data-queue-failure={JSON.stringify(quick?.queueFailure)}
    >
      {quick?.hash}
    </span>
  ),
}));
vi.mock(import("../intake/intakeRpc"), async (original) => ({
  ...(await original()),
  submitManualPmPush: fixture.queue,
  factoryIntakeEnvironment: { listWorkItems: () => "board" } as never,
}));
vi.mock("./ideationRpc", () => ({
  factoryIdeationEnvironment: { getSession: () => "request" },
  submitFactoryIdeationAnswers: fixture.submit,
  startFactoryIdeationSession: fixture.start,
  acceptFactoryIdeationVersion: fixture.accept,
  approveFactoryIdeationDrafts: fixture.approve,
}));
vi.mock(import("../org/orgRpc"), async (original) => {
  const rpc = await original();
  return {
    ...rpc,
    factoryOrgEnvironment: {
      ...rpc.factoryOrgEnvironment,
      getBudgetUsage: (() => "budget") as never,
    },
  };
});
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (key: string) => {
    const common = { refresh: fixture.refresh, isPending: false };
    if (key === "board") return { ...common, ...fixture.board };
    if (key === "budget" && fixture.budget === "failed") return { ...common, error: "Offline" };
    if (key === "budget")
      return {
        ...common,
        data: {
          projectBudget: fixture.budget === "set" && {
            projectId: "alpha",
            scopeKind: "project",
            budgetId: "limit",
            spentCostUsd: 0.00015,
            cap: { maxCostUsd: 10 },
          },
        },
      };
    if (key === "identity")
      return {
        ...common,
        data: fixture.identityError
          ? null
          : { principal: { actorId: fixture.actor, rolesByProject: { alpha: fixture.roles } } },
        error: fixture.identityError ? "Offline" : null,
      };
    if (key === "setup") return { ...common, error: null, data: fixture.projectSetup };
    if (key === "access")
      return {
        ...common,
        refresh: fixture.refreshAccess,
        error: fixture.accessError ? "Offline" : null,
        data: {
          submission: {
            projectId: "alpha",
            actorId: fixture.accessActor,
            access: fixture.submitAccess,
          },
          requestAccess: fixture.requestAccess,
          ...(fixture.idleBuilder ? { idleBuilder: fixture.idleBuilder } : {}),
          ...(fixture.phones
            ? { projectProducts: { choice: "phone", phones: fixture.phones, updatedAtMs: 1 } }
            : {}),
          ...(fixture.mobileVerifiers ? { mobileVerifiers: fixture.mobileVerifiers } : {}),
        },
      };
    if (fixture.failure && !fixture.cached)
      return {
        ...common,
        failure: {
          reason: fixture.failure,
          ...(fixture.stoppedChat ? { stoppedChat: fixture.stoppedChat } : {}),
        },
        isPending: fixture.failure === "pending",
      };
    return {
      ...common,
      error: fixture.failure || null,
      failure: fixture.failure ? { reason: fixture.failure } : null,
      data: {
        session: {
          sessionId: "session",
          projectId: "alpha",
          requestId: "chat",
          ownerActorId: "alice",
          stage: fixture.approved
            ? "ready_for_build"
            : fixture.draft
              ? "draft"
              : fixture.correcting
                ? "revise"
                : "discuss",
          ...(fixture.approved
            ? {
                frozenCriteriaSha256: fixture.approvalDigest,
                frozenCriteria: [
                  {
                    criterionId: "banner",
                    platform: "web",
                    title: "Banner",
                    expectedObservations: ["Secure checkout"],
                  },
                  ...(fixture.displayOnly
                    ? [
                        {
                          criterionId: "visible",
                          platform: "web",
                          title: "After tapping Save it shows Saved",
                          setup: "Open the candidate build.",
                          steps: ["Inspect the start screen."],
                          expectedObservations: ['Displays "Saved"'],
                        },
                      ]
                    : []),
                ],
              }
            : {}),
          currentVersion: fixture.draft ? 2 : fixture.correcting || fixture.unanswered ? 0 : 1,
          intentRevision: fixture.revision,
          annotations: fixture.correcting
            ? [{ annotationId: "review-ios", intentRevision: 0, historical: false }]
            : [],
          versions: fixture.draft
            ? [
                {
                  stage: "draft",
                  versionId: "draft-v2",
                  sessionId: fixture.draft.sessionId,
                  versionNumber: fixture.draft.versionNumber,
                  content: { drafts: fixture.draft.drafts },
                },
              ]
            : (fixture.discussions ?? []),
          engineerNotes: fixture.noteSession
            ? [{ sessionId: fixture.noteSession, text: "Reviewed in chat" }]
            : [],
          yoloSensitive: [],
          questions: fixture.noteSession
            ? []
            : [
                {
                  questionId: "visible-ios-0",
                  text: "Previous wording",
                  status: "answered",
                  ...fixture.previousAnswer,
                },
                ...(fixture.specQuestion
                  ? [
                      {
                        questionId: "scope-1",
                        text: "Which pages change?",
                        status: "open",
                        audience: "product",
                        ownerDecides: true,
                      },
                    ]
                  : []),
                ...(fixture.correcting || fixture.specQuestion
                  ? []
                  : [
                      {
                        questionId: `visible-${fixture.platform}-${fixture.revision}`,
                        text: fixture.question,
                        whyItMatters: fixture.brief,
                        recommended: fixture.recommended,
                        answerText: fixture.savedAnswer,
                        status:
                          fixture.approved || fixture.draft || fixture.discussions
                            ? "answered"
                            : "open",
                        audience: "product",
                        ownerDecides: true,
                      },
                    ]),
              ],
        },
      },
    };
  },
}));
const originalBrief = fixture.brief;
const slot = () => (
  <div className="max-w-md bg-background p-3 text-foreground">
    <FactoryIdeationSlot
      defaultOpen
      environmentId={EnvironmentId.make("local")}
      projectId={ProjectId.make("alpha")}
      requestId={FactoryRequestId.make("chat")}
    />
  </div>
);

it.each([
  ["no request yet", "alpha", { data: { workItems: [] } }, true],
  ["a request list still loading", "alpha", {}, true],
  ["a request that exists", "alpha", { data: { workItems: [{ requestId: "chat" }] } }, false],
  ["a request list that failed", "alpha", { error: "Offline" }, false],
  ["a member who cannot make requests", "beta", {}, false],
])("tells the New request page apart for %s", async (_, project, board, expected) => {
  const Page = () =>
    String(
      useNewRequestPage({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make(project),
        lineage: { rootThreadId: FactoryRequestId.make("chat") },
      }),
    );
  fixture.board = board;
  try {
    await using screen = await render(<Page />);
    expect(screen.container.textContent).toBe(String(expected));
  } finally {
    fixture.board = {};
  }
});

it("keeps a member's unsent answer across leaving the chat, never for another account, until sent", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.submit.mockClear();
  const answer = () => page.getByTestId("question-input-visible-web-1");
  try {
    {
      await using _screen = await render(slot());
      await answer().fill("Welcome back");
    }
    // Another account signed in to the same tab opens the same chat.
    fixture.actor = "bob";
    {
      await using _screen = await renderInTab(slot());
      expect(answer().query()).toBeNull();
      expect(document.body.textContent).not.toContain("Welcome back");
    }
    fixture.actor = "alice";
    {
      await using _screen = await renderInTab(slot());
      await expect.element(answer()).toHaveValue("Welcome back");
      fixture.submit.mockResolvedValueOnce(AsyncResult.success({}));
      await page.getByTestId("submit-answers-btn").click();
      await vi.waitFor(() => expect(fixture.submit).toHaveBeenCalledTimes(1));
    }
    // Sent text is not offered again, even while the server still shows the question open.
    {
      await using _screen = await renderInTab(slot());
      await expect.element(answer()).toHaveValue("");
    }
  } finally {
    fixture.unanswered = false;
    fixture.actor = "alice";
  }
});

const savedText = "t3code:factory-unsent-input:v1:" + unsentKey("local", "chat", "alice");
/** The page goes away and a new one starts with only what the browser stored. */
const reload = (change = (item: string) => item) => {
  window.dispatchEvent(new Event("pagehide"));
  const item = localStorage.getItem(savedText);
  clearUnsentInputEnvironment(EnvironmentId.make("local"));
  if (item !== null) localStorage.setItem(savedText, change(item));
};
const otherTab = (change: () => void) => {
  change();
  window.dispatchEvent(new StorageEvent("storage", { key: savedText }));
};

it("keeps a first brief across a reload, for this person only, until it is sent", async () => {
  fixture.actor = "alice";
  fixture.failure = "not_found";
  const brief = () => page.getByTestId("factory-ideation-brief");
  try {
    {
      await using _screen = await render(slot());
      await brief().fill("Show Free shipping");
      await page.getByRole("radio", { name: "Android" }).click();
    }
    reload();
    fixture.actor = "bob";
    {
      await using _screen = await renderInTab(slot());
      await expect.element(brief()).toHaveValue("");
    }
    fixture.actor = "alice";
    {
      fixture.failure = "pending";
      await using screen = await renderInTab(slot());
      expect(brief().query()).toBeNull();
      fixture.failure = "not_found";
      await screen.rerender(slot());
      await expect.element(brief()).toHaveValue("Show Free shipping");
      await expect.element(page.getByRole("radio", { name: "Android" })).toBeChecked();
      await brief().fill("x".repeat(2049));
    }
    reload();
    {
      await using _screen = await renderInTab(slot());
      await expect.element(brief()).toHaveValue("x".repeat(2049));
      await expect.element(page.getByText(/^Shorten the brief to 2,048 characters/)).toBeVisible();
      await expect.element(page.getByTestId("factory-ideation-start-btn")).toBeDisabled();
      await brief().fill("x".repeat(100_001));
      window.dispatchEvent(new Event("pagehide"));
      expect(localStorage.getItem(savedText)).toBeNull();
      await expect.element(brief()).toHaveValue("x".repeat(100_001));
      await brief().fill("Show Free shipping");
    }
    reload();
    {
      await using screen = await renderInTab(slot());
      await expect.element(brief()).toHaveValue("Show Free shipping");
      fixture.brief = "Show Free shipping";
      fixture.platform = "android";
      fixture.failure = "";
      await screen.rerender(slot());
      await vi.waitFor(() => expect(localStorage.getItem(savedText)).toBeNull());
    }
  } finally {
    fixture.brief = originalBrief;
    fixture.platform = "web";
    fixture.failure = "";
    fixture.actor = "alice";
  }
});

it("follows the tab that typed last and clears a sent brief in both", async () => {
  fixture.actor = "alice";
  fixture.failure = "not_found";
  const brief = () => page.getByTestId("factory-ideation-brief");
  try {
    await using _screen = await render(slot());
    await brief().fill("First tab");
    reload();
    const item = localStorage.getItem(savedText) ?? "";
    await act(async () =>
      otherTab(() => localStorage.setItem(savedText, item.replace("First tab", "Second tab"))),
    );
    await expect.element(brief()).toHaveValue("Second tab");
    await brief().fill("First tab again");
    // Typed here after the other tab, so its older text does not replace this.
    await act(async () => otherTab(() => localStorage.setItem(savedText, item)));
    await expect.element(brief()).toHaveValue("First tab again");
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.getItem(savedText)).toContain("First tab again");
    fixture.refresh.mockClear();
    await act(async () => otherTab(() => localStorage.removeItem(savedText)));
    await expect.element(brief()).toHaveValue("");
    expect(fixture.refresh).toHaveBeenCalledOnce();
  } finally {
    fixture.failure = "";
  }
});

it("brings answers back after a reload only while the same questions are open", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  const answer = () => page.getByTestId(`question-input-visible-web-${fixture.revision}`);
  try {
    {
      await using _screen = await render(slot());
      await answer().fill("Welcome back");
    }
    reload();
    {
      await using _screen = await renderInTab(slot());
      await expect.element(answer()).toHaveValue("Welcome back");
    }
    reload();
    fixture.revision = 2;
    {
      await using _screen = await renderInTab(slot());
      await expect.element(answer()).toHaveValue("");
    }
    expect(localStorage.getItem(savedText)).toBeNull();
  } finally {
    fixture.revision = 1;
  }
});

it("drops text saved over 30 days ago and still works when the browser blocks storage", async () => {
  fixture.actor = "alice";
  fixture.failure = "not_found";
  const brief = () => page.getByTestId("factory-ideation-brief");
  try {
    {
      await using _screen = await render(slot());
      await brief().fill("An old idea");
    }
    reload((item) =>
      item.replace(/"savedAt":(\d+)/, (_, at) => `"savedAt":${Number(at) - 31 * 86_400_000}`),
    );
    {
      await using _screen = await renderInTab(slot());
      await expect.element(brief()).toHaveValue("");
      expect(localStorage.getItem(savedText)).toBeNull();
    }
    using _blocked = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    {
      await using _screen = await renderInTab(slot());
      await brief().fill("Only in this tab");
    }
    window.dispatchEvent(new Event("pagehide"));
    {
      await using _screen = await renderInTab(slot());
      await expect.element(brief()).toHaveValue("Only in this tab");
    }
  } finally {
    fixture.failure = "";
  }
});

it("keeps unsent full-spec answers across leaving the chat, never for another account, until sent", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.specQuestion = true;
  fixture.submit.mockClear();
  const answer = () => page.getByTestId("question-input-scope-1");
  try {
    {
      await using _screen = await render(slot());
      await answer().fill("Checkout and cart");
    }
    fixture.actor = "bob";
    {
      await using _screen = await renderInTab(slot());
      expect(document.body.textContent).not.toContain("Checkout and cart");
    }
    fixture.actor = "alice";
    {
      await using _screen = await renderInTab(slot());
      await expect.element(answer()).toHaveValue("Checkout and cart");
      fixture.submit.mockResolvedValueOnce(AsyncResult.success({}));
      await page.getByTestId("submit-answers-btn").click();
      await vi.waitFor(() => expect(fixture.submit).toHaveBeenCalledTimes(1));
      expect(fixture.submit.mock.calls[0]?.[2].answers).toEqual([
        { questionId: "scope-1", answerText: "Checkout and cart" },
      ]);
    }
    {
      await using _screen = await renderInTab(slot());
      await expect.element(answer()).toHaveValue("");
    }
  } finally {
    fixture.specQuestion = false;
    fixture.actor = "alice";
  }
});

it("places keyboard input in the brief and then the single wording question from New request", async () => {
  fixture.actor = "alice";
  fixture.failure = "not_found";
  try {
    const plan = () => (
      <FactoryIdeationSlot
        environmentId={EnvironmentId.make("local")}
        projectId={ProjectId.make("alpha")}
        requestId={FactoryRequestId.make("chat")}
      />
    );
    await using screen = await render(plan(), { router: "/local/chat#factory-plan-change" });
    const brief = screen.getByTestId("factory-ideation-brief");
    expect(brief.query()).not.toBeNull();
    expect(screen.container.textContent).toContain("choose “Add ticket”");
    expect(brief.element()).toHaveFocus();
    await brief.fill(fixture.brief);
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await screen.getByTestId("factory-ideation-start-btn").click();
    fixture.failure = "";
    fixture.unanswered = true;
    await screen.rerender(plan());
    expect(screen.getByTestId("question-input-visible-web-1").element()).toHaveFocus();
    await screen.getByTestId("edit-brief-btn").click();
    expect(brief.element()).toHaveFocus();
  } finally {
    fixture.start.mockClear();
    fixture.unanswered = false;
    fixture.failure = "";
  }
});

const websiteSetup = (more: Record<string, unknown> = {}) => ({
  readiness: { actorId: "alice", projectId: "alpha", webBuild: "configured" },
  ...more,
});

it.each([
  ["saved", "owner", websiteSetup({ projectProducts: { choice: "web", phones: [] } })],
  ["guessed", "owner", websiteSetup()],
  ["guessed", "pm", websiteSetup()],
] as const)("asks for no platform on a %s website project (%s)", async (known, role, setup) => {
  fixture.failure = "not_found";
  fixture.roles = [role];
  fixture.projectSetup = setup;
  fixture.mobileVerifiers = { ios: "missing", android: "missing" };
  fixture.start.mockReset().mockResolvedValue(AsyncResult.success({}));
  try {
    await using screen = await render(slot());
    const radios = screen.getByRole("radio");
    await screen.getByTestId("factory-ideation-brief").fill(fixture.brief);
    expect(radios.query()).toBeNull();
    expect(screen.container.textContent).not.toContain("Choose a platform");
    const note = screen.getByText("This will be built as a website.");
    const change = screen.getByText("Change", { exact: true });
    if (known === "saved") {
      expect(note.query()).toBeNull();
      expect(change.query()).toBeNull();
    } else await expect.element(note).toBeVisible();
    await screen.getByTestId("factory-ideation-start-btn").click();
    expect(fixture.start.mock.calls[0]?.[2]).toEqual({
      projectId: "alpha",
      requestId: "chat",
      brief: fixture.brief,
      platform: "web",
    });
    if (known === "guessed" && role === "owner")
      expect(change.element().getAttribute("href")).toMatch(/section=board.*#factory-products$/);
    if (role === "pm") {
      // Only an owner can change the project type, so anyone else corrects this request here.
      await screen.getByTestId("factory-ideation-brief").fill(fixture.brief);
      await change.click();
      expect(radios.elements()).toHaveLength(3);
      await expect.element(screen.getByRole("radio", { name: "Web" })).toHaveFocus();
      await expect.element(screen.getByTestId("factory-ideation-brief")).toHaveValue(fixture.brief);
    }
  } finally {
    fixture.failure = "";
    fixture.roles = ["pm"];
    fixture.projectSetup = undefined;
    fixture.mobileVerifiers = undefined;
    fixture.start.mockReset();
  }
});

it.each([
  ["types", websiteSetup(), "missing"],
  ["picks iOS", websiteSetup(), "missing"],
  ["has a phone check", websiteSetup(), "worker"],
  [
    "has a phone project",
    { readiness: { ...websiteSetup().readiness, webBuild: "missing", suggestedProducts: "phone" } },
    "missing",
  ],
  [
    "sees another member's setup",
    { readiness: { ...websiteSetup().readiness, actorId: "bob" } },
    "missing",
  ],
] as const)("keeps the platform choices when someone %s", async (what, setup, ios) => {
  fixture.failure = "not_found";
  fixture.mobileVerifiers = { ios, android: "missing" };
  const early = what === "types" || what === "picks iOS";
  // The answer about the project arrives after they started.
  fixture.projectSetup = early ? undefined : setup;
  try {
    await using screen = await render(slot());
    const radios = screen.getByRole("radio");
    if (what === "types") await screen.getByTestId("factory-ideation-brief").fill("Show");
    if (what === "picks iOS") await screen.getByRole("radio", { name: "iOS" }).click();
    const before = radios.elements().length;
    fixture.projectSetup = setup;
    await screen.rerender(slot());
    expect(before).toBeGreaterThan(1);
    expect(radios.elements()).toHaveLength(before);
    expect(screen.container.textContent).toContain("Choose a platform");
    if (what === "picks iOS")
      await expect.element(screen.getByRole("radio", { name: "iOS" })).toBeChecked();
  } finally {
    fixture.failure = "";
    fixture.projectSetup = undefined;
    fixture.mobileVerifiers = undefined;
  }
});

it("shows Review wording above the chat footer without a second scroll on a phone", async () => {
  const { innerWidth, innerHeight } = window;
  fixture.failure = "not_found";
  try {
    await page.viewport(390, 844);
    const chat = () => (
      <div className="fixed inset-x-3 bottom-24 max-h-[50dvh] overflow-y-auto">
        <div className="h-20">Factory board and build review</div>
        <FactoryIdeationSlot
          environmentId={EnvironmentId.make("local")}
          projectId={ProjectId.make("alpha")}
          requestId={FactoryRequestId.make("chat")}
        />
        <div className="h-40">Other chat tools</div>
      </div>
    );
    await using screen = await render(chat(), { router: "/local/chat#factory-plan-change" });
    await screen.getByTestId("factory-ideation-brief").fill(fixture.brief);
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await screen.getByTestId("factory-ideation-start-btn").click();
    fixture.failure = "";
    fixture.unanswered = true;
    await screen.rerender(chat());
    await screen.getByTestId("question-input-visible-web-1").fill("Secure checkout");
    const review = screen.getByTestId("submit-answers-btn").element();
    const rect = review.getBoundingClientRect();
    expect(
      review.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 2)),
    ).toBe(true);
  } finally {
    fixture.start.mockClear();
    fixture.unanswered = false;
    fixture.failure = "";
    await page.viewport(innerWidth, innerHeight);
  }
});

it("keeps an oversized pasted brief intact until the PM shortens it", async () => {
  const { innerWidth, innerHeight } = window;
  fixture.failure = "not_found";
  try {
    await page.viewport(375, 667);
    await using screen = await render(slot());
    const brief = screen.getByTestId("factory-ideation-brief");
    const submit = screen.getByTestId("factory-ideation-start-btn");
    const allowed = "a".repeat(2048);
    const pasted = allowed + " Keep the sign-in button.";
    await brief.fill(pasted);
    expect(brief.element()).toHaveValue(pasted);
    expect(brief.element()).toHaveAttribute("aria-invalid", "true");
    expect(submit.element()).toBeDisabled();
    const alert = screen.getByRole("alert").element();
    expect(alert.textContent).toContain("2,048");
    const panel = screen.getByTestId("factory-ideation-empty").element();
    expect(alert.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      panel.getBoundingClientRect().bottom,
    );
    await brief.fill(" " + allowed + " ");
    expect(submit.element()).toBeEnabled();
    expect(screen.getByRole("alert").query()).toBeNull();
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await submit.click();
    expect(fixture.start.mock.calls[0]?.[2].brief).toBe(allowed);
  } finally {
    fixture.start.mockClear();
    fixture.failure = "";
    await page.viewport(innerWidth, innerHeight);
  }
});

it("keeps a fresh PM brief while either request permission is blocked, independent of queue access", async () => {
  fixture.failure = "not_found";
  fixture.actor = "alice";
  fixture.start.mockClear();
  try {
    await using screen = await render(slot());
    const brief = screen.getByTestId("factory-ideation-brief");
    const start = screen.getByTestId("factory-ideation-start-btn");
    await brief.fill("Rename the checkout banner");
    await screen.getByRole("radio", { name: "Android" }).click();
    expect(start.element()).toBeEnabled();
    for (const blocked of ["role_required", "unavailable", "read_only"]) {
      for (const permission of ["steer", "approve"]) {
        fixture.requestAccess = { steer: "allowed", approve: "allowed", [permission]: blocked };
        await screen.rerender(slot());
        expect(start.element()).toBeDisabled();
        expect(brief.element()).toHaveValue("Rename the checkout banner");
      }
    }
    fixture.requestAccess = { steer: "allowed", approve: "allowed" };
    fixture.accessActor = "other";
    await screen.rerender(slot());
    expect(start.element()).toBeDisabled();
    fixture.accessActor = "alice";
    fixture.accessError = true;
    await screen.rerender(slot());
    expect(start.element()).toBeDisabled();
    fixture.refreshAccess.mockClear();
    await screen.getByRole("button", { name: "Refresh", exact: true }).click();
    expect(fixture.refreshAccess).toHaveBeenCalledOnce();
    expect(fixture.start).not.toHaveBeenCalled();
    fixture.accessError = false;
    await screen.rerender(slot());
    expect(start.element()).toBeEnabled();
    expect(brief.element()).toHaveValue("Rename the checkout banner");
    expect(screen.getByRole("radio", { name: "Android" }).element()).toBeChecked();
    fixture.refreshAccess.mockClear();
    fixture.start.mockResolvedValueOnce(AsyncResult.fail({ reason: "not_permitted" }));
    fixture.requestAccess.steer = "role_required";
    await start.click();
    expect(fixture.refreshAccess).toHaveBeenCalledOnce();
    expect(start.element()).toBeDisabled();
    expect(screen.container.textContent).not.toContain("The change was not confirmed");
    expect(brief.element()).toHaveValue("Rename the checkout banner");
    // Refresh members in the surrounding chat updates this same roster.
    fixture.requestAccess.steer = "allowed";
    await screen.rerender(slot());
    expect(start.element()).toBeEnabled();
    expect(screen.container.textContent).not.toContain("The change was not confirmed");
  } finally {
    fixture.start.mockClear();
    fixture.requestAccess = { steer: "allowed", approve: "allowed" };
    fixture.accessError = false;
    fixture.accessActor = "alice";
    fixture.failure = "";
  }
});

it("keeps a PM's brief and wording while the connection is read-only and blocks approval", async () => {
  fixture.failure = "not_found";
  try {
    await using screen = await render(slot());
    const brief = screen.getByTestId("factory-ideation-brief");
    await brief.fill("Rename the checkout banner");
    fixture.writable = false;
    await screen.rerender(slot());
    expect(screen.container.textContent).toContain("read-only connection");
    expect(screen.getByTestId("factory-ideation-start-btn").element()).toBeDisabled();
    expect(brief.element()).toBeDisabled();
    // Access that is still loading is not a denial.
    fixture.scopeChecking = true;
    await screen.rerender(slot());
    expect(screen.container.textContent).toContain("Checking access…");
    expect(screen.container.textContent).not.toContain("read-only connection");
    expect(brief.element()).toHaveValue("Rename the checkout banner");
    fixture.scopeChecking = false;
    fixture.writable = true;
    await screen.rerender(slot());
    expect(brief.element()).toHaveValue("Rename the checkout banner");
    fixture.failure = "";
    await screen.rerender(slot());
    expect(brief.element()).toHaveValue("Rename the checkout banner");
    await screen.getByRole("button", { name: "Cancel", exact: true }).click();
    const answer = screen.getByTestId("question-input-visible-web-1");
    await answer.fill("Pay now");
    fixture.writable = false;
    await screen.rerender(slot());
    expect(screen.container.textContent).toContain("read-only connection");
    expect(answer.element()).toBeDisabled();
    expect(screen.getByTestId("submit-answers-btn").element()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Refresh request" }).element()).toBeEnabled();
    fixture.writable = true;
    await screen.rerender(slot());
    expect(answer.element()).toHaveValue("Pay now");
    fixture.writable = false;
    fixture.discussions = [
      {
        sessionId: "session",
        stage: "discuss",
        versionNumber: 1,
        versionId: "review",
        content: { summary: "Pay now" },
      },
    ];
    await screen.rerender(slot());
    expect(screen.getByTestId("accept-version-btn").element()).toBeDisabled();
    fixture.draft = {
      sessionId: "session",
      versionNumber: 2,
      drafts: [{ id: "change", title: "Pay now" }],
    };
    await screen.rerender(slot());
    expect(screen.getByTestId("approve-drafts-btn").element()).toBeDisabled();
  } finally {
    fixture.failure = "";
    fixture.writable = true;
    fixture.discussions = null;
    fixture.draft = null;
  }
});

it("keeps the PM's own wording intact while guiding a new request in the selected language", async () => {
  fixture.failure = "pending";
  const originalQuestion = fixture.question;
  try {
    await using screen = await render(slot(), { locale: "es" });
    expect(screen.container.textContent).toContain("Buscando preguntas sin responder");
    fixture.failure = "store";
    await screen.rerender(slot());
    expect(screen.container.textContent).toContain("Comprueba tu conexión");
    fixture.failure = "not_permitted";
    await screen.rerender(slot());
    expect(screen.container.textContent).toContain("Abre el chat original");
    fixture.failure = "not_found";
    await screen.rerender(slot());
    expect(screen.getByTestId("factory-ideation-start-btn").element().textContent).toBe(
      "Continuar a las preguntas",
    );
    expect(
      screen.getByTestId("factory-ideation-brief").element().getAttribute("placeholder"),
    ).toContain("Envío gratis");
    fixture.failure = "";
    await screen.rerender(slot());
    const answer = screen.getByTestId("question-input-visible-web-1");
    expect(answer.element().getAttribute("aria-label")).toContain("¿Qué palabras exactas");
    expect(screen.getByTestId("pm-questions-card").element().textContent).not.toContain("1 open");
    expect(screen.getByTestId("pm-questions-card").element().textContent).toContain(
      "256 caracteres",
    );
    await answer.fill("Bienvenue !");
    expect(answer.element()).toHaveValue("Bienvenue !");
    expect(screen.getByTestId("submit-answers-btn").element().textContent).toBe("Aceptar y fijar");
    expect(screen.getByTestId("pm-questions-card").element().textContent).toContain(
      "Welcome returning customers above the sign-in button.",
    );
    fixture.question = "Confirm the text above the payment method.";
    await screen.rerender(slot());
    expect(answer.element().getAttribute("aria-label")).toBe(fixture.question);
    const summary = 'Display "Bienvenue !" on the web start screen.';
    fixture.discussions = [
      { sessionId: "session", versionNumber: 1, stage: "discuss", content: { summary } },
    ];
    await screen.rerender(slot());
    const version = screen.getByTestId("pm-version-accept-card").element();
    expect(version.textContent).toContain(summary);
    expect(version.textContent).toContain("Propuesta · versión 1");
    expect(screen.getByTestId("accept-version-btn").element().textContent).toBe(
      "Aceptar versión 1",
    );
    fixture.draft = {
      sessionId: "session",
      versionNumber: 2,
      drafts: [{ id: "change", title: "Keep this title", summary }],
    };
    await screen.rerender(slot());
    expect(screen.getByTestId("factory-ideation-panel").element().textContent).toContain(
      "Etapa: Borrador de tareas",
    );
    expect(screen.getByTestId("pm-draft-approve-card").element().textContent).toContain(summary);
    expect(screen.getByTestId("approve-drafts-btn").element().textContent).toBe(
      "Aprobar tareas seleccionadas (1)",
    );
  } finally {
    fixture.draft = null;
    fixture.discussions = null;
    fixture.question = originalQuestion;
    fixture.failure = "";
  }
});

it("resumes the current question, keeps unsent text across collapse and failure, and isolates authors", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.submit.mockResolvedValueOnce(AsyncResult.initial(false));
  await using screen = await render(slot());
  const answer = screen.getByTestId("question-input-visible-web-1");
  const send = screen.getByTestId("submit-answers-btn");
  expect(screen.getByText("Previous wording").query()).toBeNull();
  expect(screen.getByTestId("accept-version-btn").query()).toBeNull();
  await answer.fill('Say "Hello"');
  await expect.element(send).toBeDisabled();
  await answer.fill("Welcome back");
  await screen.getByTestId("factory-ideation-toggle").click();
  await screen.getByTestId("factory-ideation-toggle").click();
  await expect.element(answer).toHaveValue("Welcome back");
  await send.click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(answer).toHaveValue("Welcome back");
  expect(fixture.submit.mock.calls[0]?.[2]).toEqual({
    sessionId: "session",
    answers: [{ questionId: "visible-web-1", answerText: "Welcome back" }],
  });
  fixture.actor = "bob";
  await screen.rerender(slot());
  expect(answer.query()).toBeNull();
  expect(screen.getByText(/Welcome returning/).query()).toBeNull();
});

it("starts the wording from the text the brief quotes and still waits for the PM to confirm it", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.brief = "Show \u201cOpen 9 to 5\u201d above the sign-in button.";
  fixture.recommended = "Open 9 to 5";
  fixture.submit.mockClear().mockResolvedValueOnce(AsyncResult.initial(false));
  try {
    await using screen = await render(slot());
    const answer = screen.getByTestId("question-input-visible-web-1");
    await expect.element(answer).toHaveValue("Open 9 to 5");
    expect(screen.getByTestId("question-recommended-visible-web-1").query()).toBeNull();
    expect(fixture.submit).not.toHaveBeenCalled();
    await screen.getByTestId("submit-answers-btn").click();
    expect(fixture.submit.mock.calls[0]?.[2]).toEqual({
      sessionId: "session",
      answers: [{ questionId: "visible-web-1", answerText: "Open 9 to 5" }],
    });
  } finally {
    fixture.brief = "Welcome returning customers above the sign-in button.";
    fixture.recommended = null;
  }
});

it("says where the build will run when another computer is ready but builds still run here", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.submitAccess = "allowed";
  await using screen = await render(slot());
  await expect.element(screen.getByTestId("question-input-visible-web-1")).toBeVisible();
  expect(screen.getByRole("link", { name: "Choose where builds run" }).query()).toBeNull();
  fixture.idleBuilder = "Workshop";
  try {
    await screen.rerender(slot());
    await expect
      .element(screen.getByText(/^Builds run on this server\. Workshop is ready to build/))
      .toBeVisible();
    expect(
      screen.getByRole("link", { name: "Choose where builds run" }).element().getAttribute("href"),
    ).toContain("section=connections");
  } finally {
    fixture.idleBuilder = undefined;
    fixture.submitAccess = "role_required";
  }
});

it("tells a new request that quoted words become the exact text to check", async () => {
  fixture.actor = "alice";
  fixture.failure = "not_found";
  await using screen = await render(slot());
  await expect
    .element(screen.getByTestId("factory-ideation-brief"))
    .toHaveAttribute("placeholder", "Example: Show \u201cFree shipping\u201d above the cart.");
  await expect
    .element(screen.getByText(/Put the exact words you want to see in quotes/))
    .toBeVisible();
});

const SCOPE_NOTE =
  "Checks only that this text is visible on the start screen. No tap, save or reload is tested.";

it("freezes a human criterion without claiming a browser check", async () => {
  const question = fixture.question;
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.question = "What result should a person look for in this build?";
  fixture.submit
    .mockClear()
    .mockResolvedValueOnce(AsyncResult.success({ session: { currentVersion: 1 } }));
  fixture.accept.mockClear().mockResolvedValueOnce(AsyncResult.success({ session: {} }));
  try {
    await using screen = await render(slot());
    expect(screen.getByText("Planned checks on Web only").query()).toBeNull();
    expect(screen.getByRole("radio", { name: "Text on the start screen" }).query()).toBeNull();
    await screen.getByTestId("question-input-visible-web-1").fill("Show usage");
    await expect
      .element(screen.getByTestId("guided-criterion"))
      .toHaveTextContent(fixture.brief + " · Show usage");
    await screen.getByTestId("submit-answers-btn").click();
    await vi.waitFor(() => expect(fixture.accept).toHaveBeenCalledOnce());
    expect(fixture.accept.mock.calls[0]![2].shownCriterion.expectedObservations).toEqual([
      "Show usage",
    ]);
  } finally {
    fixture.unanswered = false;
    fixture.question = question;
  }
});

it("freezes exactly the criterion on screen with one deliberate click", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.submit
    .mockClear()
    .mockResolvedValueOnce(AsyncResult.success({ session: { currentVersion: 1 } }));
  fixture.accept.mockClear().mockResolvedValueOnce(AsyncResult.success({ session: {} }));
  fixture.approve.mockClear();
  try {
    await using screen = await render(slot());
    expect(screen.getByTestId("guided-criterion").query()).toBeNull();
    await screen.getByTestId("question-input-visible-web-1").fill("Open 9 to 5");
    const shown = screen.getByTestId("guided-criterion");
    await expect.element(shown).toBeVisible();
    const onScreen = shown.element().textContent;
    // A display check must not read as a tested action (QA-02).
    await expect
      .element(screen.getByTestId("guided-criterion-scope"))
      .toHaveTextContent(SCOPE_NOTE);
    const send = screen.getByTestId("submit-answers-btn");
    await expect.element(send).toHaveTextContent("Accept and freeze");
    expect(fixture.accept).not.toHaveBeenCalled();
    await send.click();
    await vi.waitFor(() => expect(fixture.accept).toHaveBeenCalledOnce());
    const input = fixture.accept.mock.calls[0]![2];
    expect(input).toMatchObject({ sessionId: "session", stage: "discuss", versionNumber: 1 });
    const { title, platform, expectedObservations } = input.shownCriterion;
    expect(onScreen).toBe([title, platform, ...expectedObservations].join(" · "));
    expect(title).toBe(fixture.brief);
    expect(fixture.approve).not.toHaveBeenCalled();
    // A plain brief starts on the display check but still offers the action shape (QA-02).
    expect(screen.getByRole("radio", { name: "Text on the start screen" }).element()).toBeChecked();
    expect(screen.getByRole("radio", { name: "After a button click" }).element()).toBeEnabled();
  } finally {
    fixture.unanswered = false;
  }
});

it("accepts and queues in one action when the PM may submit work, never before the freeze", async () => {
  const frozen = {
    sessionId: "session",
    projectId: "alpha",
    requestId: "chat",
    ownerActorId: "alice",
    intentRevision: 1,
    stage: "ready_for_build",
    frozenCriteriaSha256: "b".repeat(64),
    frozenCriteria: [
      {
        criterionId: "banner",
        platform: "web",
        title: "Banner",
        expectedObservations: ["Open 9 to 5"],
      },
    ],
  };
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.submitAccess = "allowed";
  fixture.approvalDigest = frozen.frozenCriteriaSha256;
  fixture.submit
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ session: { currentVersion: 1 } }));
  fixture.accept
    .mockReset()
    .mockResolvedValueOnce(AsyncResult.fail({ reason: "stale_version" }))
    .mockResolvedValue(AsyncResult.success({ session: frozen }));
  fixture.queue
    .mockReset()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue(
      AsyncResult.success({ deduplicated: false, workItem: { workItemId: "wi:one" } }),
    );
  try {
    await using screen = await render(slot());
    // The page accepts the quotes that the page before it asks for, also the curly ones a phone types.
    await screen.getByTestId("question-input-visible-web-1").fill("\u201cOpen 9 to 5\u201d");
    const send = screen.getByTestId("submit-answers-btn");
    await expect.element(send).toHaveTextContent("Accept and queue");
    expect(screen.container.textContent).toContain("$0.00015 spent of $10.00");
    expect(screen.container.textContent).toContain("so it's only known after the build.");
    // A refused freeze queues nothing.
    await send.click();
    await expect.element(screen.getByText(/Your wording was saved but not frozen\./)).toBeVisible();
    expect(fixture.queue).not.toHaveBeenCalled();
    // Frozen first, then queued with the input "Queue this work" sends for this revision.
    await screen.getByTestId("question-input-visible-web-1").fill("Open 9 to 5");
    await send.click();
    await vi.waitFor(() => expect(fixture.queue).toHaveBeenCalledOnce());
    expect(fixture.accept.mock.invocationCallOrder[1]!).toBeLessThan(
      fixture.queue.mock.invocationCallOrder[0]!,
    );
    const queued = {
      projectId: "alpha",
      requestId: "chat",
      title: "Banner",
      summary: "Open 9 to 5",
      severity: "medium",
      targetPlatforms: ["web"],
      clientSubmissionId: `brief-v1:1:${"b".repeat(64)}:approved:session`,
    };
    expect(fixture.queue.mock.calls[0]![2]).toEqual(queued);
    // The lost reply goes to the approved chat's Queue step, which retries this same submission.
    fixture.approved = true;
    await screen.rerender(slot());
    await expect
      .element(screen.getByTestId("approved-queue"))
      .toHaveAttribute("data-queue-failure", JSON.stringify("unknown"));
    fixture.approved = false;
    await screen.rerender(slot());
    await screen.getByTestId("question-input-visible-web-1").fill("Open 9 to 5");
    await send.click();
    await vi.waitFor(() => expect(fixture.queue).toHaveBeenCalledTimes(2));
    expect(fixture.queue.mock.calls[1]![2]).toEqual(queued);
    fixture.approved = true;
    await screen.rerender(slot());
    await expect
      .element(screen.getByTestId("approved-queue"))
      .not.toHaveAttribute("data-queue-failure");
    await expect
      .element(screen.getByTestId("approved-queue"))
      .toHaveAttribute("data-queued-id", "wi:one");
  } finally {
    fixture.unanswered = false;
    fixture.approved = false;
    fixture.submitAccess = "role_required";
    fixture.approvalDigest = "a".repeat(64);
    fixture.submit.mockReset();
    fixture.accept.mockReset();
    fixture.queue.mockReset();
  }
});

it("freezes the exact ordered steps for a removal request", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.brief = "Clear finished removes checked items";
  fixture.submit
    .mockClear()
    .mockResolvedValueOnce(AsyncResult.success({ session: { currentVersion: 1 } }));
  fixture.accept.mockClear().mockResolvedValueOnce(AsyncResult.success({ session: {} }));
  try {
    await using screen = await render(slot());
    expect(screen.getByRole("radio", { name: "Text is gone" }).element()).toBeChecked();
    await screen.getByTestId("question-button-visible-web-1").fill("Clear finished");
    await screen.getByTestId("question-input-visible-web-1").fill("Milk");
    await screen.getByRole("button", { name: "Add a step first" }).click();
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeDisabled();
    await screen.getByRole("textbox", { name: "Label for step 1" }).fill("Milk");
    const expected = 'Tick "Milk". Press button "Clear finished". Then "Milk" is gone.';
    await expect
      .element(screen.getByTestId("guided-criterion"))
      .toHaveTextContent(`${fixture.brief} · web · ${expected}`);
    await screen.getByTestId("submit-answers-btn").click();
    await vi.waitFor(() => expect(fixture.accept).toHaveBeenCalledOnce());
    expect(fixture.accept.mock.calls[0]![2].shownCriterion).toMatchObject({
      steps: ['Tick "Milk".', 'Press button "Clear finished".'],
      expectedObservations: [expected],
    });
  } finally {
    fixture.unanswered = false;
    fixture.brief = "Welcome returning customers above the sign-in button.";
  }
});

it("suggests that a person looks, says why, and freezes their sentence instead of words to find", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.brief = "Make the order button green";
  fixture.submit
    .mockClear()
    .mockResolvedValueOnce(AsyncResult.success({ session: { currentVersion: 1 } }));
  fixture.accept.mockClear().mockResolvedValueOnce(AsyncResult.success({ session: {} }));
  try {
    await using screen = await render(slot());
    const looks = screen.getByRole("radio", { name: "I’ll look at it myself" });
    const words = screen.getByRole("radio", { name: "Text on the start screen" });
    const input = screen.getByTestId("question-input-visible-web-1");
    const why = screen.getByText(/^Suggested because this is about how it looks\./);
    expect(looks.element()).toBeChecked();
    await expect.element(why).toBeVisible();
    // Nothing is frozen on the suggestion alone, and one click takes another check instead.
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeDisabled();
    await words.click();
    expect(why.query()).toBeNull();
    await input.fill("Order now");
    await looks.click();
    await expect.element(input).toHaveValue("");
    await input.fill('The "Order" button is green');
    await words.click();
    await expect.element(input).toHaveValue("Order now");
    await looks.click();
    await expect.element(input).toHaveValue('The "Order" button is green');
    await expect.element(screen.getByRole("button", { name: "Add ticket" })).toBeDisabled();
    await expect
      .element(screen.getByText("A change you look at yourself has to be its own request for now."))
      .toBeVisible();
    const expected =
      'The page opens without errors. A person looks for: The "Order" button is green';
    await expect
      .element(screen.getByTestId("guided-criterion"))
      .toHaveTextContent(`${fixture.brief} · web · ${expected}`);
    await screen.getByTestId("submit-answers-btn").click();
    await vi.waitFor(() => expect(fixture.accept).toHaveBeenCalledOnce());
    expect(fixture.accept.mock.calls[0]![2].shownCriterion).toMatchObject({
      steps: ["Open the start screen."],
      expectedObservations: [expected],
    });
  } finally {
    fixture.unanswered = false;
    fixture.brief = "Welcome returning customers above the sign-in button.";
  }
});

it("freezes the web button action the brief names, exactly as shown", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.brief = 'After clicking "Save", show "Saved" on the page.';
  fixture.submit
    .mockClear()
    .mockResolvedValueOnce(AsyncResult.success({ session: { currentVersion: 1 } }));
  fixture.accept.mockClear().mockResolvedValueOnce(AsyncResult.success({ session: {} }));
  try {
    await using screen = await render(slot());
    expect(screen.getByRole("radio", { name: "After a button click" }).element()).toBeChecked();
    await screen.getByTestId("question-input-visible-web-1").fill("Saved");
    // No button label yet: nothing can be frozen.
    expect(screen.getByTestId("guided-criterion").query()).toBeNull();
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeDisabled();
    await screen.getByTestId("question-button-visible-web-1").fill("Save");
    await screen.getByRole("checkbox", { name: "Still shows after reload" }).click();
    const shown = screen.getByTestId("guided-criterion");
    await expect
      .element(shown)
      .toHaveTextContent(
        `${fixture.brief} · web · After clicking "Save", the page shows "Saved" and still shows it after reload.`,
      );
    expect(screen.getByTestId("guided-criterion-scope").query()).toBeNull();
    const onScreen = shown.element().textContent;
    await screen.getByTestId("submit-answers-btn").click();
    await vi.waitFor(() => expect(fixture.accept).toHaveBeenCalledOnce());
    expect(fixture.submit.mock.calls[0]?.[2].answers).toEqual([
      { questionId: "visible-web-1", answerText: "Saved\nSave\nreload" },
    ]);
    const { title, platform, steps, expectedObservations } =
      fixture.accept.mock.calls[0]![2].shownCriterion;
    expect(steps).toEqual(['Click "Save".']);
    expect(onScreen).toBe([title, platform, ...expectedObservations].join(" · "));
  } finally {
    fixture.unanswered = false;
    fixture.brief = "Welcome returning customers above the sign-in button.";
  }
});

it("never turns a mobile action brief into a display check without the PM choosing it", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.platform = "ios";
  fixture.brief = 'After tapping "Save", show "Saved".';
  try {
    await using screen = await render(slot());
    await expect
      .element(
        screen.getByText(
          "Factory can check a button action only on web. Use the full spec, or describe a visible text change.",
        ),
      )
      .toBeVisible();
    expect(screen.getByRole("radio", { name: "After a button click" }).element()).toBeDisabled();
    await screen.getByTestId("question-input-visible-ios-1").fill("Saved");
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeDisabled();
    expect(screen.getByTestId("guided-criterion").query()).toBeNull();
    await screen.getByRole("radio", { name: "Text on the start screen" }).click();
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeEnabled();
    await expect
      .element(screen.getByTestId("guided-criterion-scope"))
      .toHaveTextContent(SCOPE_NOTE);
  } finally {
    fixture.unanswered = false;
    fixture.platform = "web";
    fixture.brief = "Welcome returning customers above the sign-in button.";
  }
});

it("says why a change was refused and who can act, keeping the typed wording", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.refresh.mockClear();
  try {
    await using screen = await render(slot());
    const answer = screen.getByTestId("question-input-visible-web-1");
    const send = screen.getByTestId("submit-answers-btn");
    await answer.fill("Open 9 to 5");
    for (const [refusal, copy] of [
      [{ reason: "stale_version" }, /Someone else changed this request/],
      [{ reason: "not_permitted" }, /Ask the person who started this request or a project owner/],
      [{ reason: "store" }, /tell the server administrator/],
      [
        { reason: "invalid_input", message: "Enter a brief of 1–2048 characters." },
        /Not saved: Enter a brief of 1–2048 characters\./,
      ],
    ] as const) {
      fixture.submit.mockResolvedValueOnce(AsyncResult.fail(refusal));
      await send.click();
      await expect.element(screen.getByText(copy)).toBeVisible();
      await expect.element(answer).toHaveValue("Open 9 to 5");
    }
    expect(fixture.refresh).not.toHaveBeenCalled();
    // The wording saved but the freeze was refused: say so and show the saved discussion.
    fixture.submit.mockResolvedValueOnce(AsyncResult.success({ session: { currentVersion: 1 } }));
    fixture.accept.mockClear().mockResolvedValueOnce(AsyncResult.fail({ reason: "stale_version" }));
    await send.click();
    await expect.element(screen.getByText(/Your wording was saved but not frozen\./)).toBeVisible();
    expect(fixture.refresh).toHaveBeenCalled();
  } finally {
    fixture.unanswered = false;
    fixture.submit.mockReset();
    fixture.accept.mockReset();
  }
});

it.each(["Secure checkout", "Other tab wording"])(
  "keeps a different unsent answer before reviewing the saved wording (%s)",
  async (saved) => {
    fixture.actor = "alice";
    fixture.failure = "";
    fixture.unanswered = true;
    try {
      await using screen = await render(slot());
      await screen.getByTestId("question-input-visible-web-1").fill(" Secure checkout ");
      fixture.unanswered = false;
      fixture.savedAnswer = saved;
      fixture.discussions = [
        { sessionId: "session", versionNumber: 1, stage: "discuss", content: { summary: saved } },
      ];
      await screen.rerender(slot());
      const accept = screen.getByTestId("accept-version-btn");
      if (saved !== "Secure checkout") {
        expect(screen.container.textContent).toContain("Secure checkout");
        expect(screen.container.textContent).toContain(saved);
        expect(accept.query()).toBeNull();
        fixture.approved = true;
        await screen.rerender(slot());
        expect(screen.getByTestId("approved-queue").query()).toBeNull();
        fixture.approved = false;
        await screen.rerender(slot());
        await screen.getByRole("button", { name: "Discard changes" }).click();
        expect(screen.container.textContent).not.toContain("Secure checkout");
      }
      expect(accept.element()).toBeEnabled();
      expect(screen.container.textContent).toContain(saved);
    } finally {
      fixture.approved = false;
      fixture.unanswered = false;
      fixture.discussions = null;
      fixture.savedAnswer = null;
    }
  },
);

it("keeps an unsent answer private across an identity refresh and restores it for the same member", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  try {
    await using screen = await render(slot());
    const answer = screen.getByTestId("question-input-visible-web-1");
    await answer.fill("Keep my wording");
    fixture.identityError = true;
    await screen.rerender(slot());
    expect(answer.query()?.checkVisibility() ?? false).toBe(false);
    await screen.getByRole("button", { name: "Retry" }).click();
    fixture.identityError = false;
    await screen.rerender(slot());
    expect(answer.element()).toHaveValue("Keep my wording");
    fixture.actor = "bob";
    await screen.rerender(slot());
    expect(answer.query()).toBeNull();
  } finally {
    fixture.identityError = false;
    fixture.actor = "alice";
  }
});

it.each([false, true])(
  "restores unsent answers only after a temporary failure (cached session %s)",
  async (cached) => {
    fixture.cached = cached;
    fixture.actor = "alice";
    fixture.failure = "";
    try {
      await using screen = await render(slot());
      const answer = screen.getByTestId("question-input-visible-web-1");
      await answer.fill("Keep my wording");
      fixture.failure = "store";
      await screen.rerender(slot());
      expect(answer.query()?.checkVisibility() ?? false).toBe(false);
      await screen.getByRole("button", { name: "Retry" }).click();
      fixture.failure = "pending";
      await screen.rerender(slot());
      expect(answer.query()?.checkVisibility() ?? false).toBe(false);
      fixture.failure = "";
      await screen.rerender(slot());
      await expect.element(answer).toHaveValue("Keep my wording");
      fixture.failure = "not_permitted";
      await screen.rerender(slot());
      expect(answer.query()).toBeNull();
      expect(screen.getByText(/Welcome returning/).query()).toBeNull();
      fixture.failure = "";
      await screen.rerender(slot());
      await expect.element(answer).toHaveValue("");
      await answer.fill("First revision");
      fixture.failure = "store";
      await screen.rerender(slot());
      fixture.revision = 2;
      fixture.failure = "";
      await screen.rerender(slot());
      expect(answer.query()).toBeNull();
      await expect.element(screen.getByTestId("question-input-visible-web-2")).toHaveValue("");
    } finally {
      fixture.revision = 1;
      fixture.cached = false;
      fixture.failure = "";
    }
  },
);

it("keeps an unsent answer only when the same open question moves to a different platform", async () => {
  const original = fixture.brief;
  fixture.unanswered = true;
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.submit.mockClear();
  try {
    await using screen = await render(slot());
    await screen.getByTestId("question-input-visible-web-1").fill("Keep my wording");
    await screen.getByTestId("edit-brief-btn").click();
    await screen.getByRole("radio", { name: "iOS" }).click();
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await screen.getByTestId("factory-ideation-start-btn").click();
    fixture.platform = "ios";
    fixture.revision = 2;
    await screen.rerender(slot());
    expect(screen.getByTestId("question-input-visible-ios-2").element()).toHaveValue(
      "Keep my wording",
    );
    expect(fixture.submit).not.toHaveBeenCalled();
    fixture.brief = "A different request";
    fixture.platform = "web";
    fixture.revision = 3;
    await screen.rerender(slot());
    expect(screen.getByTestId("question-input-visible-web-3").element()).toHaveValue("");
  } finally {
    fixture.brief = original;
    fixture.unanswered = false;
    fixture.platform = "web";
    fixture.revision = 1;
    fixture.start.mockClear();
  }
});

it("can change platform before answering and keeps the unsent wording when cancelled", async () => {
  fixture.unanswered = true;
  fixture.start.mockClear();
  try {
    await using screen = await render(slot());
    const answer = screen.getByTestId("question-input-visible-web-1");
    await answer.fill("Welcome back");
    const edit = screen.getByTestId("edit-brief-btn");
    expect(edit.query()).not.toBeNull();
    await edit.click();
    const brief = screen.getByTestId("factory-ideation-brief");
    expect(brief.element()).toHaveValue(fixture.brief);
    await brief.fill("Change the banner");
    fixture.failure = "store";
    await screen.rerender(slot());
    expect(brief.query()?.checkVisibility() ?? false).toBe(false);
    expect(answer.query()?.checkVisibility() ?? false).toBe(false);
    await screen.getByRole("button", { name: "Retry" }).click();
    fixture.failure = "";
    await screen.rerender(slot());
    expect(brief.element()).toHaveValue("Change the banner");
    fixture.identityError = true;
    await screen.rerender(slot());
    expect(brief.query()?.checkVisibility() ?? false).toBe(false);
    fixture.identityError = false;
    await screen.rerender(slot());
    expect(brief.element()).toHaveValue("Change the banner");
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(answer.element()).toHaveValue("Welcome back");
    expect(fixture.start).not.toHaveBeenCalled();
    await edit.click();
    await screen.getByRole("radio", { name: "iOS" }).click();
    fixture.start.mockResolvedValueOnce(AsyncResult.initial(false));
    const submit = screen.getByTestId("factory-ideation-start-btn");
    await submit.click();
    expect(fixture.start.mock.calls[0]?.[2]).toEqual({
      projectId: "alpha",
      requestId: "chat",
      platform: "ios",
      brief: fixture.brief,
      reviseFrom: "visible-web-1",
    });
    fixture.revision = 2;
    await screen.rerender(slot());
    expect(submit.element()).toBeDisabled();
    expect(brief.element()).toHaveValue(fixture.brief);
  } finally {
    fixture.identityError = false;
    fixture.failure = "";
    fixture.revision = 1;
    fixture.unanswered = false;
    fixture.start.mockClear();
  }
});

it("allows cancelling or correcting the exact review before the PM accepts it", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.start.mockClear();
  fixture.discussions = [
    {
      sessionId: "session",
      stage: "discuss",
      versionNumber: 1,
      versionId: "discussion-v1",
      content: { summary: "Payy now" },
    },
  ];
  try {
    await using screen = await render(slot());
    const request = screen.getByTestId("request-changes-btn");
    expect(request.query()).not.toBeNull();
    await request.click();
    const brief = screen.getByTestId("factory-ideation-brief");
    expect(brief.element()).toHaveValue(fixture.brief);
    expect(screen.getByTestId("accept-version-btn").query()).toBeNull();
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(fixture.start).not.toHaveBeenCalled();
    await request.click();
    await brief.fill("Use Pay now");
    fixture.start.mockResolvedValueOnce(AsyncResult.initial(false));
    await screen.getByTestId("factory-ideation-start-btn").click();
    expect(fixture.start.mock.calls[0]?.[2]).toEqual({
      requestId: "chat",
      projectId: "alpha",
      brief: "Use Pay now",
      platform: "web",
      reviseFrom: "discussion-v1",
    });
    expect(brief.element()).toHaveValue("Use Pay now");
    fixture.draft = {
      sessionId: "session",
      versionNumber: 2,
      drafts: [{ id: "change", title: "Payy now" }],
    };
    await screen.rerender(slot());
    expect(brief.element()).toHaveValue("Use Pay now");
    expect(screen.getByTestId("factory-ideation-start-btn").element()).toBeDisabled();
    await screen.getByRole("button", { name: "Cancel" }).click();
    await screen.getByTestId("drafts-request-changes-btn").click();
    expect(brief.element()).toHaveValue(fixture.brief);
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await screen.getByTestId("factory-ideation-start-btn").click();
    expect(fixture.start.mock.calls[1]?.[2]).toMatchObject({ reviseFrom: "draft-v2" });
  } finally {
    fixture.start.mockReset();
    fixture.discussions = null;
    fixture.draft = null;
  }
});

it("only offers acceptance when the current guided discussion is visible", async () => {
  const current = {
    sessionId: "session",
    versionNumber: 1,
    stage: "discuss",
    content: { summary: "Display Secure checkout on the web start screen." },
  };
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.discussions = [current];
  try {
    await using screen = await render(slot());
    const accept = screen.getByTestId("accept-version-btn");
    await expect.element(accept).toBeEnabled();
    for (const versions of [
      [],
      [{ ...current, sessionId: "other" }],
      [{ ...current, versionNumber: 2 }],
      [{ ...current, stage: "draft" }],
      [{ ...current, content: { summary: "  " } }],
      [current, current],
    ]) {
      fixture.discussions = versions;
      await screen.rerender(slot());
      expect(accept.query()).toBeNull();
      await expect.element(screen.getByRole("alert")).toBeVisible();
    }
    fixture.discussions = [current];
    await screen.rerender(slot());
    await expect.element(screen.getByText(current.content.summary)).toBeVisible();
    await expect.element(accept).toBeEnabled();
  } finally {
    fixture.discussions = null;
  }
});

it("approves the single derived ticket when the PM accepts the guided wording", async () => {
  const accepted = (drafts: unknown[]) =>
    AsyncResult.success({
      session: {
        sessionId: "session",
        stage: "draft",
        currentVersion: 2,
        engineerNotes: [],
        versions: [{ sessionId: "session", stage: "draft", versionNumber: 2, content: { drafts } }],
      },
    });
  const ticket = { id: "change", title: "Show Secure checkout" };
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.discussions = [
    { sessionId: "session", versionNumber: 1, stage: "discuss", content: { summary: "Secure" } },
  ];
  try {
    await using screen = await render(slot());
    fixture.accept.mockResolvedValueOnce(accepted([ticket]));
    fixture.approve.mockResolvedValueOnce(AsyncResult.success({}));
    await screen.getByTestId("accept-version-btn").click();
    await vi.waitFor(() => expect(fixture.approve).toHaveBeenCalledTimes(1));
    expect(fixture.accept.mock.calls[0]?.[2]).toEqual({
      sessionId: "session",
      stage: "discuss",
      versionNumber: 1,
    });
    expect(fixture.approve.mock.calls[0]?.[2]).toEqual({
      sessionId: "session",
      versionNumber: 2,
      selectedDraftIds: ["change"],
    });
    // Several tickets, a refused (stale) accept or engineer notes all leave approval to the PM.
    const notes = AsyncResult.success({
      session: {
        ...accepted([ticket]).value.session,
        engineerNotes: [{ sessionId: "session", text: "Check the header" }],
      },
    });
    for (const result of [
      accepted([ticket, { id: "other", title: "Other" }]),
      AsyncResult.initial(false),
      notes,
    ]) {
      const calls = fixture.accept.mock.calls.length;
      fixture.accept.mockResolvedValueOnce(result);
      await screen.getByTestId("accept-version-btn").click();
      await vi.waitFor(() => expect(fixture.accept).toHaveBeenCalledTimes(calls + 1));
      await expect.element(screen.getByTestId("accept-version-btn")).toBeEnabled();
    }
    expect(fixture.approve).toHaveBeenCalledTimes(1);
    // A refused approval, such as a role removed mid-flow, shows the accepted draft's Approve card.
    fixture.refresh.mockClear();
    fixture.accept.mockResolvedValueOnce(accepted([ticket]));
    fixture.approve.mockResolvedValueOnce(AsyncResult.initial(false));
    await screen.getByTestId("accept-version-btn").click();
    await vi.waitFor(() => expect(fixture.refresh).toHaveBeenCalled());
    expect(fixture.approve).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/not confirmed/).query()).toBeNull();
    fixture.draft = { sessionId: "session", versionNumber: 2, drafts: [ticket] };
    await screen.rerender(slot());
    await expect.element(screen.getByTestId("approve-drafts-btn")).toBeEnabled();
    expect(screen.container.textContent).toContain("so it's only known after the build.");
  } finally {
    fixture.draft = null;
    fixture.accept.mockReset();
    fixture.approve.mockReset();
    fixture.discussions = null;
  }
});

it("lets the PM read a long discussion and reach the decision without pushing Hide out of the chat", async () => {
  const summary = "Keep the checkout banner below the payment button. ".repeat(40);
  const originalBrief = fixture.brief;
  fixture.brief = summary;
  try {
    await using screen = await render(slot());
    const scrollPanel = () => screen.getByTestId("factory-ideation-panel").element();
    const question = scrollPanel();
    question.scrollTop = question.scrollHeight;
    expect(question.scrollTop).toBeGreaterThan(0);
    fixture.discussions = [
      { sessionId: "session", versionNumber: 1, stage: "discuss", content: { summary } },
    ];
    await screen.rerender(slot());
    const body = scrollPanel();
    expect(body.scrollTop).toBe(0);
    const hide = screen.getByTestId("factory-ideation-toggle").element();
    const accept = screen.getByTestId("accept-version-btn").element();
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    expect(getComputedStyle(body).overflowY).toBe("auto");
    expect(body.textContent).toContain(summary);
    expect(screen.getByTestId("pm-questions-card").query()).toBeNull();
    const originalTop = hide.getBoundingClientRect().top;
    body.scrollTop = body.scrollHeight;
    expect(accept.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      body.getBoundingClientRect().bottom,
    );
    expect(hide.getBoundingClientRect().top).toBe(originalTop);
    await screen.getByTestId("factory-ideation-toggle").click();
    expect(body).not.toBeVisible();
  } finally {
    fixture.brief = originalBrief;
    fixture.discussions = null;
  }
});

it("withholds draft approval until every ticket matches the current session and version", async () => {
  const ticket = { id: "change", title: "Review banner" };
  const valid = { sessionId: "session", versionNumber: 2, drafts: [ticket] };
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.draft = valid;
  try {
    await using screen = await render(slot());
    const approve = screen.getByTestId("approve-drafts-btn");
    await expect.element(approve).toBeEnabled();
    for (const draft of [
      { ...valid, versionNumber: 1 },
      { ...valid, sessionId: "different" },
      { ...valid, drafts: [ticket, { id: "missing-title" }] },
      { ...valid, drafts: [{ ...ticket, dependsOn: [42] }] },
      { ...valid, drafts: [] },
    ]) {
      fixture.draft = draft;
      await screen.rerender(slot());
      expect(approve.query()).toBeNull();
      await expect.element(screen.getByRole("alert")).toBeVisible();
    }
    fixture.noteSession = "different";
    await screen.rerender(slot());
    expect(approve.query()).toBeNull();
    fixture.noteSession = "session";
    await screen.rerender(slot());
    await expect.element(approve).toHaveTextContent("Approve engineer notes");
    fixture.noteSession = "";
    fixture.draft = valid;
    await screen.rerender(slot());
    await expect.element(approve).toBeEnabled();
  } finally {
    fixture.noteSession = "";
    fixture.draft = null;
  }
});

it("leaves ticket dependency checks to the server and shows its reason", async () => {
  const message =
    'These tickets have circular dependencies: "Read link", "Write link". Ask for a corrected draft.';
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.draft = {
    sessionId: "session",
    versionNumber: 2,
    drafts: [
      { id: "read", title: "Read link", dependsOn: ["write"] },
      { id: "write", title: "Write link", dependsOn: ["read"] },
    ],
  };
  fixture.approve
    .mockClear()
    .mockResolvedValueOnce(AsyncResult.fail({ reason: "invalid_input", message }));
  try {
    await using screen = await render(slot());
    await screen.getByTestId("approve-drafts-btn").click();
    await expect
      .element(
        screen.getByText(
          /^Not saved: These tickets have circular dependencies: "Read link", "Write link"\. Ask for a corrected draft\./,
        ),
      )
      .toBeVisible();
    expect(fixture.approve.mock.calls[0]?.[2]).toMatchObject({
      selectedDraftIds: ["read", "write"],
    });
    await expect.element(screen.getByTestId("approve-drafts-btn")).toBeEnabled();
  } finally {
    fixture.draft = null;
    fixture.approve.mockReset();
  }
});

it("names the Factory stop before any brief in a chat that can never be queued", async () => {
  fixture.actor = "alice";
  fixture.failure = "invalid_state";
  fixture.stoppedChat = { mode: "freeze", setBy: "Olivia Ops" };
  try {
    await using screen = await render(slot());
    await expect
      .element(
        screen.getByText(
          "Factory frozen · Set by Olivia Ops. This chat can never be queued. A global operator can lift the stop. Then start a new request.",
        ),
      )
      .toBeVisible();
    expect(screen.getByTestId("factory-ideation-brief").query()).toBeNull();
    expect(screen.container.textContent).not.toContain("Check your connection");
    fixture.stoppedChat = { mode: "drain", setBy: null };
    await screen.rerender(slot());
    await expect
      .element(screen.getByText(/^New requests paused\. This chat can never be queued\./))
      .toBeVisible();
    fixture.stoppedChat = { mode: "open", setBy: null };
    await screen.rerender(slot());
    await expect
      .element(
        screen.getByText(
          /This chat was created while Factory was stopped, so it can never be queued\. Start a new request\./,
        ),
      )
      .toBeVisible();
    const link = screen.getByRole("link", { name: "New request" }).element();
    expect(new URL(link.getAttribute("href")!, window.location.href).hash).toBe(
      "#factory-new-request",
    );
  } finally {
    fixture.failure = "";
    fixture.stoppedChat = null;
  }
});

it("only offers a new brief on confirmed absence and submits the chosen platform", async () => {
  fixture.actor = "alice";
  fixture.failure = "pending";
  await using screen = await render(slot());
  const brief = screen.getByTestId("factory-ideation-brief");
  expect(brief.query()).toBeNull();
  fixture.failure = "store";
  await screen.rerender(slot());
  expect(brief.query()).toBeNull();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(fixture.refresh).toHaveBeenCalled();
  fixture.failure = "not_found";
  await screen.rerender(slot());
  await brief.fill("  Add a welcome message  ");
  for (const name of ["Android", "iOS"]) {
    await screen.getByRole("radio", { name }).click();
    const setup = screen.getByRole("link", { name: name + " · Project setup" }).element();
    expect(setup.getAttribute("href")).toContain(
      `section=board#factory-${name.toLowerCase()}-verifier`,
    );
    expect(setup).toHaveAttribute("target", "_blank");
    expect(setup.getAttribute("rel")).toContain("noopener");
    expect(brief.element()).toHaveValue("  Add a welcome message  ");
  }
  fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
  await screen.getByTestId("factory-ideation-start-btn").click();
  expect(fixture.start.mock.calls[0]?.[2]).toEqual({
    requestId: "chat",
    projectId: "alpha",
    brief: "Add a welcome message",
    platform: "ios",
  });
});

it("withholds approval and correction controls until the server confirms the brief digest", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.approved = true;
  fixture.approvalDigest = "incomplete";
  try {
    await using screen = await render(slot());
    for (const digest of ["incomplete", null]) {
      fixture.approvalDigest = digest;
      await screen.rerender(slot());
      expect(screen.getByText(/Approved for build/).query()).toBeNull();
      expect(screen.getByTestId("approved-queue").query()).toBeNull();
      expect(screen.getByTestId("factory-ideation-brief").query()).toBeNull();
      fixture.refresh.mockClear();
      await screen.getByRole("button", { name: "Refresh request" }).click();
      expect(fixture.refresh).toHaveBeenCalledOnce();
    }
    fixture.approvalDigest = "a".repeat(64);
    await screen.rerender(slot());
    await expect
      .element(screen.getByTestId("approved-queue"))
      .toHaveTextContent(fixture.approvalDigest);
  } finally {
    fixture.approved = false;
    fixture.approvalDigest = "a".repeat(64);
  }
});

it("offers the approved brief to intake and only opens a correction on request", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.approved = true;
  try {
    await using screen = await render(slot());
    const brief = screen.getByTestId("factory-ideation-brief");
    expect(brief.element()).not.toBeVisible();
    await expect.element(screen.getByText(/Secure checkout/)).toBeVisible();
    await expect.element(screen.getByTestId("approved-queue")).toHaveTextContent("a".repeat(64));
    const revise = screen.getByText("Change the request", { exact: true }).first();
    await revise.click();
    await expect.element(screen.getByText(/invalidates the previous approval/)).toBeVisible();
    expect(screen.getByText(/Choose a platform and describe the change/).query()).toBeNull();
    await brief.fill("Correct the banner");
    await revise.click();
    expect(brief.element()).not.toBeVisible();
    await revise.click();
    await expect.element(brief).toHaveValue("Correct the banner");
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await screen.getByTestId("factory-ideation-start-btn").click();
    expect(fixture.start.mock.calls.at(-1)?.[2]).toEqual({
      requestId: "chat",
      projectId: "alpha",
      brief: "Correct the banner",
      platform: "web",
      reviseFrom: "a".repeat(64),
    });
  } finally {
    fixture.approved = false;
  }
});

it("says an approved display check tests only visible text, not the action it names", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.approved = true;
  try {
    await using screen = await render(slot());
    await expect.element(screen.getByText(/Secure checkout/)).toBeVisible();
    expect(screen.getByTestId("frozen-criteria-scope").query()).toBeNull();
    fixture.displayOnly = true;
    await screen.rerender(slot());
    await expect.element(screen.getByText(/Displays "Saved"/)).toBeVisible();
    const scope = screen.getByTestId("frozen-criteria-scope");
    await expect.element(scope).toHaveTextContent(SCOPE_NOTE);
    expect(scope.element().parentElement?.textContent).toContain('Displays "Saved"');
    expect(scope.element().parentElement?.textContent).not.toContain("Banner");
  } finally {
    fixture.approved = false;
    fixture.displayOnly = false;
  }
});

it.each(["brief", "platform", "matching retry"])(
  "checks the first local %s against a session that appeared during refresh",
  async (change) => {
    fixture.actor = "alice";
    fixture.failure = "not_found";
    try {
      await using screen = await render(slot());
      const brief = screen.getByTestId("factory-ideation-brief");
      const local = change === "brief" ? "Change the cart heading" : fixture.brief;
      await brief.fill(local);
      if (change === "platform") await screen.getByRole("radio", { name: "Android" }).click();
      fixture.start.mockRejectedValueOnce(new Error("Disconnected"));
      const submit = screen.getByTestId("factory-ideation-start-btn");
      await submit.click();
      await screen.getByRole("button", { name: "Refresh request" }).click();
      fixture.failure = "";
      fixture.unanswered = true;
      await screen.rerender(slot());
      const question = screen.getByTestId("question-input-visible-web-1");
      if (change !== "matching retry") {
        expect(brief.element()).toHaveValue(local);
        expect(
          screen.getByRole("radio", { name: change === "platform" ? "Android" : "Web" }).element(),
        ).toBeChecked();
        expect(submit.element()).toBeDisabled();
        expect(screen.getByRole("alert").element().textContent).toContain("This version changed");
        expect(question.query()?.checkVisibility()).toBeFalsy();
        await screen.getByRole("button", { name: "Cancel", exact: true }).click();
      }
      expect(brief.query()).toBeNull();
      await expect.element(question).toBeVisible();
      expect(fixture.start).toHaveBeenCalledOnce();
    } finally {
      fixture.unanswered = false;
      fixture.failure = "";
    }
  },
);

it("offers the PM's own last wording only for a platform change and still requires review", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  const previous = {
    whyItMatters: fixture.brief,
    answeredBy: "alice",
    answeredByMode: null,
    answerText: "Welcome back",
  };
  fixture.submit.mockClear();
  try {
    await using screen = await render(slot());
    const answer = screen.getByTestId("question-input-visible-web-1");
    const review = screen.getByTestId("submit-answers-btn");
    for (const changed of [
      { whyItMatters: "A different change" },
      { answeredBy: "bob" },
      { answeredByMode: "yeet" },
      { questionId: "visible-web-0" },
    ]) {
      fixture.previousAnswer = { ...previous, ...changed };
      await screen.rerender(slot());
      expect(answer.element()).toHaveValue("");
      expect(review.element()).toBeDisabled();
    }
    fixture.previousAnswer = previous;
    await screen.rerender(slot());
    expect(answer.element()).toHaveValue("Welcome back");
    expect(review.element()).toBeEnabled();
    expect(screen.getByTestId("accept-version-btn").query()).toBeNull();
    expect(fixture.submit).not.toHaveBeenCalled();
    await answer.fill("");
    await screen.rerender(slot());
    expect(review.element()).toBeDisabled();
    await answer.fill("New wording");
    fixture.submit.mockResolvedValueOnce(AsyncResult.success({}));
    await review.click();
    expect(fixture.submit.mock.calls.at(-1)?.[2].answers).toEqual([
      { questionId: "visible-web-1", answerText: "New wording" },
    ]);
  } finally {
    fixture.unanswered = false;
    fixture.previousAnswer = {};
  }
});

it.each(["Welcome back", ""])(
  "keeps the displayed wording %j across a second platform change without accepting it",
  async (wording) => {
    fixture.actor = "alice";
    fixture.unanswered = true;
    fixture.previousAnswer = {
      whyItMatters: fixture.brief,
      answeredBy: "alice",
      answeredByMode: null,
      answerText: "Welcome back",
    };
    fixture.submit.mockClear();
    try {
      await using screen = await render(slot());
      const first = screen.getByTestId("question-input-visible-web-1");
      expect(first.element()).toHaveValue("Welcome back");
      if (!wording) await first.fill("");
      await screen.getByTestId("edit-brief-btn").click();
      await screen.getByRole("radio", { name: "Android" }).click();
      fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
      await screen.getByTestId("factory-ideation-start-btn").click();
      fixture.platform = "android";
      fixture.revision = 2;
      await screen.rerender(slot());
      expect(screen.getByTestId("question-input-visible-android-2").element()).toHaveValue(wording);
      expect(screen.getByTestId("accept-version-btn").query()).toBeNull();
      expect(fixture.submit).not.toHaveBeenCalled();
    } finally {
      fixture.unanswered = false;
      fixture.previousAnswer = {};
      fixture.platform = "web";
      fixture.revision = 1;
      fixture.start.mockClear();
    }
  },
);

it("carries the approved brief into a platform change without replacing a typed correction", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.approved = true;
  try {
    await using screen = await render(slot());
    await screen.getByText("Change the request", { exact: true }).first().click();
    const brief = screen.getByTestId("factory-ideation-brief");
    const submit = screen.getByTestId("factory-ideation-start-btn");
    const ios = screen.getByRole("radio", { name: "iOS" });
    await ios.click();
    expect(brief.element()).toHaveValue(fixture.brief);
    expect(submit.element()).toBeEnabled();
    await screen.getByRole("radio", { name: "Web" }).click();
    expect(brief.element()).toHaveValue("");
    expect(submit.element()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Discard changes" }).query()).toBeNull();
    await brief.fill(fixture.brief);
    await ios.click();
    await screen.getByRole("radio", { name: "Web" }).click();
    expect(brief.element()).toHaveValue(fixture.brief);
    await brief.fill("Update the checkout message");
    await ios.click();
    expect(brief.element()).toHaveValue("Update the checkout message");
    await screen.getByRole("button", { name: "Discard changes" }).click();
    await screen.getByRole("radio", { name: "Android" }).click();
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await submit.click();
    expect(fixture.start.mock.calls.at(-1)?.[2]).toEqual({
      requestId: "chat",
      projectId: "alpha",
      platform: "android",
      brief: fixture.brief,
      reviseFrom: fixture.approvalDigest,
    });
  } finally {
    fixture.approved = false;
  }
});

it("keeps an unsent correction tied to its approval when another device revises it", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.approved = true;
  try {
    await using screen = await render(slot());
    await screen.getByText("Change the request", { exact: true }).first().click();
    const brief = screen.getByTestId("factory-ideation-brief");
    await brief.fill("Keep the shipping notice");
    await screen.getByRole("radio", { name: "iOS" }).click();
    fixture.revision = 2;
    fixture.approvalDigest = "b".repeat(64);
    await screen.rerender(slot());
    expect(brief.element()).toHaveValue("Keep the shipping notice");
    expect(brief.element()).toBeVisible();
    expect(screen.getByRole("radio", { name: "iOS" }).element()).toBeChecked();
    expect(screen.getByTestId("approved-queue").query()).toBeNull();
    expect(screen.getByTestId("factory-ideation-start-btn").element()).toBeDisabled();
    await brief.fill("Keep the shipping and payment notices");
    expect(screen.getByTestId("factory-ideation-start-btn").element()).toBeDisabled();
    await screen.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(screen.getByTestId("approved-queue")).toHaveTextContent("b".repeat(64));
  } finally {
    fixture.revision = 1;
    fixture.approved = false;
    fixture.approvalDigest = "a".repeat(64);
  }
});

it("resumes screenshot feedback on the marked platform after reopening the chat", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.correcting = true;
  try {
    await using screen = await render(slot());
    await screen.getByTestId("factory-ideation-brief").fill("Correct the banner");
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await screen.getByTestId("factory-ideation-start-btn").click();
    expect(fixture.start.mock.calls.at(-1)?.[2]).toEqual({
      requestId: "chat",
      projectId: "alpha",
      brief: "Correct the banner",
      platform: "ios",
      reviseFrom: "review-ios",
    });
  } finally {
    fixture.correcting = false;
  }
});

it("does not attach a local brief to screenshot feedback received from another client", async () => {
  fixture.actor = "alice";
  fixture.failure = "not_found";
  try {
    await using screen = await render(slot());
    const brief = screen.getByTestId("factory-ideation-brief");
    await brief.fill("Draft for a different screen");
    await screen.getByRole("radio", { name: "Android" }).click();
    fixture.failure = "store";
    await screen.rerender(slot());
    fixture.failure = "not_found";
    await screen.rerender(slot());
    await expect.element(brief).toHaveValue("Draft for a different screen");
    await expect.element(screen.getByRole("radio", { name: "Android" })).toBeChecked();
    fixture.failure = "";
    fixture.correcting = true;
    await screen.rerender(slot());
    expect(brief.element()).toHaveValue("");
    expect(screen.getByRole("radio", { name: "iOS" }).element()).toBeChecked();
    expect(screen.getByTestId("factory-ideation-start-btn").element()).toBeDisabled();
  } finally {
    fixture.failure = "";
    fixture.correcting = false;
  }
});

it("sends only explicit answers and fills blanks without replacing custom wording", async () => {
  const submit = vi.fn();
  const questions = ["title", "subtitle"].map((questionId) => ({
    questionId,
    text: questionId,
    audience: "product" as const,
    ownerDecides: true,
    isSetup: false,
    recommended: "Suggested",
    status: "open" as const,
    answerText: null,
    answeredBy: null,
    answeredRole: null,
    answeredByMode: null,
    answerSeq: 0,
  }));
  await using screen = await render(
    <PmQuestionsCard
      questions={questions}
      viewerRole="owner"
      canAnswer
      requireExplicitAnswers
      onSubmitAnswers={submit}
    />,
  );
  const send = screen.getByTestId("submit-answers-btn");
  await expect.element(send).toBeDisabled();
  await screen.getByTestId("question-input-title").fill("My title");
  await send.click();
  expect(submit).toHaveBeenCalledWith([{ questionId: "title", answerText: "My title" }]);
  await screen.getByTestId("use-all-recommendations-btn").click();
  await expect.element(screen.getByTestId("question-input-title")).toHaveValue("My title");
  await expect.element(screen.getByTestId("question-input-subtitle")).toHaveValue("Suggested");
});

it("starts a new phone brief on the only configured app and never guesses between two", async () => {
  fixture.actor = "alice";
  fixture.failure = "not_found";
  fixture.mobileVerifiers = { ios: null, android: "missing" };
  fixture.phones = ["ios"];
  try {
    await using screen = await render(slot());
    expect(screen.getByRole("radio", { name: "iOS" }).element()).toBeChecked();
    fixture.phones = ["ios", "android"];
    fixture.mobileVerifiers.android = null;
    await screen.rerender(slot());
    for (const name of ["Web", "iOS", "Android"])
      expect(screen.getByRole("radio", { name }).element()).not.toBeChecked();
  } finally {
    fixture.phones = undefined;
    fixture.mobileVerifiers = undefined;
    fixture.failure = "";
  }
});

it("makes the PM choose the app when the project verifies a mobile app, never assuming web", async () => {
  fixture.actor = "alice";
  fixture.failure = "not_found";
  fixture.mobileVerifiers = { ios: "invalid", android: "missing" };
  try {
    await using screen = await render(slot());
    await screen.getByTestId("factory-ideation-brief").fill("Add a welcome message");
    const start = screen.getByTestId("factory-ideation-start-btn");
    await expect.element(screen.getByText(/Choose which app the change is for/)).toBeVisible();
    for (const name of ["Web", "iOS"])
      expect(screen.getByRole("radio", { name }).element()).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Android" }).query()).toBeNull();
    await expect.element(start).toBeDisabled();
    await screen.getByRole("radio", { name: "iOS" }).click();
    fixture.start.mockResolvedValueOnce(AsyncResult.success({}));
    await start.click();
    expect(fixture.start.mock.calls.at(-1)?.[2]).toEqual({
      requestId: "chat",
      projectId: "alpha",
      brief: "Add a welcome message",
      platform: "ios",
    });

    // No mobile verifier set up: unchanged, web is chosen and every platform is offered.
    fixture.mobileVerifiers = { ios: "missing", android: "disabled" };
    await using plain = await render(slot());
    expect(plain.getByRole("radio", { name: "Web" }).element()).toBeChecked();
    expect(plain.getByRole("radio", { name: "Android" }).query()).not.toBeNull();
    expect(plain.getByText(/Choose which app the change is for/).query()).toBeNull();
  } finally {
    fixture.failure = "";
    fixture.mobileVerifiers = undefined;
  }
});

it("says in plain words which platforms the brief is checked on before and after approval", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.platform = "ios";
  fixture.question = "Which exact words should appear on the ios start screen?";
  try {
    await using screen = await render(slot());
    await expect.element(screen.getByText("Planned checks on iOS only")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Checked on");
    fixture.platform = "web";
    fixture.approved = true;
    fixture.displayOnly = true;
    await using approved = await render(slot());
    await expect.element(approved.getByText("Planned checks on Web only")).toBeVisible();
    expect(approved.container.textContent).not.toContain("Checked on");
    expect(approved.getByText("Technical details").element().closest("details")?.open).toBe(false);
    await expect.element(approved.getByTestId("frozen-criteria-scope")).toBeVisible();
  } finally {
    fixture.displayOnly = false;
    fixture.platform = "web";
    fixture.approved = false;
    fixture.question = "Which exact words should appear on the web start screen?";
  }
});

it.each([
  ["none", "No spending limit is set for this project."],
  ["failed", "Spending couldn't be loaded."],
] as const)(
  "says whether spending is unlimited or could not be loaded (%s)",
  async (budget, text) => {
    fixture.actor = "alice";
    fixture.failure = "";
    fixture.unanswered = true;
    fixture.submitAccess = "allowed";
    fixture.budget = budget;
    try {
      await using screen = await render(slot());
      await screen.getByTestId("question-input-visible-web-1").fill("Open 9 to 5");
      await expect.element(screen.getByText(text)).toBeVisible();
    } finally {
      fixture.budget = "set";
      fixture.unanswered = false;
      fixture.submitAccess = "role_required";
    }
  },
);

it("sends dependent tickets for review without queuing or approving them", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  fixture.submit
    .mockClear()
    .mockResolvedValueOnce(AsyncResult.success({ session: { currentVersion: 1 } }));
  fixture.accept.mockClear().mockResolvedValueOnce(AsyncResult.success({ session: {} }));
  fixture.approve.mockClear();
  fixture.queue.mockClear();
  try {
    await using screen = await render(slot());
    await screen.getByTestId("question-input-visible-web-1").fill("Order");
    await screen.getByRole("button", { name: "Add ticket" }).click();
    expect(screen.container.textContent).toContain("Ticket 1 is your first answer.");
    expect(screen.container.textContent).toContain("Build this ticket after");
    const second = screen.getByRole("group", { name: "Ticket 2" });
    const hint = screen.getByText("Finish the check for ticket 2.");
    await expect.element(hint).toBeVisible();
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeDisabled();
    await second.getByRole("textbox", { name: "Text on the start screen" }).fill("Order total");
    expect(hint.query()).toBeNull();
    expect(screen.getByTestId("guided-criterion-scope").query()).toBeNull();
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeEnabled();
    await expect.element(screen.getByText(/combined build runs every ticket/)).toBeVisible();
    await second.getByRole("checkbox", { name: "After a button click" }).click();
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeDisabled();
    await screen.getByTestId("question-button-2").fill("Show total");
    await second.getByRole("checkbox", { name: "Still shows after reload" }).click();
    await screen.getByRole("checkbox", { name: "Ticket 1" }).click();
    const whole = screen.getByRole("group", { name: "Whole feature" });
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeEnabled();
    const result = whole.getByRole("textbox", { name: "Text on the start screen" });
    await expect.element(result).toHaveValue("");
    await result.fill("Order");
    await expect.element(whole.getByRole("alert")).toBeVisible();
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeDisabled();
    await result.fill('"Order ready"');
    await expect.element(screen.getByTestId("submit-answers-btn")).toBeDisabled();
    await whole.getByRole("checkbox", { name: "Use this check for the whole feature" }).click();
    await screen.getByTestId("submit-answers-btn").click();
    await vi.waitFor(() => expect(fixture.accept).toHaveBeenCalledOnce());
    expect(fixture.accept.mock.calls[0]![2]).toMatchObject({
      wholeFeatureCheck: "Order ready",
      tickets: [
        { id: "1", text: "Order", dependsOn: [] },
        { id: "2", text: "Order total\nShow total\nreload", dependsOn: ["1"] },
      ],
    });
    expect(fixture.approve).not.toHaveBeenCalled();
    expect(fixture.queue).not.toHaveBeenCalled();
  } finally {
    fixture.unanswered = false;
  }
});

it("chains only action tickets and requires confirmation of their final result", async () => {
  fixture.actor = "alice";
  fixture.failure = "";
  fixture.unanswered = true;
  try {
    await using screen = await render(slot());
    await screen.getByRole("radio", { name: "After a button click" }).click();
    await screen.getByTestId("question-input-visible-web-1").fill("Order");
    await screen.getByTestId("question-button-visible-web-1").fill("Continue");
    const add = screen.getByRole("button", { name: "Add ticket" });
    await add.click();
    const second = screen.getByRole("group", { name: "Ticket 2" });
    await second.getByRole("checkbox", { name: "After a button click" }).click();
    await screen.getByTestId("question-button-2").fill("Show total");
    await second.getByRole("textbox", { name: "Exact text" }).fill("Order total");
    await second.getByRole("checkbox", { name: "Still shows after reload" }).click();
    await add.click();
    await screen.getByRole("group", { name: "Ticket 3" }).getByRole("textbox").fill("Shipping");
    const whole = screen.getByRole("group", { name: "Whole feature" });
    await expect
      .element(screen.getByTestId("question-button-whole-feature-0"))
      .toHaveValue("Continue");
    await expect
      .element(screen.getByTestId("question-button-whole-feature"))
      .toHaveValue("Show total");
    await expect
      .element(whole.getByRole("textbox", { name: "Exact text" }))
      .toHaveValue("Order total");
    await expect
      .element(whole.getByRole("checkbox", { name: "Still shows after reload" }))
      .toBeChecked();
    const submit = screen.getByTestId("submit-answers-btn");
    await expect.element(submit).toBeDisabled();
    await whole.getByRole("checkbox", { name: "Use this check for the whole feature" }).click();
    await expect.element(submit).toBeEnabled();
    await screen.getByTestId("question-button-2").fill("x".repeat(65));
    await expect
      .element(whole.getByRole("textbox", { name: "Text on the start screen" }))
      .toHaveValue("");
    await expect.element(submit).toBeDisabled();
  } finally {
    fixture.unanswered = false;
  }
});
