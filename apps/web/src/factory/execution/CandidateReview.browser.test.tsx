import "../../index.css";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { APPROVED_WITHOUT_NOTE } from "@t3tools/contracts/factoryDecisionsRpc";
import {
  FactoryExecutionError,
  type FactoryGitHubObservation,
  type FactoryCandidateReverifyReason,
  type FactoryBugfixProofView,
} from "@t3tools/contracts/factoryExecution";
import { LOOK_WAITS, lookSentence } from "@t3tools/contracts/factoryIdeation";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FactoryB2Slot } from "../b2/FactoryB2Slot";

const state = vi.hoisted(() => ({
  correlation: vi.fn(() => "correlation"),
  manifest: vi.fn(() => "manifest"),
  decide: vi.fn(),
  approved: true,
  /** The build passed every check, so approving it needs no note. */
  noteOptional: false,
  deliver: vi.fn(),
  addLocal: vi.fn(),
  restart: vi.fn(),
  moved: false,
  restartStatus: undefined as "queued" | "start_failed" | "settled" | undefined,
  check: vi.fn(),
  open: vi.fn(),
  role: "owner",
  actorId: "member",
  canPublish: true,
  /** Null: no folder for previews is set up. */
  previewHost: "local" as "local" | "external" | "invalid" | null,
  canOpen: true,
  canMerge: true,
  access: "ready",
  refreshAccess: vi.fn(),
  canRevert: true,
  canSteer: false,
  judged: false,
  judge: "owner",
  /** What the Board says about whether the passed checks show the change. */
  board: null as object | null,
  /** The sentences only a person can judge. */
  looks: [] as string[],
  release: false,
  projectChecks: [] as Array<import("@t3tools/contracts/factoryExecution").ProjectCheck>,
  retryCheck: vi.fn(),
  rerun: vi.fn(),
  opened: false,
  pendingCreate: false,
  pendingMerge: false,
  updatedAtMs: 1,
  savedUrl: "https://github.com/org/demo/pull/8" as string | null,
  revert: vi.fn(),
  allowed: true,
  merged: null as string | null,
  missingMethod: false,
  observation: undefined as FactoryGitHubObservation | undefined,
  remoteStatus: null as
    | "running"
    | "merged"
    | "remote_unknown_parked"
    | "pr_blocked"
    | "pr_closed"
    | "pr_pending_review"
    | "pr_pending_checks"
    | "pr_conflict"
    | "cancelled"
    | "failed"
    | "superseded"
    | "timed_out"
    | "budget_exceeded"
    | null,
  publish: vi.fn(),
  previewReadFailed: false,
  reportDenied: false,
  refresh: vi.fn(),
  status: "verified",
  reverify: undefined as FactoryCandidateReverifyReason | undefined,
  bugfixProof: undefined as FactoryBugfixProofView | undefined,
  detail: undefined as string | undefined,
  previousReport: null as "pass" | "fail" | null,
  unreadProof: false,
  proofRefreshing: false,
  sensitivePaths: ["src/auth.ts"],
  chat: false,
  prHead: null as string | null,
  prDecision: null as string | null,
  repair: null as "changes_requested" | "ci_failed" | null,
  decisionHead: "abc",
  requestId: "root",
  repo: "org/demo",
  prHost: undefined as string | undefined,
  ownerName: null as string | null,
  ownerRoles: ["pm"],
  unnamedCandidate: false,
  repairHead: "initial",
  savedRevert: null as object | null,
  waiver: null as "first" | "only" | null,
  /** The extra card: a waiver, an earlier pm-only gate, or a later deploy gate (approved or open). */
  extraCard: "waiver" as "waiver" | "pm_signoff" | "deploy" | "deploy_open",
}));
vi.mock(import("../fleet/fleetRpc"), async (original) => ({
  ...(await original()),
  factoryRolesEnvironment: {
    whoami: () => "whoami",
    listProjectMembers: () => "permissions",
  } as never,
}));
vi.mock(import("../intake/intakeRpc"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const actual = await original();
  return {
    ...actual,
    factoryIntakeEnvironment: {
      ...actual.factoryIntakeEnvironment,
      restartWorkItem: { permissionAtom: () => allowed } as never,
      listWorkItems: (() => "board") as never,
    },
    restartIntakeWorkItem: state.restart,
  };
});
vi.mock(import("./executionRpc"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const yes = Atom.make(true),
    no = Atom.make(false);
  const permissionAtom = () => (state.allowed ? yes : no);
  return {
    ...(await original()),
    factoryExecutionEnvironment: {
      retryProjectCheck: { permissionAtom },
      addLocal: { permissionAtom },
      openPr: { permissionAtom },
      checkPr: { permissionAtom },
      deliverMergedPr: { permissionAtom },
      revertRun: { permissionAtom },
      rerunCandidateVerification: { permissionAtom },
      getCorrelation: state.correlation,
      getCandidateManifest: state.manifest,
      getStoppedCandidate: state.manifest,
    } as never,
    retryProjectCheck: state.retryCheck,
    addFactoryLocal: state.addLocal,
    openFactoryPr: state.open,
    checkFactoryPr: state.check,
    deliverFactoryPr: state.deliver,
    revertFactoryRun: state.revert,
    rerunFactoryCandidateVerification: state.rerun,
  };
});
vi.mock(import("../preview/previewRpc"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const yes = Atom.make(true),
    no = Atom.make(false);
  return {
    ...actual,
    factoryPreviewEnvironment: {
      ...actual.factoryPreviewEnvironment,
      listByRequest: (() => "preview-list") as never,
      publish: {
        ...actual.factoryPreviewEnvironment.publish,
        permissionAtom: () => (state.allowed ? yes : no),
      },
    },
    publishFactoryPreview: state.publish,
  };
});
vi.mock(import("../decisions/decisionRpc"), async (original) => ({
  ...(await original()),
  decideFactoryDecision: state.decide,
  factoryDecisionEnvironment: { listForRequest: () => "decisions" } as never,
}));
vi.mock(import("../evidence/evidenceRpc"), async (original) => {
  const rpc = await original();
  return {
    ...rpc,
    factoryEvidenceEnvironment: {
      ...rpc.factoryEvidenceEnvironment,
      getRunReport: (() => "report") as never,
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => {
    if (query === "permissions" && (state.access === "loading" || state.access === "failed"))
      return {
        data: null,
        isPending: state.access === "loading",
        error: state.access === "failed" ? "Unavailable" : null,
        refresh: state.refreshAccess,
      };
    if (query === "manifest" && (state.status === "denied" || state.status === "unavailable")) {
      return {
        data: null,
        error: state.status === "denied" ? "Access denied" : "Service unavailable",
        failure:
          state.status === "denied"
            ? null
            : { _tag: "RemoteEnvironmentAuthUndeclaredStatusError", status: 503 },
        refresh: state.refresh,
      };
    }
    if (query === "manifest" && state.status === "missing") {
      return {
        data: null,
        error: "Candidate manifest not found.",
        failure: new FactoryExecutionError({
          reason: "not_found",
          message: "Candidate manifest not found.",
        }),
        refresh: state.refresh,
      };
    }
    if (query === "report" && state.reportDenied)
      return { data: null, error: "Proof access denied", failure: null, refresh: state.refresh };
    if (query === "report") {
      const scope = { requestId: "root", runId: "run", intentRevision: 2 };
      const data = {
        acceptance: {
          ...scope,
          accepted:
            state.previousReport !== "fail" &&
            (state.status === "verified" ||
              (state.looks.length > 0 && state.judged && !state.unreadProof)),
          blockingReasons:
            state.looks.length > 0 && state.status === "project_checks_passed" && !state.judged
              ? [LOOK_WAITS]
              : [],
        },
        accounting: {
          total: state.looks.length || 1,
          passed: state.previousReport === "fail" ? 0 : state.looks.length || 1,
          failed: state.previousReport === "fail" ? 1 : 0,
          blocked: 0,
          excepted: 0,
          executed: state.looks.length || 1,
        },
        criteria: (state.looks.length ? state.looks : ["checkout"]).map((id) => ({
          ...scope,
          criterionId: id,
          title: "Checkout",
          platform: "web",
          expectationText: state.looks.length ? lookSentence + id : "Checkout is visible",
        })),
        verdicts: state.unreadProof
          ? []
          : (state.looks.length ? state.looks : ["checkout"]).map((id) => ({
              ...scope,
              criterionId: id,
              attemptId: state.previousReport ? "previous" : "attempt",
              headRevision: "abc",
              buildId: "build",
              verdict: state.previousReport ?? "pass",
              executed: true,
              valid: true,
              invalidatedAtMs: null,
              artifactIds: ["capture"],
              pluginName: "web",
              pluginVersion: "1",
            })),
      };
      return {
        data,
        error: null,
        failure: null,
        isPending: state.proofRefreshing,
        refresh: state.refresh,
      };
    }
    const data =
      query === "whoami"
        ? {
            principal: {
              actorId: state.actorId,
              rolesByProject: { alpha: [state.role] },
              globalOperator: false,
            },
          }
        : query === "permissions"
          ? {
              readiness: {
                actorId: state.actorId,
                projectId: "alpha",
                webPreview: state.previewHost !== null,
                previewHost: state.previewHost ?? "local",
                actions: {
                  publishPreview: state.canPublish ? "allowed" : "role_required",
                  openPr: state.canOpen ? "allowed" : "role_required",
                  deliverPr: state.canMerge ? "allowed" : "role_required",
                  revertRun: state.canRevert ? "allowed" : "role_required",
                },
              },
              ...(state.canSteer ? { requestAccess: { steer: "allowed" } } : {}),
              members:
                state.ownerName !== null
                  ? [
                      {
                        actorId: "owner-123",
                        projectId: "alpha",
                        displayName: state.ownerName || null,
                        roles: state.ownerRoles,
                      },
                    ]
                  : [],
            }
          : query === "correlation"
            ? {
                correlation: {
                  correlationId: "corr",
                  requestId: "root",
                  projectId: "alpha",
                  intentRevision: 2,
                  interpretedRunId: "run",
                  updatedAtMs: state.updatedAtMs,
                  pmThreadId: state.chat ? "thread" : null,
                  githubObservation: state.observation,
                  prHeadSha: state.prHead,
                  prDecisionId: state.prDecision,
                  ...(state.pendingMerge ? { pendingDelivery: "merge" } : {}),
                  ...(state.pendingCreate
                    ? {
                        pendingDelivery: "create",
                        prNumber: null,
                        prUrl: null,
                        prBranch: "factory/checkout",
                      }
                    : {}),
                  status: state.merged ? "merged" : "completed",
                  ...(state.remoteStatus === "pr_conflict" ? { repairHeadSha: "initial" } : {}),
                  ...(state.opened
                    ? {
                        prNumber: 8,
                        prUrl: state.savedUrl,
                        prBranch: "factory/checkout",
                        status: "pr_opened",
                      }
                    : {}),
                  ...(state.repair
                    ? {
                        repairHeadSha: state.repairHead,
                        repairReason: state.repair,
                        pmActorId: "owner-123",
                        prNumber: 8,
                        prUrl: "https://github.com/org/demo/pull/8",
                        prBranch: "factory/checkout",
                        status: "pr_opened",
                      }
                    : {}),
                  ...(state.remoteStatus
                    ? { status: state.remoteStatus, pmActorId: "owner-123" }
                    : {}),
                  repo: state.repo,
                  prHost: state.prHost,
                  baseBranch: "main",
                  localDelivery: !!state.merged && !state.repo,
                  mergeCommitSha: state.merged,
                  mergeMethod: state.merged && !state.missingMethod ? "squash" : null,
                },
                localUndo:
                  state.merged && !state.repo
                    ? { title: "Shop update", paths: ["shop.html", "shop.css"], completed: false }
                    : undefined,
                revert: state.savedRevert,
              }
            : query === "manifest"
              ? {
                  projectChecks: state.projectChecks,
                  projectJudgment:
                    state.status === "project_checks_passed"
                      ? {
                          commands: state.looks.length
                            ? []
                            : [
                                {
                                  command: "npm run check",
                                  status: "passed",
                                  changed: [],
                                  changedCount: 0,
                                },
                              ],
                          criteria: state.looks.length
                            ? state.looks.map((id) => ({
                                id,
                                title: "Checkout",
                                expectation: lookSentence + id,
                              }))
                            : [{ id: "help", title: "Help", expectation: "Display usage" }],
                          ...(state.judged ? { confirmed: { actor: state.judge, atMs: 123 } } : {}),
                        }
                      : undefined,
                  checkoutFolder: "Storefront",
                  movedBase: state.restartStatus
                    ? { restartStatus: state.restartStatus, workItemId: null, title: null }
                    : state.moved
                      ? { workItemId: "work", title: "Blue sky" }
                      : undefined,
                  manifest: {
                    ...(state.unnamedCandidate ? {} : { candidateId: "candidate" }),
                    attemptId: "attempt",
                    correlationId: "corr",
                    requestId: state.requestId,
                    projectId: "alpha",
                    runId: "run",
                    headSha: "abc",
                    buildId: "build",
                    branchName: "factory/checkout",
                    baseSha: "def",
                    buildDigest: "f".repeat(64),
                    sensitivePaths: state.sensitivePaths,
                    sensitiveClearedBy: "yolo",
                    changedPaths: ["index.html", "src/auth.ts"],
                    status: "committed",
                  },
                  verification: {
                    status: state.status,
                    detail: state.detail ?? (state.status === "blocked" ? "tests failed" : null),
                    ...(state.reverify ? { reverify: state.reverify } : {}),
                    ...(state.bugfixProof ? { bugfixProof: state.bugfixProof } : {}),
                  },
                }
              : query === "decisions"
                ? {
                    decisions: [
                      ...(state.waiver
                        ? [
                            {
                              // Another card bound to the same build.
                              ...(state.extraCard === "pm_signoff"
                                ? {
                                    decisionId: "gate:run:pm_signoff:gate.pm_signoff",
                                    stepId: "step:pm_signoff",
                                    requiredRole: "pm",
                                  }
                                : state.extraCard === "waiver"
                                  ? {
                                      decisionId: 'waiver-v2:["run","c-1"]:cmd-w',
                                      stepId: "step:verify",
                                    }
                                  : {
                                      decisionId: "gate:run:deploy:gate.deploy",
                                      stepId: "step:deploy",
                                      requiredRole: "owner",
                                    }),
                              requestId: "root",
                              project: "alpha",
                              headRevision: state.decisionHead,
                              intentRevision: 2,
                              build: "build",
                              state: state.extraCard === "deploy_open" ? "open" : "closed",
                              action: state.extraCard === "deploy_open" ? null : "approve",
                              approvalValid: state.extraCard !== "deploy_open",
                              supersededBy: null,
                              title: "Waive check",
                              rationale: "Self-approved",
                              scopeStepIds: ["step"],
                              alternativesConsidered: [],
                              permittedActions: ["approve"],
                              owner: "owner",
                              sourceThreadId: "root",
                              openedAtMs: state.extraCard.startsWith("deploy") ? 5 : 1,
                              decidedAt: 2,
                            },
                          ]
                        : []),
                      ...(state.waiver === "only"
                        ? []
                        : [
                            {
                              ...(state.release
                                ? { decisionId: "gate:run:review:release", stepId: "step:review" }
                                : {
                                    decisionId: "gate:run:approve_pr:decision-7",
                                    stepId: "step:approve_pr",
                                  }),
                              requiredRole: "gate_approver",
                              requestId: "root",
                              project: "alpha",
                              headRevision: state.decisionHead,
                              intentRevision: 2,
                              build: "build",
                              state: state.approved ? "closed" : "open",
                              action: state.approved ? "approve" : null,
                              approvalValid: state.approved,
                              supersededBy: null,
                              title: "Update checkout",
                              rationale: state.noteOptional
                                ? APPROVED_WITHOUT_NOTE
                                : "Reviewed checkout",
                              ...(state.noteOptional ? { approvalNoteOptional: true } : {}),
                              scopeStepIds: ["step"],
                              alternativesConsidered: [],
                              permittedActions: state.board ? ["approve", "reject"] : ["approve"],
                              owner: "owner",
                              sourceThreadId: "root",
                              openedAtMs: 1,
                              decidedAt: 2,
                            },
                          ]),
                    ],
                  }
                : query === "board"
                  ? state.board
                  : null;
    const error = query === "preview-list" && state.previewReadFailed ? "Unavailable" : null;
    return {
      data,
      error,
      failure: null,
      refresh: state.refresh,
      isPending: state.access === "refreshing" && (query === "permissions" || query === "whoami"),
    };
  }) as never,
}));
const env = EnvironmentId.make("env:factory");
const reviewSlot = (
  connection: "checking" | null = null,
  progress: "building" | "startFailed" | "stopped" | "unconfirmed" | "blocked" | null = null,
  waitsForCheck = false,
) => (
  <FactoryB2Slot
    progress={progress}
    waitsForCheck={waitsForCheck}
    environmentId={env}
    projectId={ProjectId.make("alpha")}
    requestId={FactoryRequestId.make("root")}
    activeThreadId={ThreadId.make("thread")}
    composerConnection={connection}
  />
);

const slot = reviewSlot();

describe("Candidate review from chat", () => {
  function reset() {
    vi.clearAllMocks();
    state.access = "ready";
    state.judged = false;
    state.judge = "owner";
    state.board = null;
    state.looks = [];
    state.release = false;
    state.projectChecks = [];
    state.savedRevert = null;
    state.status = "verified";
    state.reverify = undefined;
    state.bugfixProof = undefined;
    state.detail = undefined;
    state.previousReport = null;
    state.unreadProof = false;
    state.proofRefreshing = false;
    state.sensitivePaths = ["src/auth.ts"];
    state.decisionHead = "abc";
    state.requestId = "root";
    state.repo = "org/demo";
    state.prHost = undefined;
    state.allowed = true;
    state.moved = false;
    state.restartStatus = undefined;
    state.role = "owner";
    state.actorId = "member";
    state.canPublish = true;
    state.previewHost = "local";
    state.previewReadFailed = false;
    state.reportDenied = false;
    state.canOpen = true;
    state.canMerge = true;
    state.canRevert = true;
    state.canSteer = false;
    state.opened = false;
    state.pendingCreate = false;
    state.pendingMerge = false;
    state.updatedAtMs = 1;
    state.savedUrl = "https://github.com/org/demo/pull/8";
    state.approved = true;
    state.noteOptional = false;
    state.merged = null;
    state.missingMethod = false;
    state.observation = undefined;
    state.remoteStatus = null;
    state.chat = false;
    state.prHead = null;
    state.prDecision = null;
    state.repair = null;
    state.ownerName = null;
    state.ownerRoles = ["pm"];
    state.unnamedCandidate = false;
    state.repairHead = "initial";
    state.waiver = null;
    state.extraCard = "waiver";
  }
  it("keeps a failed project check beside an independently approved build without blocking delivery", async () => {
    reset();
    state.repo = "";
    state.projectChecks = [
      {
        script: "test",
        command: "npm test",
        head: "abc",
        status: "failed",
        changed: ["package.json", "cart.test.js"],
        log: "expected 3",
      },
    ];
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const review = screen.getByTestId("candidate-review");
    for (const text of [
      "npm test",
      "Failed on this build",
      "This build changed its own checks",
      "cart.test.js",
      "expected 3",
    ])
      expect(review.element().textContent).toContain(text);
    await expect.element(review.getByRole("button", { name: "Add to my project" })).toBeEnabled();
    expect(state.rerun).not.toHaveBeenCalled();
  });
  it.each(["restarted", "restore"] as const)(
    "lets an owner retry only the local command after %s",
    async (status) => {
      reset();
      state.projectChecks = [
        {
          script: "lint",
          command: "npm run lint",
          head: "abc",
          status,
          changed: [],
          log: "",
        },
      ];
      state.retryCheck.mockResolvedValueOnce(AsyncResult.success(true));
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      if (status === "restore") expect(screen.container.textContent).toContain("download");
      await userEvent.click(screen.getByRole("button", { name: "Run again" }));
      expect(state.retryCheck).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        candidateId: "candidate",
        script: "lint",
      });
      expect(state.rerun).not.toHaveBeenCalled();
    },
  );
  it("reads as request, trial, decision, with the proof and tools closed below", async () => {
    reset();
    state.repo = "";
    state.approved = false;
    state.waiver = "first";
    state.extraCard = "deploy_open";
    await using screen = await render(
      <FactoryB2Slot {...slot.props} request="[web] Checkout: Shows Secure" />,
    );
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const text = screen.getByTestId("candidate-review").element().textContent;
    const order = [
      "You asked forCheckoutVerification",
      "Verified",
      "Another decision is open: ",
      "Try this build",
      "Your decision",
      "Check details",
      "Technical details",
      "Changed files",
    ].map((part) => text.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    await expect.element(screen.getByTestId("verdict-summary-table")).not.toBeVisible();
    await userEvent.click(screen.getByText("Check details"));
    await expect.element(screen.getByTestId("verdict-summary-table")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Go to this decision" }));
    expect(
      screen.getByTestId("decision-record-drawer").element().contains(document.activeElement),
    ).toBe(true);
  });
  it("names each step when a build has more than one approval", async () => {
    reset();
    state.approved = false;
    state.decide.mockResolvedValue(AsyncResult.success({}));
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const box = screen.getByTestId("build-decision");
    await expect.element(box).not.toMatchTextContent("Update checkout");
    const first = "gate:run:approve_pr:decision-7";
    await userEvent.click(screen.getByTestId(`decision-approve-button-${first}`));
    await userEvent.fill(screen.getByTestId(`decision-rationale-input-${first}`), "Looks right");
    await userEvent.click(screen.getByRole("button", { name: "Approve with this note" }));
    expect(state.decide).toHaveBeenCalledOnce();
    state.approved = true;
    state.waiver = "first";
    state.extraCard = "deploy_open";
    await screen.rerender(reviewSlot("checking"));
    await expect.element(box).toMatchTextContent("Waive check");
    const second = "gate:run:deploy:gate.deploy";
    await userEvent.click(screen.getByTestId(`decision-approve-button-${second}`));
    await expect.element(screen.getByTestId(`decision-rationale-input-${second}`)).toHaveValue("");
    // The earlier step still open beside a later one that is already approved.
    state.approved = false;
    state.extraCard = "deploy";
    await screen.rerender(reviewSlot());
    await expect.element(box).toMatchTextContent("Update checkout");
    await expect.element(box).not.toMatchTextContent("Waive check");
  });
  it("names who can approve instead of offering a button that can't work", async () => {
    reset();
    state.repo = "";
    state.approved = false;
    state.role = "developer";
    state.ownerName = "Robin";
    state.ownerRoles = ["owner"];
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const place = screen.getByTestId("build-decision");
    expect(place.element().textContent).toContain("Can approve: Robin");
    expect(place.element().querySelector("button")).toBeNull();
  });
  it("keeps the focused approval button during an access refresh", async () => {
    reset();
    state.repo = "";
    state.approved = false;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const approve = screen.getByRole("button", { name: "Approve this build", exact: true });
    const button = approve.element();
    if (!(button instanceof HTMLButtonElement)) throw new Error("Missing approval button");
    button.focus();
    state.access = "refreshing";
    await screen.rerender(reviewSlot("checking"));
    expect(approve.query()).toBe(button);
    await expect.element(approve).toBeEnabled();
    await expect.element(approve).toHaveFocus();
  });
  it.each(["ready", "loading", "failed"])(
    "guides a developer with %s approval access",
    async (access) => {
      reset();
      state.repo = "";
      state.approved = false;
      state.role = "developer";
      state.access = access;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).not.toContain("Approve this build");
      expect(screen.container.textContent?.includes("Waiting for a project approver")).toBe(
        access === "ready",
      );
      if (access === "loading")
        expect(screen.container.textContent).toContain("Checking permissions…");
      if (access === "failed") {
        expect(screen.container.textContent).toContain(
          "Could not check approval access. Refresh to try again.",
        );
        await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
        expect(state.refreshAccess).toHaveBeenCalledOnce();
      }
    },
  );
  it("names the owner for an owner-only local decision", async () => {
    reset();
    state.repo = "";
    state.approved = false;
    state.role = "developer";
    state.waiver = "only";
    state.extraCard = "deploy_open";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain(
      "Waiting for the project owner to approve this build.",
    );
    expect(screen.container.textContent).not.toContain("Approve this build");
  });
  it("hides project check retries from non-owners", async () => {
    reset();
    state.role = "developer";
    state.projectChecks = [
      { script: "test", command: "npm test", head: "abc", status: "restore", changed: [], log: "" },
    ];
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("npm test");
    expect(screen.getByRole("button", { name: "Run again" }).query()).toBeNull();
  });
  it.each([390, 1280])(
    "guides approval to the existing local action at %i px without adding",
    async (width) => {
      reset();
      state.repo = "";
      state.approved = false;
      state.decide.mockResolvedValue(AsyncResult.success({}));
      const { innerWidth, innerHeight } = window;
      await page.viewport(width, 844);
      try {
        await using screen = await render(slot);
        await userEvent.click(screen.getByTestId("factory-review-build"));
        const place = screen.getByTestId("build-decision");
        await userEvent.click(place.getByRole("button", { name: "Approve this build" }));
        const reason = place.getByTestId("decision-rationale-input-gate:run:approve_pr:decision-7");
        await expect.element(reason).toHaveFocus();
        const confirm = place.getByRole("button", { name: "Approve with this note" });
        await expect.element(confirm).toBeDisabled();
        await userEvent.fill(reason, "Reviewed the preview");
        await userEvent.click(confirm);
        expect(place.element().textContent).not.toContain("Add to my project");
        state.approved = true;
        await screen.rerender(reviewSlot("checking"));
        const add = screen.getByRole("button", { name: "Add to my project" });
        expect(place.element().textContent).toContain("Approved. Add it to your project next.");
        expect(add.all()).toHaveLength(1);
        await expect.element(add).toBeVisible();
        await expect.element(add).toHaveFocus();
        const rect = add.element().getBoundingClientRect();
        expect(rect.top).toBeGreaterThanOrEqual(0);
        expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
        expect(state.addLocal).not.toHaveBeenCalled();
        expect(state.deliver).not.toHaveBeenCalled();
      } finally {
        await page.viewport(innerWidth, innerHeight);
      }
    },
  );
  it("approves a build that passed every check beside it, without a note", async () => {
    reset();
    state.repo = "";
    state.approved = false;
    state.noteOptional = true;
    state.decide
      .mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(
            new FactoryExecutionError({ reason: "execution_failed", message: "Not recorded" }),
          ),
        ),
      )
      .mockResolvedValueOnce(AsyncResult.success({}));
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const place = screen.getByTestId("build-decision");
    const approve = screen
      .getByTestId("candidate-review")
      .getByRole("button", { name: "Approve this build", exact: true });
    await userEvent.click(approve);
    await expect.element(place.getByRole("alert")).toBeInViewport();
    await userEvent.click(approve);
    expect(state.decide).toHaveBeenCalledTimes(2);
    expect(state.decide).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        decisionId: "gate:run:approve_pr:decision-7",
        action: "approve",
        rationale: "",
        seenBinding: { intentRevision: 2, headRevision: "abc", build: "build" },
      }),
    );
    state.approved = true;
    await screen.rerender(reviewSlot("checking"));
    const add = screen.getByRole("button", { name: "Add to my project" });
    await expect.element(add).toHaveFocus();
    await userEvent.click(screen.getByTestId("decision-drawer-toggle"));
    await expect.element(screen.getByText("Approved without a note")).toBeVisible();
    state.addLocal.mockResolvedValueOnce(AsyncResult.success({}));
    await userEvent.click(add);
    expect(state.addLocal).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ summary: "Update checkout" }),
    );
  });
  it.each([false, true])(
    "requires the person's recorded judgment for local delivery (confirmed %s)",
    async (confirmed) => {
      reset();
      state.repo = "";
      state.status = "project_checks_passed";
      state.judged = confirmed;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const review = screen.getByTestId("candidate-review");
      const text = review.element().textContent;
      expect(text).not.toContain("Verified");
      expect(text).not.toContain("Publish preview");
      if (confirmed) {
        expect(text).toContain("npm run check");
        expect(text).toContain("A person judged each criterion.");
        await expect
          .element(review.getByRole("button", { name: "Add to my project" }))
          .toBeEnabled();
      } else {
        expect(text).not.toContain("Add to my project");
      }
    },
  );
  it("adds a website a person judges only with their tick, and names them", async () => {
    reset();
    state.repo = "";
    state.status = "project_checks_passed";
    state.looks = ["The button is green"];
    state.judge = "owner-123";
    state.ownerName = "Ada";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const review = screen.getByTestId("candidate-review");
    const add = review.getByRole("button", { name: "Add to my project" });
    await expect
      .element(
        review
          .getByText("The page opens without errors. Nobody has checked the change yet.")
          .first(),
      )
      .toBeVisible();
    expect(add.query()).toBeNull();
    state.judged = true;
    await screen.rerender(reviewSlot("checking"));
    await expect.element(add).toBeEnabled();
    expect(review.element().textContent).toContain("Judged by Ada");
    expect(review.element().textContent).not.toMatch(/Verified|[Cc]hecks passed/);
    // The tick never stands in for the page check's own proof.
    state.unreadProof = true;
    await screen.rerender(slot);
    expect(add.query()).toBeNull();
  });
  it.each([true, false])(
    "offers Approve only once every sentence of this build is ticked (release %s)",
    async (release) => {
      reset();
      state.repo = "";
      state.approved = false;
      state.noteOptional = true;
      state.release = release;
      state.chat = false;
      state.status = "project_checks_passed";
      state.looks = ["The button is green", "The menu closes"];
      state.ownerName = "Ada";
      state.ownerRoles = ["owner"];
      state.actorId = "owner-123";
      state.decide.mockResolvedValue(AsyncResult.success({}));
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const review = screen.getByTestId("candidate-review");
      const place = screen.getByTestId("build-decision");
      const approve = place.getByRole("button", { name: "Approve this build" });
      const first = place.getByRole("checkbox", { name: "The button is green" });
      const second = place.getByRole("checkbox", { name: "The menu closes" });
      await expect.element(first).not.toBeChecked();
      expect(approve.query()).toBeNull();
      expect(review.element().textContent).toContain(
        "Look at this build and tick what you see. Then you can approve it.",
      );
      // The person's own list would ask for the same thing twice.
      expect(review.getByRole("button", { name: "Works" }).query()).toBeNull();
      await expect.element(review.getByText("Try this build")).toBeVisible();
      await expect
        .element(review.getByRole("button", { name: "Publish preview" }))
        .toHaveAccessibleDescription("Opens only on the server computer, for 24 hours.");
      await userEvent.click(first);
      expect(approve.query()).toBeNull();
      await userEvent.click(second);
      await expect.element(approve).toBeVisible();
      await userEvent.click(second);
      expect(approve.query()).toBeNull();
      await userEvent.click(second);
      expect(review.element().textContent).not.toMatch(/Verified|[Cc]hecks passed/);
      await userEvent.click(approve);
      expect(state.decide).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          action: "approve",
          projectJudgment: { candidateId: "candidate", criterionIds: state.looks },
        }),
      );
      state.approved = true;
      state.judged = true;
      state.judge = "owner-123";
      await screen.rerender(reviewSlot("checking"));
      await expect.element(place.getByText(/Judged by Ada ·/)).toBeVisible();
      expect(place.getByRole("checkbox").query()).toBeNull();
    },
  );
  it.each([
    ["cannot approve", { canMerge: false }],
    ["looks at a page whose proof is missing", { unreadProof: true }],
    ["looks at a build with changed check settings", { reverify: "settings_changed" as const }],
    ["looks at a page that failed", { status: "failed", previousReport: "fail" }],
  ])("offers no tick and no approval to somebody who %s", async (who, change) => {
    reset();
    state.repo = "";
    state.approved = false;
    state.status = "project_checks_passed";
    state.looks = ["The button is green"];
    Object.assign(state, change);
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const review = screen.getByTestId("candidate-review");
    await expect.element(review).toBeVisible();
    expect(review.getByRole("checkbox").query()).toBeNull();
    expect(review.getByRole("button", { name: "Approve this build" }).query()).toBeNull();
    if (who === "cannot approve")
      expect(review.element().textContent).toContain(
        "Somebody who can approve has to open this build and tick what they see.",
      );
    expect(review.element().textContent).not.toMatch(/Verified|[Cc]hecks passed/);
  });
  const compared = (now: "comparing" | "already_true" | "not_already_true" | "not_compared") => {
    const open = now === "comparing" || now === "already_true";
    state.board = {
      operations: [
        {
          projectId: "alpha",
          requestId: "root",
          runId: "run",
          verification: "verified",
          comparisonCandidateId: "candidate",
          comparisons: [
            {
              criterionId: "checkout",
              state: now,
              ...(now === "not_compared" ? { reason: "timeout" } : {}),
            },
          ],
          ...(open && {
            unprovenChange: {
              candidateId: "candidate",
              checks: [{ criterionId: "checkout", alreadyTrue: now === "already_true" }],
            },
          }),
        },
      ],
    };
  };
  function unproven() {
    reset();
    state.repo = "";
    state.approved = false;
    state.noteOptional = true;
    state.decide.mockResolvedValue(AsyncResult.success({}));
  }
  it.each(
    (["already_true", "not_already_true", "not_compared"] as const).flatMap((result) =>
      [1280, 390].map((width) => [result, width] as const),
    ),
  )(
    "keeps the tick and the buttons in place when a comparison ends as %s at %d px",
    async (result, width) => {
      const before = [window.innerWidth, window.innerHeight] as const;
      await page.viewport(width, 900);
      try {
        unproven();
        compared("comparing");
        await using screen = await render(slot);
        await userEvent.click(screen.getByTestId("factory-review-build"));
        const review = screen.getByTestId("candidate-review");
        const list = screen.getByTestId("unproven-change");
        // The tick is for what was asked, not for the check's words that prove nothing.
        const tick = list.getByRole("checkbox", { name: /^Checkout Checkout is visible/ });
        const place = screen.getByTestId("build-decision");
        const approve = place.getByRole("button", { name: "Approve this build" });
        const sendBack = place.getByRole("button", { name: /^(Send back|Reject)$/ });
        await expect.element(tick).not.toBeChecked();
        await expect.element(approve).toBeDisabled();
        await expect.element(sendBack).toBeEnabled();
        await expect.element(list.getByText(/Wait a few minutes or tick it now/)).toBeVisible();
        expect(review.element().textContent).not.toMatch(/Verified|[Cc]hecks passed/);
        await userEvent.click(tick);
        await expect.element(approve).toBeEnabled();
        const spots = () =>
          [tick, approve, sendBack].map((item) => {
            const { x, y } = item.element().getBoundingClientRect();
            return [x, y];
          });
        const reading = spots();

        compared(result);
        await screen.rerender(reviewSlot("checking"));
        await expect.element(list.getByText(/Wait a few minutes or tick it now/)).not.toBeVisible();
        expect(spots()).toEqual(reading);
        await expect.element(tick).toBeChecked();
        await expect.element(approve).toBeEnabled();
        if (result === "already_true")
          expect(review.element().textContent).not.toMatch(/Verified|[Cc]hecks passed/);
        // Only a build whose change is still unproven needs the tick.
        await userEvent.click(tick);
        if (result === "already_true") await expect.element(approve).toBeDisabled();
        else await expect.element(approve).toBeEnabled();
        await userEvent.click(tick);
        expect(spots()).toEqual(reading);
        await userEvent.click(approve);
        expect(state.decide).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({
            action: "approve",
            projectJudgment: { candidateId: "candidate", criterionIds: ["checkout"] },
          }),
        );
      } finally {
        await page.viewport(...before);
      }
    },
  );
  it("claims nothing about a change whose comparison disappears while the review is open", async () => {
    unproven();
    compared("comparing");
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const review = screen.getByTestId("candidate-review");
    const list = screen.getByTestId("unproven-change");
    compared("not_already_true");
    await screen.rerender(reviewSlot("checking"));
    await expect.element(list.getByText(/so the check shows the change/)).toBeVisible();
    const { operations } = state.board as { operations: object[] };
    state.board = { operations: [{ ...operations[0], comparisons: undefined }] };
    await screen.rerender(reviewSlot());
    await expect.element(list.getByText(/so the check shows the change/)).not.toBeVisible();
    await expect.element(list.getByText(/Wait a few minutes or tick it now/)).toBeVisible();
    await expect.element(list.getByText(/^Look at this build and tick/)).toBeVisible();
    expect(review.element().textContent).not.toMatch(/Verified|[Cc]hecks passed/);
  });
  it("holds approval while the Board entry is older than the passed check", async () => {
    unproven();
    compared("comparing");
    const { operations } = state.board as { operations: object[] };
    state.board = { operations: [{ ...operations[0], verification: "running" }] };
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const review = screen.getByTestId("candidate-review");
    const approve = review.getByRole("button", { name: "Approve this build" });
    await expect.element(approve).toBeDisabled();
    expect(review.element().textContent).toContain("Checking build");
    expect(review.element().textContent).not.toMatch(/Verified|[Cc]hecks passed/);
    compared("not_already_true");
    await screen.rerender(reviewSlot("checking"));
    await expect.element(approve).toBeEnabled();
  });
  it.each(["not_already_true", "not_compared"] as const)(
    "asks for no tick when a comparison had already ended as %s",
    async (result) => {
      unproven();
      compared(result);
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const review = screen.getByTestId("candidate-review");
      const approve = review.getByRole("button", { name: "Approve this build" });
      await expect.element(approve).toBeEnabled();
      expect(review.getByRole("checkbox").query()).toBeNull();
      expect(review.element().textContent).toContain("Verified");
      await userEvent.click(approve);
      expect(state.decide.mock.lastCall?.[2]).not.toHaveProperty("projectJudgment");
    },
  );
  it("tells somebody who cannot approve that a check was already true, without a tick", async () => {
    unproven();
    state.canMerge = false;
    compared("already_true");
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const review = screen.getByTestId("candidate-review");
    await expect
      .element(
        screen
          .getByTestId("unproven-change")
          .getByText("The check passed, but this was already true before the build.")
          .first(),
      )
      .toBeVisible();
    expect(review.getByRole("checkbox").query()).toBeNull();
    expect(review.getByRole("button", { name: "Approve this build" }).query()).toBeNull();
    expect(review.element().textContent).toContain(
      "Somebody who can approve has to open this build and tick what they see.",
    );
    expect(review.element().textContent).not.toMatch(/Verified|[Cc]hecks passed/);
  });
  it("offers to add a verified approved local build to the project", async () => {
    reset();
    state.repo = "";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const review = screen.getByTestId("candidate-review");
    const details = review.getByText("Technical details").last();
    const identifiers = details.element().closest("details")!;
    expect(identifiers.open).toBe(false);
    expect(identifiers.textContent).toContain("factory/checkout");
    expect(identifiers.textContent).toContain("Head abc");
    expect(identifiers.textContent).toContain("Build build");
    await userEvent.click(details);
    expect(identifiers.open).toBe(true);
    await userEvent.click(details);
    expect(review.element().textContent).toContain("2 files on main");
    expect(review.element().textContent).toContain("Storefront");
    expect(review.element().textContent).not.toContain("no merge recorded");
    expect(review.element().textContent).not.toContain("Merge factory/checkout");
    expect(review.element().textContent).not.toContain("stay on their own branch");
    state.addLocal.mockResolvedValueOnce(
      AsyncResult.success({ correlation: { localDelivery: true } }),
    );
    await userEvent.click(
      screen.getByTestId("candidate-review").getByRole("button", { name: "Add to my project" }),
    );
    expect(state.addLocal).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        expectedHeadSha: "abc",
        expectedBuildId: "build",
        baseBranch: "main",
      }),
    );
  });
  it("replaces both stale add actions with one confirmed paid build", async () => {
    reset();
    state.repo = "";
    state.moved = true;
    state.restart.mockResolvedValueOnce(AsyncResult.success({ restarted: "run" }));
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const review = screen.getByTestId("candidate-review");
    await expect.element(review.getByText(/Blue sky/)).toBeVisible();
    expect(screen.container.textContent).not.toContain("Add to my project");
    const build = review.getByRole("button", { name: "Build again" });
    await userEvent.click(build);
    await expect.element(review.getByText(/This may incur charges/)).toBeVisible();
    await userEvent.click(review.getByRole("button", { name: "Cancel" }));
    expect(state.restart).not.toHaveBeenCalled();
    await userEvent.click(build);
    await userEvent.click(review.getByRole("button", { name: "Confirm new build" }));
    expect(state.restart).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), {
      projectId: "alpha",
      workItemId: "work",
      movedCandidateId: "candidate",
    });
    await expect.element(review.getByText(/New build queued/)).toBeVisible();
    state.restartStatus = "queued";
    await screen.rerender(reviewSlot("checking"));
    await expect.element(review.getByText(/New build queued/)).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /choose New request|Build again|Add to my project/,
    );
  });
  it("shows the stored replacement state after a refused Add and on reopening review", async () => {
    reset();
    state.repo = "";
    state.addLocal.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new FactoryExecutionError({
            reason: "eligibility_failed",
            message:
              "The project branch changed. Request a fresh build on the updated branch. This starts another paid build.",
          }),
        ),
      ),
    );
    await using screen = await render(slot);
    const toggle = screen.getByTestId("factory-review-build");
    await userEvent.click(toggle);
    const review = screen.getByTestId("candidate-review");
    await userEvent.click(review.getByRole("button", { name: "Add to my project" }));
    expect(screen.container.textContent).not.toMatch(/choose New request|Add to my project/);
    state.restartStatus = "queued";
    await screen.rerender(reviewSlot("checking"));
    await expect.element(review.getByText(/New build queued/)).toBeVisible();
    state.remoteStatus = "superseded";
    state.status = "stale";
    await userEvent.click(toggle);
    await userEvent.click(toggle);
    await expect.element(review.getByText(/New build queued/)).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /choose New request|Build again|Add to my project/,
    );
    state.restartStatus = "start_failed";
    await screen.rerender(reviewSlot(null, "startFailed"));
    await expect.element(review.getByText(/try starting again on the Board/)).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /New build queued|choose New request|Build again|Add to my project/,
    );
    state.remoteStatus = null;
    state.status = "verified";
    state.restartStatus = "settled";
    await screen.rerender(reviewSlot());
    await expect.element(review.getByText(/Reopen it on the Board/)).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /New build queued|choose New request|Build again|Add to my project/,
    );
  });
  it("confirms the entire local change and files before undo", async () => {
    reset();
    state.repo = "";
    state.merged = "abc";
    state.missingMethod = true;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const undo = screen.getByRole("button", { name: "Undo this change" });
    await userEvent.click(undo);
    for (const text of ["Shop update", "shop.html", "shop.css", "every ticket"])
      expect(screen.container.textContent).toContain(text);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(state.addLocal).not.toHaveBeenCalled();
    await userEvent.click(undo);
    const message =
      "Nothing was changed. A later change edited the same files, so this one can't be undone automatically.";
    state.addLocal.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(new FactoryExecutionError({ reason: "execution_failed", message })),
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Confirm undo" }));
    expect(state.addLocal).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ undoPaths: ["shop.html", "shop.css"], expectedHeadSha: "abc" }),
    );
    await expect.element(screen.getByText(message)).toBeVisible();
    await expect.element(undo).toBeEnabled();
  });
  it("shows which local files to move and lets the owner retry", async () => {
    reset();
    state.repo = "";
    const message = "Save or move these files before trying again: src/auth.ts";
    state.addLocal.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(new FactoryExecutionError({ reason: "execution_failed", message })),
      ),
    );
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const button = screen
      .getByTestId("candidate-review")
      .getByRole("button", { name: "Add to my project" });
    await userEvent.click(button);
    await expect.element(screen.getByText(message)).toBeVisible();
    await expect.element(button).toBeEnabled();
  });
  it.each(["permission", "role", "approval", "verification", "delivered"])(
    "withholds the local project action for %s",
    async (reason) => {
      reset();
      state.repo = "";
      if (reason === "role") state.role = "pm";
      if (reason === "permission") state.canMerge = false;
      if (reason === "approval") state.approved = false;
      if (reason === "verification") state.status = "failed";
      if (reason === "delivered") {
        state.merged = "abc";
        state.missingMethod = true;
      }
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const text = screen.getByTestId("candidate-review").element().textContent;
      expect(text).not.toContain("Add to my project");
      const place = screen.getByTestId("build-decision").element().textContent;
      if (reason === "permission" || reason === "role")
        expect(place).toContain("Ask a project approver to add it to your project.");
      if (reason === "delivered") {
        expect(place.split("Added to your project")).toHaveLength(2);
        expect(text).toContain("Added to your project");
        expect(text).not.toContain("Remote outcome unconfirmed");
        expect(text).not.toContain("Revert");
      }
    },
  );
  it.each(["Open a pull request", "Update pull request"] as const)(
    "lets a developer %s without requesting a merge",
    async (action) => {
      reset();
      state.role = "developer";
      state.canMerge = false;
      if (action === "Update pull request") {
        state.repair = "changes_requested";
        state.prHead = "initial";
        state.prDecision = "earlier-gate";
      }
      state.open.mockResolvedValueOnce(
        AsyncResult.success({
          correlation: {
            projectId: "alpha",
            requestId: "root",
            correlationId: "corr",
            repo: "org/demo",
            baseBranch: "main",
            intentRevision: 2,
            prBranch: "factory/checkout",
            prHeadSha: "abc",
            prDecisionId: "gate:run:approve_pr:decision-7",
            prNumber: 8,
            prUrl: "https://github.com/org/demo/pull/8",
            status: "pr_opened",
            updatedAtMs: 2,
          },
        }),
      );
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).toContain(action);
      expect(screen.getByTestId("build-decision").element().textContent).toContain(
        "A project approver must deliver this build.",
      );
      expect(screen.container.textContent).not.toMatch(/Review delivery|Retry delivery/);
      await userEvent.click(screen.getByRole("button", { name: action }));
      expect(state.open).not.toHaveBeenCalled();
      expect(screen.container.textContent).toContain(action);
      expect(screen.container.textContent).toContain("org/demo → main");
      await userEvent.click(screen.getByRole("button", { name: "Confirm", exact: true }));
      await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
      expect(state.open).toHaveBeenCalledExactlyOnceWith(expect.anything(), env, {
        correlationId: "corr",
        repo: "org/demo",
        expectedPrHost: "github.com",
        ...(action === "Update pull request" ? { expectedPrNumber: 8 } : {}),
        baseBranch: "main",
        title: "Update checkout",
        summary: "Reviewed checkout",
        decisionId: "gate:run:approve_pr:decision-7",
        expectedHeadSha: "abc",
        expectedBuildId: "build",
        expectedIntentRevision: 2,
      });
      expect(state.deliver).not.toHaveBeenCalled();
      expect(screen.container.textContent).not.toMatch(
        /Open a pull request|Update pull request|Confirm merge|Review delivery|Changes requested/,
      );
      state.check.mockRejectedValueOnce(new Error("Review unavailable"));
      await userEvent.click(screen.getByRole("button", { name: "Check pull request" }));
      expect(screen.container.textContent).toContain("Review unavailable");
      expect(screen.container.textContent).toContain("Pull request #8");
      expect(screen.container.textContent).not.toMatch(/Open a pull request|Update pull request/);
      expect(state.open).toHaveBeenCalledTimes(1);
      expect(state.deliver).not.toHaveBeenCalled();
    },
  );
  it.each(["fixture.invalid", "github.com"])(
    "checks a delivery receipt on %s against the configured enterprise host",
    async (host) => {
      reset();
      state.prHost = "fixture.invalid";
      state.deliver.mockResolvedValueOnce(
        AsyncResult.success({
          delivery: {
            correlationId: "corr",
            headSha: "abc",
            prBranch: "factory/checkout",
            prNumber: 8,
            mergeCommitSha: "confirmed-merge",
            mergeMethod: "squash",
            prUrl: `https://${host}/org/demo/pull/8`,
          },
        }),
      );
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
      const confirmation = screen.container.textContent;
      await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
      if (host === state.prHost) {
        expect(screen.container.textContent).toContain("confirmed-merge");
        await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
      } else {
        expect(screen.container.textContent).toContain("does not match this build");
        expect(screen.container.textContent).not.toMatch(
          /confirmed-merge|Pull request #8|Review revert/,
        );
      }
      expect(confirmation).toContain("fixture.invalid/org/demo → main");
      expect(state.deliver).toHaveBeenCalledWith(
        expect.anything(),
        env,
        expect.objectContaining({ expectedPrHost: "fixture.invalid" }),
      );
    },
  );

  it.each([1, null])(
    "explains a merge refused because the branch now requires fewer approvals (live %s)",
    async (live) => {
      reset();
      state.deliver.mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(
            new FactoryExecutionError({
              reason: "eligibility_failed",
              message: "Server wording.",
              reviewRequirement: { required: 2, live },
            }),
          ),
        ),
      );
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
      await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
      await expect
        .element(
          screen.getByText(
            live === null
              ? "The branch required 2 approvals when this pull request opened, and its review rules can no longer be read. Restore the rule or Factory’s access to it on GitHub, then retry delivery."
              : "The branch required 2 approvals when this pull request opened and now requires 1. Restore the review rule on GitHub, then retry delivery.",
          ),
        )
        .toBeVisible();
      expect(screen.container.textContent).not.toContain("Server wording.");
      await expect.element(screen.getByRole("button", { name: "Retry delivery" })).toBeVisible();
    },
  );

  it("waits for someone with update permission before offering a merge of the correction", async () => {
    reset();
    state.canOpen = false;
    state.repair = "ci_failed";
    state.prHead = "initial";
    state.prDecision = "earlier-gate";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /Retry delivery|Update pull request|Confirm merge/,
    );
    expect(screen.container.textContent).toContain("Ask a project owner");
    expect(state.deliver).not.toHaveBeenCalled();
  });
  it.each([null, "https://github.com/org/demo/pull/9", "https://previous.test/org/demo/pull/8"])(
    "holds an incomplete or inconsistent saved pull request (%s)",
    async (url) => {
      reset();
      state.opened = true;
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      state.savedUrl = url;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).not.toMatch(
        /Check pull request|Retry delivery|Review delivery/,
      );
      expect(screen.container.textContent).toContain(
        "Check the repository and pull request number.",
      );
      expect(screen.container.textContent).toContain("Project manager");
    },
  );
  it.each(["original head", "unconfirmed update", "unconfirmed creation"])(
    "checks the %s without opening or merging a PR",
    async (head) => {
      reset();
      state.pendingCreate = head === "unconfirmed creation";
      state.opened = !state.pendingCreate;
      if (state.pendingCreate) state.remoteStatus = "remote_unknown_parked";
      const updating = head === "unconfirmed update";
      state.prHead = updating ? "initial" : "abc";
      state.prDecision = updating ? "earlier-gate" : "gate:run:approve_pr:decision-7";
      if (updating) {
        state.repair = "changes_requested";
        state.remoteStatus = "remote_unknown_parked";
      }
      state.canMerge = false;
      state.role = "developer";
      const firstCheck = Promise.withResolvers<never>();
      state.check.mockReturnValueOnce(firstCheck.promise).mockResolvedValueOnce(
        AsyncResult.success({
          correlation: {
            projectId: "alpha",
            requestId: "root",
            correlationId: "corr",
            repo: "org/demo",
            baseBranch: "main",
            intentRevision: 2,
            prBranch: "factory/checkout",
            prHeadSha: "abc",
            prDecisionId: "gate:run:approve_pr:decision-7",
            prNumber: 8,
            prUrl: "https://github.com/org/demo/pull/8",
            status: "pr_opened",
            updatedAtMs: 2,
          },
        }),
      );
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).toContain("Check pull request");
      if (state.pendingCreate)
        expect(screen.container.textContent).not.toContain("Open a pull request");
      const check = screen.getByRole("button", { name: "Check pull request" });
      await userEvent.click(check);
      await expect.element(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
      firstCheck.reject(new Error("Resolve outstanding review conversations"));
      await expect
        .element(screen.getByRole("alert"))
        .toHaveTextContent("Resolve outstanding review conversations");
      await userEvent.click(check);
      if (state.pendingCreate) {
        await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
        expect(screen.container.textContent).not.toContain("Checks and reviews passed");
      } else
        await expect
          .element(screen.getByText("Checks and reviews passed for this build."))
          .toBeVisible();
      expect(state.check).toHaveBeenCalledWith(
        expect.anything(),
        env,
        expect.objectContaining({
          expectedPrNumber: state.pendingCreate ? null : 8,
          expectedPrHost: "github.com",
          correlationId: "corr",
          decisionId: "gate:run:approve_pr:decision-7",
          expectedHeadSha: "abc",
        }),
      );
      expect(state.deliver).not.toHaveBeenCalled();
      expect(state.open).not.toHaveBeenCalled();
      expect(screen.container.textContent).not.toMatch(
        /Retry delivery|Confirm merge|Review delivery|Update pull request/,
      );
    },
  );
  it.each(["pending review", "failed GitHub check"])(
    "keeps a passing check's receipt after the cleared %s is saved",
    async (hold) => {
      reset();
      state.opened = true;
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      if (hold === "pending review") state.remoteStatus = "pr_pending_review";
      else state.repair = "ci_failed";
      state.check.mockImplementationOnce(async () => {
        // The server saves the cleared hold before it answers, so the view refreshes to it.
        state.remoteStatus = null;
        state.repair = null;
        state.updatedAtMs = 2;
        return AsyncResult.success({
          correlation: {
            projectId: "alpha",
            requestId: "root",
            correlationId: "corr",
            repo: "org/demo",
            baseBranch: "main",
            intentRevision: 2,
            prBranch: "factory/checkout",
            prHeadSha: "abc",
            prDecisionId: "gate:run:approve_pr:decision-7",
            prNumber: 8,
            prUrl: "https://github.com/org/demo/pull/8",
            status: "pr_opened",
            updatedAtMs: 2,
          },
        });
      });
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await userEvent.click(screen.getByRole("button", { name: "Check pull request" }));
      await expect
        .element(screen.getByText("Checks and reviews passed for this build."))
        .toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Review delivery" })).toBeVisible();
      expect(screen.container.textContent).not.toMatch(/Retry delivery|Checks failed/);
    },
  );
  it("honors a project override that permits merge only after someone else opens the PR", async () => {
    reset();
    state.canOpen = false;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).not.toMatch(/Review delivery|Confirm merge/);
    expect(screen.container.textContent).not.toContain("Open a pull request");
    state.opened = true;
    state.prHead = "abc";
    state.prDecision = "gate:run:approve_pr:decision-7";
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("Check pull request");
    state.check.mockRejectedValueOnce(new Error("Waiting for CI"));
    await userEvent.click(screen.getByRole("button", { name: "Check pull request" }));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Waiting for CI");
    expect(state.deliver).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
    await expect.element(screen.getByRole("button", { name: "Confirm merge" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("create or reuse");
    expect(screen.container.textContent).toContain(
      "Pull request #8 · Factory will request a squash merge only if GitHub review and CI have passed.",
    );
    expect(state.open).not.toHaveBeenCalled();
  });
  it("holds delivery when the approval belongs to another review of the same build", async () => {
    reset();
    state.opened = true;
    state.prHead = "abc";
    state.prDecision = "earlier-gate";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Retry delivery");
    expect(screen.container.textContent).toContain("earlier-gate");
    expect(state.deliver).not.toHaveBeenCalled();
    state.prDecision = "gate:run:approve_pr:decision-7";
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    // Nothing has been attempted on this PR yet, so the action is a first delivery.
    await expect.element(screen.getByRole("button", { name: "Review delivery" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Retry delivery");
  });
  it.each(["changes_requested", "ci_failed"] as const)(
    "shows the owner and %s when resuming a repair on the same PR",
    async (reason) => {
      reset();
      state.repair = reason;
      state.prHead = "initial";
      state.prDecision = "earlier-gate";
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).toContain("Owner · Project manager");
      expect(screen.container.textContent).toContain(
        reason === "changes_requested" ? "GitHub · Changes requested" : "GitHub · Checks failed",
      );
      expect(screen.container.textContent).not.toContain("Verification failed");
      await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
      await expect.element(screen.getByRole("button", { name: "Confirm merge" })).toBeVisible();
      expect(state.deliver).not.toHaveBeenCalled();
      state.prHead = "already-repaired";
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).toContain("different change");
      expect(screen.container.textContent).not.toContain("Confirm merge");
      expect(screen.container.textContent).toContain("already-repaired");
      expect(screen.container.textContent).not.toContain("initial");
    },
  );
  it.each([
    [
      "changes_requested",
      "A reviewer requested changes on GitHub, or a review conversation is still open. Once the reviewer approves or dismisses the request and the conversations are resolved, check the pull request again.",
    ],
    [
      "ci_failed",
      "A GitHub check failed on this pull request. Fix it or run it again on GitHub, then check the pull request again.",
    ],
  ] as const)("says what clears GitHub's %s on the verified build", async (reason, next) => {
    reset();
    // GitHub's feedback landed on the verified build's own head.
    state.repair = reason;
    state.repairHead = "abc";
    state.prHead = "abc";
    state.prDecision = "gate:run:approve_pr:decision-7";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain(next);
    expect(screen.container.textContent).not.toMatch(
      /Verification failed|request changes to the build|Check the failed step/,
    );
    await expect.element(screen.getByRole("button", { name: "Check pull request" })).toBeVisible();
  });
  it.each(["changes_requested", "ci_failed", "pr_conflict"] as const)(
    "explains the one-correction limit when the replacement gets %s",
    async (reason) => {
      reset();
      state.opened = true;
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      if (reason === "pr_conflict") state.remoteStatus = reason;
      else state.repair = reason;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).toContain("Owner · Project manager");
      expect(screen.container.textContent).toContain("One correction has already been published");
      expect(screen.container.textContent).toContain("start a new request");
      expect(screen.container.textContent).not.toMatch(/Update pull request|approve the new build/);
      await expect
        .element(screen.getByRole("button", { name: "Check pull request" }))
        .toBeVisible();
      expect(state.deliver).not.toHaveBeenCalled();
    },
  );
  it("withdraws the publish receipt when the refreshed preview is unavailable", async () => {
    reset();
    state.previewReadFailed = true;
    state.publish.mockResolvedValueOnce(
      AsyncResult.success({ card: { state: "ready", edgeDetail: null } }),
    );
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Publish preview" }));
    await expect.element(screen.getByText(/Preview access could not be confirmed/)).toBeVisible();
    expect(screen.container.textContent).not.toContain("Preview · ready");
  });

  it.each([
    ["local", "Opens only on the server computer, for 24 hours."],
    [
      "external",
      "Anyone who can open its web address can see it. Anduril doesn’t ask them to sign in.",
    ],
    ["invalid", null],
    [null, null],
  ] as const)(
    "says who a published preview reaches before it is pressed (%s)",
    async (host, reach) => {
      reset();
      state.previewHost = host;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await expect.element(screen.getByRole("heading", { name: "Try this build" })).toBeVisible();
      const publish = screen.getByRole("button", { name: "Publish preview" });
      if (reach === null) expect(publish.query()).toBeNull();
      else await expect.element(publish).toHaveAccessibleDescription(reach);
    },
  );
  it("respects a denied preview permission even for an owner who can deliver", async () => {
    reset();
    state.canPublish = false;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByRole("button", { name: "Review delivery" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Publish preview" }).query()).toBeNull();
  });

  it("reads the current request, publishes its verified candidate and requires confirmation on every delivery attempt", async () => {
    reset();
    state.publish.mockResolvedValue(
      AsyncResult.success({ card: { state: "ready", edgeDetail: null } }),
    );
    state.deliver.mockRejectedValueOnce(new Error("Checks pending")).mockResolvedValueOnce(
      AsyncResult.success({
        delivery: {
          correlationId: "corr",
          headSha: "abc",
          prBranch: "factory/checkout",
          prNumber: 8,
          mergeCommitSha: "merged-head",
          mergeMethod: "squash",
          prUrl: "https://github.com/org/demo/pull/8",
        },
      }),
    );
    await using screen = await render(slot);
    expect(state.correlation).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(state.correlation).toHaveBeenCalledWith({
      environmentId: env,
      input: { requestId: "root" },
    });
    expect(state.manifest).toHaveBeenCalledWith({
      environmentId: env,
      input: { correlationId: "corr" },
    });
    await userEvent.click(screen.getByRole("button", { name: "Publish preview" }));
    expect(state.publish).toHaveBeenCalledWith(expect.anything(), env, {
      requestId: "root",
      verifiedCandidateId: "candidate",
    });
    await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
    await expect.poll(() => screen.container.textContent).toContain("org/demo → main");
    expect(screen.container.textContent).toContain("create or reuse a pull request");
    await userEvent.click(screen.getByText("Changed files (2)"));
    expect(state.deliver).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Checks pending");
    expect(state.deliver).toHaveBeenCalledWith(expect.anything(), env, {
      correlationId: "corr",
      repo: "org/demo",
      expectedPrHost: "github.com",
      baseBranch: "main",
      title: "Update checkout",
      summary: "Reviewed checkout",
      decisionId: "gate:run:approve_pr:decision-7",
      expectedBuildId: "build",
      expectedHeadSha: "abc",
      expectedIntentRevision: 2,
    });
    await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
    expect(state.deliver).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    await expect.poll(() => screen.container.textContent).toContain("merged-head");
    expect(state.deliver).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["waiver", "first"],
    ["waiver", "only"],
    ["pm_signoff", "first"],
    ["pm_signoff", "only"],
  ] as const)(
    "never takes an approved %s card as the release approval (listed %s)",
    async (extraCard, waiver) => {
      reset();
      state.waiver = waiver;
      state.extraCard = extraCard;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      if (waiver === "only") {
        expect(screen.container.textContent).toContain(
          extraCard === "pm_signoff"
            ? "This build was approved at a step that does not need a gate approver or the owner, so it cannot merge. Publish a workflow version whose step after the build needs one of them, then run it again."
            : "Approve this build in Decisions before merging.",
        );
        expect(screen.container.textContent).not.toContain("Review delivery");
        return;
      }
      await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
      await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
      expect(state.deliver).toHaveBeenCalledWith(
        expect.anything(),
        env,
        expect.objectContaining({ decisionId: "gate:run:approve_pr:decision-7" }),
      );
    },
  );
  it("asks for the release gate, not a new workflow, while that gate awaits approval", async () => {
    reset();
    state.waiver = "first";
    state.extraCard = "pm_signoff";
    state.approved = false;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect
      .element(screen.getByRole("button", { name: "Approve this build", exact: true }))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Publish a workflow version");
    await screen.rerender(reviewSlot(null, null, true));
    expect(screen.container.textContent).toContain("There is nothing to approve yet.");
    expect(screen.container.textContent).not.toContain("Approve this build");
  });
  it.each(["approved", "open"] as const)(
    "lets a later release gate that is %s decide the merge of a PR opened under approve_pr",
    async (later) => {
      reset();
      state.opened = true;
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      state.waiver = "first";
      state.extraCard = later === "approved" ? "deploy" : "deploy_open";
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      if (later === "open") {
        expect(screen.container.textContent).toContain("Approval is on hold.");
        expect(screen.container.textContent).not.toContain("Review delivery");
        return;
      }
      await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
      await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
      expect(state.deliver).toHaveBeenCalledWith(
        expect.anything(),
        env,
        expect.objectContaining({ decisionId: "gate:run:approve_pr:decision-7" }),
      );
    },
  );
  it("discloses YOLO clearance even when the manifest lists no sensitive files", async () => {
    reset();
    state.sensitivePaths = [];
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect
      .element(screen.getByText("Sensitive files (0) · YOLO clearance without engineer review"))
      .toBeVisible();
  });
  it("shows sensitive changes and holds unrelated approvals and stale PRs", async () => {
    reset();
    state.chat = true;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByText("Changed files (2)"));
    await expect.element(screen.getByText("src/auth.ts")).toBeVisible();
    expect(screen.container.textContent).toContain("YOLO clearance without engineer review");
    expect(screen.container.textContent).toContain("Approve this build in Decisions");
    expect(screen.container.textContent).not.toContain("Review delivery");
    await userEvent.click(screen.getByTestId("factory-review-build"));
    state.chat = false;
    state.prHead = "other";
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("different change");
    expect(screen.container.textContent).not.toContain("Review delivery");
    expect(state.deliver).not.toHaveBeenCalled();
  });
  it.each(["update", "approval", "merge", "repository"] as const)(
    "keeps the original PR after a mismatched %s receipt",
    async (kind) => {
      reset();
      state.prHead = "initial";
      state.repair = "changes_requested";
      state.prDecision = "earlier-gate";
      const prNumber = kind === "approval" || kind === "repository" ? 8 : 9;
      const repo = kind === "repository" ? "org/other" : "org/demo";
      const receipt = {
        correlationId: "corr",
        prBranch: "factory/checkout",
        prNumber,
        prUrl: `https://github.com/${repo}/pull/${prNumber}`,
      };
      const merging = kind === "merge" || kind === "repository";
      if (merging) {
        state.deliver.mockResolvedValueOnce(
          AsyncResult.success({
            delivery: { ...receipt, headSha: "abc", mergeCommitSha: "wrong-merge" },
          }),
        );
      } else {
        state.open.mockResolvedValueOnce(
          AsyncResult.success({
            correlation: {
              ...receipt,
              projectId: "alpha",
              requestId: "root",
              intentRevision: 2,
              repo: "org/demo",
              baseBranch: "main",
              prHeadSha: "abc",
              status: "pr_opened",
              prDecisionId: kind === "approval" ? "earlier-gate" : "gate:run:approve_pr:decision-7",
            },
          }),
        );
      }
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await userEvent.click(
        screen.getByRole("button", { name: merging ? "Retry delivery" : "Update pull request" }),
      );
      expect(screen.container.textContent).toContain("Update pull request #8");
      expect(screen.container.textContent).not.toContain("create or reuse");
      await userEvent.click(
        screen.getByRole("button", { name: merging ? "Confirm merge" : "Confirm", exact: true }),
      );
      expect(screen.container.textContent).toContain(
        merging ? "does not match this build" : "Confirm the remote branch",
      );
      await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
      expect(screen.container.textContent).not.toMatch(/wrong-merge|Review revert|Pull request #9/);
      if (!merging) expect(screen.container.textContent).toContain("Update pull request");
    },
  );
  it("refuses to present a different head as a successful merge or offer its revert", async () => {
    reset();
    state.deliver.mockResolvedValueOnce(
      AsyncResult.success({
        delivery: {
          correlationId: "corr",
          headSha: "other",
          prBranch: "factory/checkout",
          mergeCommitSha: "wrong-merge",
        },
      }),
    );
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    await expect.poll(() => screen.container.textContent).toContain("does not match this build");
    expect(screen.container.textContent).not.toMatch(/wrong-merge|Review revert/);
  });
  it("requires a refreshed approval bound to the reviewed build and never merges on approval", async () => {
    reset();
    state.approved = false;
    state.decide.mockResolvedValue(AsyncResult.success({}));
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(
      screen.getByTestId("decision-approve-button-gate:run:approve_pr:decision-7"),
    );
    expect(state.decide).not.toHaveBeenCalled();
    await userEvent.fill(
      screen.getByTestId("decision-rationale-input-gate:run:approve_pr:decision-7"),
      "Reviewed the preview",
    );
    await userEvent.click(screen.getByRole("button", { name: "Approve with this note" }));
    expect(state.decide).toHaveBeenCalledWith(
      expect.anything(),
      env,
      expect.objectContaining({
        action: "approve",
        decisionId: "gate:run:approve_pr:decision-7",
        rationale: "Reviewed the preview",
        seenBinding: { intentRevision: 2, headRevision: "abc", build: "build" },
      }),
    );
    expect(screen.container.textContent).not.toContain("Review delivery");
    state.approved = true;
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByRole("button", { name: "Review delivery" })).toBeVisible();
    const place = screen.getByTestId("build-decision").element().textContent;
    expect(place).toContain("Approved. Open a pull request on GitHub next.");
    expect(place).not.toContain("Add to my project");
    expect(state.deliver).not.toHaveBeenCalled();
  });
  it.each(["stopped", "unconfirmed"] as const)(
    "keeps %s candidate files and proof read-only",
    async (progress) => {
      reset();
      state.remoteStatus = "failed";
      state.pendingMerge = progress === "unconfirmed";
      state.opened = state.pendingMerge;
      state.approved = state.pendingMerge;
      await using screen = await render(reviewSlot(null, progress));
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const text = screen.container.textContent;
      expect(text).toContain("index.html");
      expect(text).toContain("Changed files");
      await userEvent.click(screen.getByText("Check details"));
      await expect.element(screen.getByTestId("verdict-summary-table")).toBeVisible();
      expect(text).not.toMatch(
        /Workflow failed|Check results will appear|Review delivery|Send back|Approve this build|Verify again|Publish preview/,
      );
      expect(
        screen.getByTestId("decision-approve-button-gate:run:approve_pr:decision-7").query(),
      ).toBeNull();
      if (state.pendingMerge) {
        expect(text).toContain("Remote outcome unconfirmed");
        expect(text).toContain("Pull request #8");
        expect(text).not.toContain("Check the failed step");
      }
    },
  );
  it.each([
    ["denied", "Access denied"],
    ["unavailable", "Service unavailable"],
  ])("shows a stopped manifest failure (%s) with refresh", async (status, detail) => {
    reset();
    state.remoteStatus = "failed";
    state.status = status;
    await using screen = await render(reviewSlot(null, "stopped"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.querySelector("details")?.textContent).toContain(detail);
    await expect
      .element(screen.getByRole("button", { name: "Refresh", exact: true }))
      .toBeVisible();
  });
  it("keeps preview and proof failures visible when the manifest is missing", async () => {
    reset();
    state.remoteStatus = "running";
    state.status = "missing";
    state.previewReadFailed = true;
    state.reportDenied = true;
    await using screen = await render(
      <FactoryB2Slot {...reviewSlot(null, "building").props} expectedRunId="next" />,
    );
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("Proof access denied");
    expect(screen.container.textContent).toContain("Preview access could not be confirmed");
    expect(screen.container.textContent).not.toContain("Candidate manifest not found");
  });
  it("does not promise results or repeat the headline after an interrupted turn", async () => {
    reset();
    state.remoteStatus = "failed";
    state.status = "missing";
    await using screen = await render(reviewSlot(null, "stopped"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).not.toMatch(
      /Workflow failed|Build stopped|Check results will appear|Waiting for a build|Candidate manifest not found|Approve this build/,
    );
    expect(screen.getByTestId("candidate-review").query()).toBeNull();
    state.status = "verified";
    await screen.rerender(
      <FactoryB2Slot {...reviewSlot(null, "stopped").props} expectedRunId="different-run" />,
    );
    expect(screen.container.textContent).not.toContain("index.html");
    expect(screen.getByTestId("verdict-summary-table").query()).toBeNull();
  });
  it("keeps the GitHub warning ahead of a blocked ticket with no manifest", async () => {
    reset();
    state.remoteStatus = "failed";
    state.pendingMerge = true;
    state.status = "missing";
    await using screen = await render(reviewSlot(null, "unconfirmed"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("Remote outcome unconfirmed");
    expect(screen.container.textContent).not.toMatch(/Waiting for a build|Check the failed step/);
    state.pendingMerge = false;
    state.remoteStatus = "budget_exceeded";
    await screen.rerender(reviewSlot(null, "blocked"));
    expect(screen.container.textContent).toContain("Budget reached");
  });
  it("uses the running correlation when the board is unavailable and hides old evidence", async () => {
    reset();
    state.remoteStatus = "running";
    state.status = "missing";
    state.unreadProof = true;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("The build is still running");
    expect(screen.container.textContent).not.toMatch(
      /Candidate manifest not found|Not all checks passed|Blocked/i,
    );
    expect(screen.getByTestId("verdict-summary-table").query()).toBeNull();
  });

  it("waits for the builder but reports a missing build after completion", async () => {
    reset();
    state.remoteStatus = "running";
    state.status = "missing";
    state.unreadProof = true;
    await using screen = await render(reviewSlot(null, "building"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("The build is still running");
    expect(screen.container.textContent).not.toMatch(
      /Candidate manifest not found|Not all checks passed|Blocked/i,
    );
    await screen.rerender(reviewSlot(null, "startFailed"));
    expect(screen.container.textContent).toContain("Failed to start");
    expect(screen.container.textContent).not.toContain("The build is still running");
    state.remoteStatus = null;
    await screen.rerender(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("Candidate manifest not found");
  });

  it.each([
    ["failed", "Workflow failed", "Check the failed step"],
    ["budget_exceeded", "Budget reached", "review the request spend"],
  ] as const)(
    "explains a %s run that stopped before producing a build",
    async (status, reason, next) => {
      reset();
      state.remoteStatus = status;
      state.status = "missing";
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const text = screen.container.textContent;
      expect(text).toContain(reason);
      expect(text).toContain("Owner · Project manager");
      expect(text).toContain(next);
      expect(text).not.toMatch(/Candidate manifest not found|Waiting for a build|Review delivery/);
    },
  );
  it.each(["create", "merge", "correction", "missing commit", "missing method"])(
    "keeps an unconfirmed %s visible when the build cannot be read",
    async (operation) => {
      reset();
      state.remoteStatus = operation.startsWith("missing") ? "merged" : "remote_unknown_parked";
      state.missingMethod = operation === "missing method";
      state.merged = state.missingMethod ? "unverified-merge" : null;
      state.pendingCreate = operation === "create";
      state.pendingMerge = operation === "merge";
      state.opened = !state.pendingCreate;
      state.status = "missing";
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const text = screen.container.textContent;
      expect(text).toContain("Remote outcome unconfirmed");
      expect(text).toContain("Owner · Project manager");
      expect(text).toContain("Confirm the remote branch and pull request state");
      expect(text).toContain("Candidate manifest not found");
      expect(text).not.toMatch(
        /Open a pull request|Review delivery|Retry delivery|Review revert|unverified-merge/,
      );
    },
  );
  it("keeps an unanswered PR creation visible when the workflow stops", async () => {
    reset();
    state.remoteStatus = "budget_exceeded";
    state.pendingCreate = true;
    state.prHead = "abc";
    state.prDecision = "gate:run:approve_pr:decision-7";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const text = screen.getByTestId("candidate-review").element().textContent;
    expect(text).toContain("Budget reached");
    expect(text).toContain("Owner · Project manager");
    expect(text).toContain("Remote outcome unconfirmed");
    expect(text).toContain("Confirm the remote branch and pull request state");
    expect(text).not.toMatch(
      /Open a pull request|Review delivery|Retry delivery|A retry can merge/,
    );
  });
  it.each([
    ["stale", null],
    ["superseded", null],
    ["stale", "pr_closed"],
    ["superseded", "pr_pending_review"],
    ["stale", "pr_blocked"],
    ["stale", "remote_unknown_parked"],
  ] as const)(
    "retires PR feedback when verification is %s and PR status is %s",
    async (status, remoteStatus) => {
      reset();
      state.status = status;
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      state.opened = true;
      state.remoteStatus = remoteStatus;
      if (!remoteStatus) state.repair = "changes_requested";
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const review = screen.getByTestId("candidate-review").element().textContent;
      expect(review).toContain("Build superseded");
      expect(review).toContain("Owner · Project manager");
      expect(review).toContain("Refresh to load its replacement.");
      expect(review).not.toMatch(
        /Changes requested|Refresh after verification finishes|Retry delivery|Reopen this pull request|Check again when GitHub review|A retry can merge it/,
      );
      if (remoteStatus === "remote_unknown_parked") {
        expect(review).toContain("Remote outcome unconfirmed");
        expect(review).toContain("Confirm the remote branch");
      } else expect(review).not.toContain("Confirm the remote branch");
      await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
      expect(state.deliver).not.toHaveBeenCalled();
    },
  );
  it.each(["cancelled", "failed", "superseded", "timed_out", "budget_exceeded"] as const)(
    "withdraws delivery controls for a verified build when the run is %s",
    async (status) => {
      reset();
      state.remoteStatus = status;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).not.toMatch(
        /Open a pull request|Review delivery|Retry delivery/,
      );
      expect(screen.container.textContent).toContain("Owner · Project manager");
      expect(screen.container.textContent).toContain("Refresh");
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      state.repair = "changes_requested";
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
      expect(screen.container.textContent).toContain("Owner · Project manager");
      expect(screen.container.textContent).not.toMatch(
        /Changes requested|One correction has already been published|Retry delivery/,
      );
    },
  );
  it.each([
    ["pr_pending_review", "Awaiting review"],
    ["pr_pending_checks", "Checks pending"],
  ] as const)("keeps the owner and refresh action visible for %s", async (status, label) => {
    reset();
    state.remoteStatus = status;
    state.opened = true;
    state.prHead = "abc";
    state.prDecision = "gate:run:approve_pr:decision-7";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain(label);
    expect(screen.container.textContent).toContain(
      "No successful check since the server restarted.",
    );
    expect(screen.container.textContent).toContain("Owner · Project manager");
    expect(screen.container.textContent).toContain(
      "This build needs an approving review and a successful automated check. Check again after both finish on GitHub.",
    );
    await expect.element(screen.getByRole("button", { name: "Check pull request" })).toBeVisible();
    expect(state.deliver).not.toHaveBeenCalled();
  });
  it("reviews a build whose manifest carries no candidate id", async () => {
    reset();
    state.unnamedCandidate = true;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByRole("button", { name: "Open a pull request" })).toBeVisible();
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();
  });
  it("names the request's owner when the project knows their name", async () => {
    reset();
    state.remoteStatus = "pr_pending_review";
    state.opened = true;
    state.prHead = "abc";
    state.prDecision = "gate:run:approve_pr:decision-7";
    state.ownerName = "Dana Reyes";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("Awaiting review");
    expect(screen.container.textContent).toContain("Owner · Dana Reyes");
    expect(screen.container.textContent).not.toContain("owner-123");
  });
  it.each([
    [["owner"], "Project owner"],
    [["pm"], "Project manager"],
  ])("names an owner without a display name by role %j, never by id", async (roles, name) => {
    reset();
    state.remoteStatus = "pr_pending_review";
    state.opened = true;
    state.prHead = "abc";
    state.prDecision = "gate:run:approve_pr:decision-7";
    state.ownerName = "";
    state.ownerRoles = roles;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("Awaiting review");
    expect(screen.container.textContent).toContain(`Owner · ${name}`);
    expect(screen.container.textContent).not.toContain("owner-123");
  });
  it("offers one verified replacement after a merge conflict on the original PR", async () => {
    reset();
    state.remoteStatus = "pr_conflict";
    state.opened = true;
    state.prHead = "initial";
    state.prDecision = "prior";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
    expect(screen.container.textContent).toContain("Resolve conflicts");
    expect(screen.container.textContent).toContain("Owner · Project manager");
    await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
    expect(screen.container.textContent).toContain("gate:run:approve_pr:decision-7");
    expect(state.open).not.toHaveBeenCalled();
    expect(state.deliver).not.toHaveBeenCalled();
  });
  it("keeps the closed pull request visible with a next action and no duplicate creation", async () => {
    reset();
    state.remoteStatus = "pr_closed";
    state.opened = true;
    state.prHead = "abc";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
    expect(screen.container.textContent).toContain("Closed");
    expect(screen.container.textContent).toContain("Owner · Project manager");
    expect(screen.container.textContent).toContain(
      "Reopen this pull request on GitHub before retrying delivery.",
    );
    expect(screen.container.textContent).toContain("Retry delivery");
    expect(screen.container.textContent).not.toMatch(/Open a pull request|Review revert/);
    expect(state.deliver).not.toHaveBeenCalled();
  });
  it.each([
    ["blocked merge", "GitHub blocked the merge. Check the branch rules and required checks"],
    [
      "refused pull request",
      "GitHub did not open the pull request: HTTP 422. Fix the cause, then open it again.",
    ],
  ] as const)(
    "keeps GitHub's reason for a %s after the attempt is saved",
    async (scenario, reason) => {
      reset();
      const opening = scenario === "refused pull request";
      if (!opening) {
        state.opened = true;
        state.prHead = "abc";
        state.prDecision = "gate:run:approve_pr:decision-7";
      }
      (opening ? state.open : state.deliver).mockImplementationOnce(async () => {
        // The server saves the outcome before it answers, so the view refreshes to a newer run.
        if (scenario === "blocked merge") state.remoteStatus = "pr_blocked";
        state.updatedAtMs = 2;
        return AsyncResult.failure(
          Cause.fail(new FactoryExecutionError({ reason: "execution_failed", message: reason })),
        );
      });
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      if (opening) {
        await userEvent.click(screen.getByRole("button", { name: "Open a pull request" }));
        await userEvent.click(screen.getByRole("button", { name: "Confirm", exact: true }));
      } else {
        await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
        await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
      }
      await expect.element(screen.getByText(reason)).toBeVisible();
      await expect
        .element(
          screen.getByRole("button", { name: opening ? "Open a pull request" : "Retry delivery" }),
        )
        .toBeVisible();
    },
  );
  it.each([
    [
      "changes_requested",
      "changes requested by reviewers",
      "A reviewer requested changes on GitHub, or a review conversation is still open.",
    ],
    [
      "ci_failed",
      "CI failed",
      "A GitHub check failed on this pull request. Fix it or run it again on GitHub, then check the pull request again.",
    ],
    [
      "pr_pending_review",
      "waiting for approving review on the verified head",
      "This build needs an approving review and a successful automated check. Check again after both finish on GitHub.",
    ],
    [
      "pr_closed",
      "Reopen PR #8 on GitHub before retrying delivery.",
      "Reopen this pull request on GitHub before retrying delivery.",
    ],
  ] as const)(
    "gives one instruction when GitHub holds the merge with %s",
    async (hold, reason, next) => {
      reset();
      state.opened = true;
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      const message =
        hold === "pr_closed" ? reason : `PR #8 held: ${reason}. Retry delivery after resolution.`;
      state.deliver.mockImplementationOnce(async () => {
        if (hold === "changes_requested" || hold === "ci_failed") {
          state.repair = hold;
          state.repairHead = "abc";
        } else state.remoteStatus = hold;
        state.updatedAtMs = 2;
        return AsyncResult.failure(
          Cause.fail(new FactoryExecutionError({ reason: "execution_failed", message })),
        );
      });
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
      await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
      await expect.element(screen.getByText(next, { exact: false })).toBeVisible();
      expect(screen.container.textContent).not.toContain(message);
      expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    },
  );
  it.each(["tool", "login", "push", "create", "branch"] as const)(
    "gives a next step for %s without exposing diagnostics",
    async (kind) => {
      reset();
      const detail = kind === "login" ? "gh auth login" : "tool diagnostic";
      state.open.mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(
            new FactoryExecutionError({
              reason: "execution_failed",
              message: "raw failure",
              githubIssue: { kind, detail },
            }),
          ),
        ),
      );
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await userEvent.click(screen.getByRole("button", { name: "Open a pull request" }));
      await userEvent.click(screen.getByRole("button", { name: "Confirm", exact: true }));
      const review = screen.getByTestId("candidate-review");
      await expect
        .element(
          review.getByText(
            {
              tool: /Install GitHub CLI/,
              login: /gh auth login in a terminal/,
              push: /write access/,
              create: /open pull requests/,
              branch: /already in use/,
            }[kind],
          ),
        )
        .toBeVisible();
      const identifiers = review
        .getByText("Technical details")
        .last()
        .element()
        .closest("details")!;
      expect(identifiers.textContent).toContain("Head abc");
      expect(identifiers.open).toBe(false);
      const diagnostic = review.getByText(detail, { exact: true });
      await expect.element(diagnostic).not.toBeVisible();
      await userEvent.click(review.getByText("Error details"));
      await expect.element(diagnostic).toBeVisible();
      expect(identifiers.open).toBe(false);
    },
  );
  it.each(["waiting", "history", "unavailable"] as const)(
    "shows the last GitHub observation for %s",
    async (mode) => {
      reset();
      state.opened = true;
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      state.remoteStatus = mode === "waiting" ? "pr_pending_review" : "remote_unknown_parked";
      state.observation = {
        checkedAt: 1700000000000,
        failed: true,
        checks: ["Tests <img>"],
        reviewers: ["alex"],
        ...(mode === "waiting" ? {} : { landing: mode }),
      };
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await expect.element(screen.getByRole("link", { name: "Pull request #8" })).toBeVisible();
      await expect
        .element(screen.getByText("Last successful check of GitHub", { exact: false }))
        .toBeVisible();
      expect(screen.container.textContent).toContain("The latest check could not confirm");
      expect(screen.container.textContent).toContain("Tests <img>");
      expect(screen.container.textContent).toContain("alex");
      if (mode !== "waiting") {
        expect(screen.container.textContent).toContain("Merged on GitHub, delivery unconfirmed");
        expect(screen.container.textContent).not.toContain("Remote outcome unconfirmed");
      }
      expect(state.deliver).not.toHaveBeenCalled();
    },
  );
  it("keeps a refusal that is not GitHub's hold beside the explained state", async () => {
    reset();
    state.remoteStatus = "pr_pending_review";
    state.opened = true;
    state.prHead = "abc";
    state.prDecision = "gate:run:approve_pr:decision-7";
    state.deliver.mockImplementationOnce(async () =>
      AsyncResult.failure(
        Cause.fail(
          new FactoryExecutionError({ reason: "not_permitted", message: "Role revoked." }),
        ),
      ),
    );
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Role revoked.");
  });
  it("drops a lost-proof delivery error once the build is verified again", async () => {
    reset();
    state.canSteer = true;
    const reason =
      "Proof for this build is missing or changed since it was verified. Verify the build again before approving.";
    state.open.mockImplementationOnce(async () => {
      state.reverify = "proof_lost";
      return AsyncResult.failure(
        Cause.fail(new FactoryExecutionError({ reason: "execution_failed", message: reason })),
      );
    });
    state.rerun.mockImplementationOnce(async () => {
      state.reverify = undefined;
      return AsyncResult.success({ status: "pending", replayed: false });
    });
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Open a pull request" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm", exact: true }));
    await expect.element(screen.getByText(reason).last()).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Verify again" }));
    await expect.element(screen.getByRole("button", { name: "Open a pull request" })).toBeVisible();
    expect(screen.container.textContent).not.toContain(reason);
    expect(
      [...screen.container.querySelectorAll("button")].map((button) => button.textContent),
    ).not.toContain("Retry delivery");
  });
  it("shows the branch protection hold after a refresh without reporting a failed build", async () => {
    reset();
    state.remoteStatus = "pr_blocked";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("Blocked");
    expect(screen.container.textContent).toContain("Owner · Project manager");
    expect(screen.container.textContent).toContain("Confirm the remote branch");
    expect(screen.container.textContent).toContain("Retry delivery");
    expect(screen.container.textContent).not.toContain("Verification failed");
    expect(state.deliver).not.toHaveBeenCalled();
  });
  it.each([
    "merged",
    "pr_opened",
    "newer hold",
    "merged on update",
    "late check",
    "pending merge",
    "pending merge still open",
    "pending merge cleared",
    "reconfirmed merge",
  ] as const)(
    "shows the confirmed %s result while the saved view is still parked",
    async (outcome) => {
      reset();
      const updating = outcome === "merged on update";
      state.pendingMerge = outcome.startsWith("pending merge");
      if (outcome === "reconfirmed merge") state.merged = "confirmed-merge";
      const status =
        outcome === "pr_opened" ||
        outcome === "newer hold" ||
        outcome === "pending merge still open" ||
        outcome === "pending merge cleared"
          ? "pr_opened"
          : "merged";
      state.remoteStatus = "remote_unknown_parked";
      state.opened = true;
      state.prHead = updating ? "initial" : "abc";
      state.prDecision = updating ? "earlier-gate" : "gate:run:approve_pr:decision-7";
      if (updating) {
        state.repair = "changes_requested";
        state.role = "developer";
        state.canMerge = false;
      }
      (updating ? state.open : state.check).mockResolvedValueOnce(
        AsyncResult.success({
          correlation: {
            projectId: "alpha",
            requestId: "root",
            correlationId: "corr",
            repo: "org/demo",
            baseBranch: "main",
            intentRevision: 2,
            prBranch: "factory/checkout",
            prHeadSha: "abc",
            prDecisionId: "gate:run:approve_pr:decision-7",
            prNumber: 8,
            prUrl: "https://github.com/org/demo/pull/8",
            status,
            updatedAtMs: 2,
            mergeCommitSha: status === "merged" ? "confirmed-merge" : null,
            mergeMethod: status === "merged" ? (state.merged ? "squash" : "merge") : null,
            // GitHub showed the PR still open and idle, so the server cleared the merge hold.
            ...(outcome === "pending merge cleared" ? { pendingDelivery: null } : {}),
          },
        }),
      );
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      if (state.pendingMerge || state.merged) {
        expect(screen.container.textContent).not.toMatch(/Retry delivery|A retry can merge it/);
        expect(screen.container.textContent).toContain("Owner · Project manager");
        expect(screen.container.textContent).toContain("Confirm the remote branch");
      } else expect(screen.container.textContent).toContain("GitHub has not confirmed");
      if (outcome === "late check") state.updatedAtMs = 3;
      if (updating) {
        await userEvent.click(screen.getByRole("button", { name: "Update pull request" }));
        await userEvent.click(screen.getByRole("button", { name: "Confirm", exact: true }));
      } else await userEvent.click(screen.getByRole("button", { name: "Check pull request" }));
      if (outcome === "pending merge still open") {
        expect(screen.container.textContent).not.toMatch(
          /Checks and reviews passed|Retry delivery|Review delivery|Review revert/,
        );
        expect(screen.container.textContent).toContain("Check pull request");
        return;
      }
      if (outcome === "late check") {
        expect(screen.container.textContent).toContain("GitHub has not confirmed");
        expect(screen.container.textContent).not.toMatch(/confirmed-merge|Review revert/);
        return;
      }
      expect(screen.container.textContent).not.toContain("GitHub has not confirmed");
      if (status === "merged") {
        expect(screen.container.textContent).toContain("confirmed-merge");
        expect(screen.container.textContent).not.toMatch(/Retry delivery|Check pull request/);
      } else {
        expect(screen.container.textContent).toContain("Checks and reviews passed");
        expect(screen.container.textContent).not.toContain("Review revert");
        expect(screen.container.textContent).not.toContain("Confirm the remote branch");
        if (outcome === "newer hold") {
          await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
          expect(screen.container.textContent).toContain("Confirm merge");
          state.updatedAtMs = 3;
          await screen.rerender(reviewSlot("checking"));
          expect(screen.container.textContent).toContain("GitHub has not confirmed");
          expect(screen.container.textContent).not.toMatch(
            /Checks and reviews passed|Confirm merge/,
          );
          expect(state.deliver).not.toHaveBeenCalled();
          return;
        }
        state.status = "blocked";
        await userEvent.click(screen.getByRole("button", { name: "Review delivery" }));
        expect(screen.container.textContent).toContain("tests failed");
        expect(screen.container.textContent).not.toMatch(/Checks and reviews passed|Confirm merge/);
      }
      expect(state.deliver).not.toHaveBeenCalled();
      expect(state.open).toHaveBeenCalledTimes(updating ? 1 : 0);
    },
  );
  it.each([
    "remote_unknown_parked",
    "pr_closed",
    "pr_blocked",
    "pr_pending_checks",
    "pr_pending_review",
    "pr_conflict",
    "late merge",
  ] as const)("reconciles a merge after retrying a saved %s hold", async (scenario) => {
    reset();
    const status = scenario === "late merge" ? "pr_blocked" : scenario;
    state.remoteStatus = status;
    state.opened = true;
    state.prHead = status === "pr_conflict" ? "initial" : "abc";
    state.prDecision = status === "pr_conflict" ? "earlier-gate" : "gate:run:approve_pr:decision-7";
    state.deliver.mockResolvedValueOnce(
      AsyncResult.success({
        delivery: {
          correlationId: "corr",
          headSha: "abc",
          prBranch: "factory/checkout",
          prNumber: 8,
          mergeCommitSha: "confirmed-merge",
          mergeMethod: "squash",
          prUrl: "https://github.com/org/demo/pull/8",
        },
      }),
    );
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
    if (scenario === "late merge") state.updatedAtMs = 3;
    await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
    if (scenario === "late merge") {
      expect(state.deliver).toHaveBeenCalledTimes(1);
      expect(screen.container.textContent).not.toMatch(/confirmed-merge|Review revert/);
      expect(screen.container.textContent).toContain("Retry delivery");
      return;
    }
    expect(screen.container.textContent).toContain("confirmed-merge");
    expect(screen.container.textContent).not.toMatch(
      /GitHub has not confirmed|GitHub ·|Retry delivery|Check pull request/,
    );
    expect(state.deliver).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      env,
      expect.objectContaining({ expectedPrNumber: 8 }),
    );
  });
  it.each(["check", "reopen", "retry", "missing method", "changed method", "retry method"])(
    "keeps the hold when a %s result contradicts a recorded merge",
    async (action) => {
      reset();
      state.opened = true;
      state.remoteStatus = "remote_unknown_parked";
      state.prHead = "abc";
      state.prDecision = action.startsWith("retry") ? null : "gate:run:approve_pr:decision-7";
      state.merged = "original-merge";
      const receipt = {
        correlationId: "corr",
        prBranch: "factory/checkout",
        prNumber: 8,
        prUrl: "https://github.com/org/demo/pull/8",
        mergeCommitSha:
          action === "reopen"
            ? null
            : action.endsWith("method")
              ? "original-merge"
              : "different-merge",
        mergeMethod:
          action === "missing method" ? null : action.endsWith("method") ? "merge" : "squash",
      };
      if (action.startsWith("retry")) {
        state.deliver.mockResolvedValueOnce(
          AsyncResult.success({ delivery: { ...receipt, headSha: "abc" } }),
        );
      } else {
        state.check.mockResolvedValueOnce(
          AsyncResult.success({
            correlation: {
              ...receipt,
              projectId: "alpha",
              requestId: "root",
              repo: "org/demo",
              baseBranch: "main",
              intentRevision: 2,
              prHeadSha: "abc",
              prDecisionId: "gate:run:approve_pr:decision-7",
              status: action === "reopen" ? "pr_opened" : "merged",
            },
          }),
        );
      }
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      if (action.startsWith("retry")) {
        await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
        await userEvent.click(screen.getByRole("button", { name: "Confirm merge" }));
      } else await userEvent.click(screen.getByRole("button", { name: "Check pull request" }));
      expect(screen.container.textContent).toContain(
        action.startsWith("retry") ? "GitHub has not confirmed" : "Remote outcome unconfirmed",
      );
      expect(screen.container.textContent).not.toMatch(
        /Checks and reviews passed|Review revert|different-merge/,
      );
    },
  );
  it.each([null, "contradicted-merge"])(
    "keeps the owner and next action visible when the remote outcome is uncertain (%s)",
    async (merge) => {
      reset();
      state.remoteStatus = "remote_unknown_parked";
      state.merged = merge;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).not.toMatch(
        /Review revert|Mergedcontradicted|Merged contradicted/,
      );
      expect(screen.container.textContent).toContain("GitHub has not confirmed");
      // No pull request is recorded, so there is nothing a retry could merge.
      expect(screen.container.textContent).toContain("Open a pull request to try again.");
      expect(screen.container.textContent).not.toContain("A retry can merge it");
      expect(screen.container.textContent).toContain("Owner · Project manager");
      expect(screen.container.textContent).toContain("Retry delivery");
      expect(state.deliver).not.toHaveBeenCalled();
    },
  );
  it.each(["commit", "method"])("holds a saved landing with no merge %s", async (missing) => {
    reset();
    state.opened = true;
    state.prHead = "abc";
    state.prDecision = "gate:run:approve_pr:decision-7";
    state.remoteStatus = "merged";
    state.missingMethod = missing === "method";
    state.merged = missing === "commit" ? null : "unverified-merge";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).not.toMatch(
      /Review revert|unverified-merge|Review delivery|Retry delivery/,
    );
    expect(screen.container.textContent).toContain("Owner · Project manager");
    expect(screen.container.textContent).toContain("Check pull request");
  });
  it.each(["pr_pending_checks", "failed"] as const)(
    "withholds undo for an old merge reference when the current status is %s",
    async (status) => {
      reset();
      state.opened = true;
      state.prHead = "abc";
      state.prDecision = "gate:run:approve_pr:decision-7";
      state.merged = "historical-merge";
      state.remoteStatus = status;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).not.toMatch(/Review revert|historical-merge/);
      expect(screen.container.textContent).toContain("Owner · Project manager");
      expect(screen.container.textContent).toContain(
        status === "failed" ? "Workflow failed" : "Checks pending",
      );
    },
  );
  it.each(["permission", "approval", "evidence", "manifest"])(
    "requires a fresh delivery review after losing and regaining %s",
    async (change) => {
      reset();
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const review = screen.getByRole("button", { name: "Review delivery" });
      const confirm = screen.getByRole("button", { name: "Confirm merge" });
      await userEvent.click(review);
      await expect.element(confirm).toBeVisible();
      if (change === "permission") state.canMerge = false;
      if (change === "approval") state.approved = false;
      if (change === "evidence") state.previousReport = "fail";
      if (change === "manifest") state.status = "missing";
      await screen.rerender(reviewSlot("checking"));
      expect(confirm.query()).toBeNull();
      state.canMerge = true;
      state.approved = true;
      state.previousReport = null;
      state.status = "verified";
      await screen.rerender(reviewSlot());
      expect(confirm.query()).toBeNull();
      await expect.element(review).toBeVisible();
      expect(state.deliver).not.toHaveBeenCalled();
    },
  );
  it("clears rollback consent if the host changes without a source PR link", async () => {
    reset();
    state.merged = "merged-head";
    state.prHost = "first.invalid";
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Review revert" }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Checkout issue");
    const confirm = screen.getByRole("button", { name: "Confirm revert" });
    await expect.element(confirm).toBeEnabled();
    state.prHost = "second.invalid";
    await screen.rerender(reviewSlot("checking"));
    expect(confirm.query()).toBeNull();
    expect(state.revert).not.toHaveBeenCalled();
  });
  it.each(["merge", "revert"])(
    "clears the %s confirmation for a different operator",
    async (action) => {
      reset();
      const reverting = action === "revert";
      if (reverting) state.merged = "merged-head";
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const review = reverting ? "Review revert" : "Review delivery";
      await userEvent.click(screen.getByRole("button", { name: review }));
      if (reverting)
        await userEvent.fill(
          screen.getByRole("textbox", { name: "Reason" }),
          "First operator's reason",
        );
      const confirm = "Confirm " + action;
      await expect.element(screen.getByRole("button", { name: confirm })).toBeVisible();
      state.actorId = "other-operator";
      await screen.rerender(reviewSlot("checking"));
      expect(screen.getByRole("button", { name: confirm }).query()).toBeNull();
      await expect.element(screen.getByRole("button", { name: review })).toBeVisible();
      if (reverting) {
        await userEvent.click(screen.getByRole("button", { name: review }));
        await expect.element(screen.getByRole("textbox", { name: "Reason" })).toHaveValue("");
      }
      expect(state.deliver).not.toHaveBeenCalled();
      expect(state.revert).not.toHaveBeenCalled();
    },
  );
  it("withdraws rollback permission when project policy denies an owner", async () => {
    reset();
    state.merged = "merged-head";
    state.canRevert = false;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    expect(screen.container.textContent).toContain("merged-head");
    expect(screen.container.textContent).not.toContain("Review revert");
    expect(state.revert).not.toHaveBeenCalled();
  });
  it("shows a rollback stopped by a conflict again after a reload", async () => {
    reset();
    state.merged = "merged-head";
    state.savedRevert = {
      revertId: "rev-1",
      sourceCorrelationId: "corr",
      sourcePrNumber: 8,
      sourceMergeSha: "merged-head",
      sourceMergeMethod: "squash",
      preRunTreeSha: "tree-0",
      revertBranch: "factory/revert-1",
      revertCommitSha: null,
      revertPrNumber: null,
      revertPrUrl: null,
      postRevertTreeSha: null,
      exactTreeMatch: null,
      status: "conflict_parked",
      actorId: "operator-1",
      reason: "Failed smoke check",
      errorMessage: "Conflicting change in index.html",
      createdAtMs: 1,
      completedAtMs: 2,
    };
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByText("Revert stopped by a conflict")).toBeVisible();
    await expect.element(screen.getByText("Conflicting change in index.html")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Review revert");
    expect(state.revert).not.toHaveBeenCalled();
  });
  it("requires an operator confirmation and a reason for the exact merged commit", async () => {
    reset();
    state.merged = "merged-head";
    state.opened = true;
    state.remoteStatus = "merged";
    state.prHead = "abc";
    state.revert.mockResolvedValue(
      AsyncResult.success({
        revert: {
          operation: {
            status: "conflict_parked",
            errorMessage: "Conflicting change",
            sourceCorrelationId: "corr",
            sourcePrNumber: 8,
            sourceMergeSha: "merged-head",
          },
          exactTreeMatch: null,
        },
      }),
    );
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Review revert" }));
    const confirm = screen.getByRole("button", { name: "Confirm revert" });
    await expect.element(confirm).toBeDisabled();
    await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Earlier target");
    state.prHost = "enterprise.invalid";
    state.savedUrl = "https://enterprise.invalid/org/demo/pull/8";
    await screen.rerender(reviewSlot("checking"));
    await expect
      .element(screen.getByRole("link", { name: "Pull request #8" }))
      .toHaveAttribute("href", state.savedUrl);
    expect(confirm.query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Review revert" }));
    await expect.element(confirm).toBeDisabled();
    await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Failed smoke check");
    expect(state.revert).not.toHaveBeenCalled();
    await userEvent.click(confirm);
    expect(state.revert).toHaveBeenCalledWith(expect.anything(), env, {
      sourceCorrelationId: "corr",
      repo: "org/demo",
      baseBranch: "main",
      expectedMergeCommitSha: "merged-head",
      expectedPrUrl: state.savedUrl,
      reason: "Failed smoke check",
    });
    await expect.poll(() => screen.container.textContent).toContain("Conflicting change");
    await expect
      .poll(() => screen.container.textContent)
      .toContain("revert it by hand in a separate pull request");
  });
  it("keeps a read-only session from publishing, merging or reverting", async () => {
    reset();
    state.allowed = false;
    for (const sha of [null, "merged-head"]) {
      state.merged = sha;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await expect.element(screen.getByTestId("candidate-review")).toBeVisible();
      expect(screen.container.textContent).not.toMatch(
        /Publish preview|Review delivery|Review revert|Open a pull request/,
      );
    }
  });
  it.each(["fail", "pass"] as const)(
    "keeps a previous attempt's %s out of this build's result",
    async (verdict) => {
      reset();
      state.previousReport = verdict;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      // Proof is reread on opening; the old result is only on the page once that has settled.
      const banner = screen.getByTestId("verdict-acceptance-banner");
      await expect.element(banner).toBeInTheDocument();
      expect(banner.element().textContent).toContain("Earlier result");
      expect(banner.element().textContent).toContain("not from this build");
      const details = screen.getByTestId("check-details").element() as HTMLDetailsElement;
      expect(details.open).toBe(false);
      expect(details.querySelector(".text-success, .text-destructive")).toBeNull();
      expect(details.textContent).not.toContain("Ask for a fix");
      const review = screen.getByTestId("candidate-review").element().textContent;
      expect(review).not.toMatch(/Open a pull request|Review delivery|Publish preview/);
      expect(review).toContain("access to this build’s proof");
      expect(review.replace(details.textContent, "")).not.toMatch(/Failed|Checks passed/);
      state.previousReport = null;
      await screen.rerender(reviewSlot("checking"));
      await expect.element(screen.getByRole("button", { name: "Review delivery" })).toBeVisible();
    },
  );
  it("blocks stale approvals, absent targets, failed verification and a different request", async () => {
    reset();
    for (const scenario of [
      { decisionHead: "other" },
      { repo: "", role: "owner", canMerge: false },
      { repo: "", role: "pm", canMerge: false },
      { status: "blocked" },
      { status: "failed" },
      { requestId: "other" },
    ]) {
      Object.assign(
        state,
        {
          decisionHead: "abc",
          repo: "org/demo",
          status: "verified",
          requestId: "root",
          canMerge: true,
          role: "owner",
        },
        scenario,
      );
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(screen.container.textContent).not.toContain("Review delivery");
      if (scenario.status) {
        const status = screen.getByTestId("candidate-review").getByRole("status").first();
        expect(status.element().textContent).toContain(
          scenario.status === "failed" ? "Failed" : "Blocked",
        );
      }
      if (scenario.repo === "") {
        expect(screen.container.textContent).toContain(
          "Ask a project approver to add it to your project.",
        );
      }
      if (scenario.status === "blocked")
        expect(screen.container.textContent).toContain("tests failed");
      if (scenario.status === "failed")
        expect(screen.container.textContent).toContain(
          "Review the failed checks above before deciding what to do.",
        );
      if (!scenario.requestId) {
        const panel = screen.getByTestId("candidate-review").element();
        expect
          .soft(panel.textContent)
          .toContain(scenario.repo === "" ? "Owner · Project owner" : "Owner · Project manager");
      }
      if (scenario.status || scenario.requestId)
        expect(screen.container.textContent).not.toContain("Publish preview");
    }
    expect(state.deliver).not.toHaveBeenCalled();
  });
  it("shows a bug fix's proof: verdict, reason, both commits and the cases it fixed", async () => {
    reset();
    const proof: FactoryBugfixProofView = {
      outcome: "disproven",
      reason: null,
      baseSha: "base1234",
      headSha: "head5678",
      detail: "One case still fails on the head commit.",
      testFiles: ["src/totals.test.ts"],
      failedOnBase: ["src/totals.test.ts > adds tax", "src/totals.test.ts > rounds cents"],
      notPassingOnHead: ["src/totals.test.ts > rounds cents"],
      recordedAtMs: 1,
    };
    state.bugfixProof = proof;
    {
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const panel = screen.getByTestId("bugfix-proof");
      await expect.element(panel).toBeVisible();
      expect(panel.getByRole("status").element().textContent).toBe("Disproven");
      expect(panel.element().textContent).toContain("Base base1234 · Head head5678");
      expect(screen.getByTestId("bugfix-proof-fixed").element().textContent).toBe(
        "src/totals.test.ts > adds tax",
      );
      expect(screen.getByTestId("bugfix-proof-still-failing").element().textContent).toBe(
        "src/totals.test.ts > rounds cents",
      );
    }
    state.bugfixProof = { ...proof, outcome: "unproven", reason: "no_test_changes" };
    {
      await using screen = await render(slot, { locale: "de" });
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const panel = screen.getByTestId("bugfix-proof");
      await expect.element(panel).toBeVisible();
      expect(panel.getByRole("status").element().textContent).toBe("Nicht belegt");
      expect(panel.element().textContent).not.toContain("no_test_changes");
    }
  });

  it("explains a blocked build in plain words, never as its raw reason code", async () => {
    for (const [detail, shown] of [
      [
        "missing_frozen_criteria",
        "This request has no checks to run, so the build cannot be verified. Add acceptance criteria to the request, or reject this build.",
      ],
      [
        "no_enabled_verifier_bindings",
        "No verifier is turned on for this project, so the build cannot be verified.",
      ],
      ["lease_expired", "Verification lost its worker before it finished."],
      [
        "a_reason_from_a_newer_server",
        "Verification stopped for a reason this version does not recognize. Verify again, or reject this build.",
      ],
      [
        "Verification timed out. Check the build and worker logs before retrying.",
        "Verification timed out. Check the build and worker logs before retrying.",
      ],
    ] as const) {
      reset();
      Object.assign(state, { status: "blocked", detail });
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const status = screen.getByTestId("candidate-review").getByRole("status").first();
      await expect.element(status).toBeVisible();
      expect(status.element().textContent).toContain("Blocked");
      expect(status.element().textContent).toContain(shown);
      if (detail !== shown) expect(status.element().textContent).not.toContain(detail);
    }
  });
  it("lets someone who can steer verify a blocked build again with one command per attempt", async () => {
    reset();
    state.status = "blocked";
    state.canSteer = true;
    state.rerun
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Try again"))))
      .mockResolvedValueOnce(AsyncResult.success({ status: "pending", replayed: false }));
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Verify again" }));
    await userEvent.click(screen.getByRole("button", { name: "Verify again" }));
    expect(state.rerun).toHaveBeenCalledTimes(2);
    const [first, second] = state.rerun.mock.calls.map((call) => call[2]);
    expect(first).toEqual({
      candidateId: "candidate",
      commandId: expect.stringMatching(/^rerun:/),
    });
    expect(second).toEqual(first);
    expect(state.refresh).toHaveBeenCalled();
  });
  it.each([
    ["blocked", false],
    ["failed", true],
  ] as const)(
    "offers no rerun control for a %s build when steering is %s",
    async (status, canSteer) => {
      reset();
      state.status = status;
      state.canSteer = canSteer;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      expect(
        [...screen.container.querySelectorAll("button")].map((button) => button.textContent),
      ).not.toContain("Verify again");
      if (status === "blocked")
        expect(screen.container.textContent).toContain(
          "Verification is blocked. A project manager or developer can verify this build again.",
        );
      expect(state.rerun).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["proof_lost", false, "Proof for this build is missing or changed since it was verified."],
    ["proof_lost", true, "Proof for this build is missing or changed since it was verified."],
    ["settings_changed", false, "Verifier settings changed since this build was verified."],
    ["verifier_off", false, "Verification this build needs is turned off for this project."],
    [undefined, false, ""],
  ] as const)(
    "offers to verify a verified build again when the server asks for it: %s (report blocked: %s)",
    async (reverify, reportBlocked, notice) => {
      reset();
      state.canSteer = true;
      state.approved = !reverify;
      state.reverify = reverify;
      state.previousReport = reportBlocked ? "fail" : null;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      const buttons = () =>
        [...screen.container.querySelectorAll("button")].map((button) => button.textContent);
      if (!reverify) {
        expect(buttons()).not.toContain("Verify again");
        expect(screen.container.textContent).toContain("Review delivery");
        return;
      }
      expect(screen.container.textContent).toContain(notice);
      expect(screen.container.textContent).not.toContain("access to this build’s proof");
      expect(screen.container.textContent).not.toContain("Review delivery");
      // Nobody can verify the build while its verifier is off, so there is nothing to rerun.
      if (reverify === "verifier_off") {
        expect(buttons()).not.toContain("Verify again");
        expect(screen.container.textContent).toContain(
          "Verification is off for this project. A project owner can turn it on in Project setup.",
        );
        expect(screen.container.textContent).not.toContain("Resolve the verification failure");
        return;
      }
      state.rerun.mockResolvedValueOnce(
        AsyncResult.success({ status: "pending", replayed: false }),
      );
      await userEvent.click(screen.getByRole("button", { name: "Verify again" }));
      expect(state.rerun).toHaveBeenCalledTimes(1);
    },
  );
  it("reads a queued build as queued, then rereads its proof when verification finishes", async () => {
    reset();
    state.status = "pending";
    state.unreadProof = true;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByText("Queued for verification")).toBeVisible();
    expect(screen.container.textContent).not.toMatch(
      /Not all checks passed|Blocked|access to this build’s proof/,
    );
    state.refresh.mockClear();
    state.status = "verified";
    state.unreadProof = false;
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByText("Check details"));
    await expect.element(screen.getByText("Checks passed")).toBeVisible();
    expect(state.refresh).toHaveBeenCalled();
    expect(screen.container.textContent).toContain("Verified");
  });
  it("shows a finished rerun as verifying until its proof has been read again", async () => {
    reset();
    state.unreadProof = true;
    state.proofRefreshing = true;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect.element(screen.getByText("Verifying", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("access to this build’s proof");
    expect(state.refresh).toHaveBeenCalled();
    state.proofRefreshing = false;
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await expect
      .element(screen.getByText("access to this build’s proof", { exact: false }).first())
      .toBeVisible();
  });
  it("rereads lost proof when Verify again finishes before the next poll", async () => {
    reset();
    state.canSteer = true;
    state.approved = false;
    state.reverify = "proof_lost";
    state.unreadProof = true;
    state.rerun.mockImplementationOnce(async () => {
      state.reverify = undefined;
      state.proofRefreshing = true;
      return AsyncResult.success({ status: "pending", replayed: false });
    });
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    await userEvent.click(screen.getByRole("button", { name: "Verify again" }));
    // The finished job arrives by poll: the panel rerenders without remounting.
    await screen.rerender(reviewSlot("checking"));
    await expect.element(screen.getByText("Verifying", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("access to this build’s proof");
    state.proofRefreshing = false;
    state.unreadProof = false;
    await screen.rerender(reviewSlot());
    await userEvent.click(screen.getByText("Check details"));
    await expect.element(screen.getByText("Checks passed")).toBeVisible();
  });
  it.each(["settings_changed", "verifier_off"] as const)(
    "keeps an approved build deliverable after its verifier is %s",
    async (reverify) => {
      reset();
      state.canSteer = true;
      state.reverify = reverify;
      await using screen = await render(slot);
      await userEvent.click(screen.getByTestId("factory-review-build"));
      await expect.element(screen.getByRole("button", { name: "Review delivery" })).toBeVisible();
      expect(screen.container.textContent).not.toMatch(
        /settings changed|turned off|Earlier result/,
      );
      expect(
        [...screen.container.querySelectorAll("button")].map((button) => button.textContent),
      ).not.toContain("Verify again");
    },
  );
  it.each([
    ["pending", "Queued for verification"],
    ["running", "Verifying"],
    ["verified", "Verified"],
    ["retired", "Unknown"],
  ] as const)("names the %s verification state in words", async (status, label) => {
    reset();
    state.status = status;
    await using screen = await render(slot);
    await userEvent.click(screen.getByTestId("factory-review-build"));
    const shown = screen.getByTestId("candidate-review").element().querySelector('[role="status"]');
    expect(shown?.textContent?.trim()).toBe(label);
  });
});
