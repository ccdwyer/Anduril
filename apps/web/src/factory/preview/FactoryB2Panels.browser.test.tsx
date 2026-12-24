import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { CriterionId, VerdictId, waiverDecisionId } from "@t3tools/contracts/factoryEvidence";
import { DEFAULT_SNAPSHOT_BOUNDS, FactorySnapshotError } from "@t3tools/contracts/factorySnapshots";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import { userEvent } from "vite-plus/test/browser";
import type { FactoryComposerConnection } from "../steering/FactoryComposerSlot";
import { act, fakeTimers, render } from "../../../test/render";
import { readComposerDraftPrompt, useComposerDraftStore } from "../../composerDraftStore";
import { FactoryB2Slot } from "../b2/FactoryB2Slot";
import { FactoryB2Panels } from "./FactoryB2Panels";
import { publishFactoryPreview } from "./previewRpc";

const fixture = vi.hoisted(() => ({
  board: null as unknown,
  actorId: "owner",
  roles: ["owner"],
  globalOperator: false,
  report: null as unknown,
  artifacts: null as unknown,
  decisions: null as unknown,
  previews: null as unknown,
  snapshots: null as unknown,
  snapshotInput: null as unknown,
  snapshotError: null as string | null,
  snapshotFailure: null as unknown,
  annotations: null as unknown,
  annotationError: null as string | null,
  setCapture: vi.fn(),
  decide: vi.fn(),
  openBuild: vi.fn(),
  reconcile: vi.fn(),
  access: null as unknown,
  accessError: null as string | null,
  actorError: null as string | null,
  correlation: null as unknown,
  candidate: null as unknown,
  pollingManifest: vi.fn(() => "candidate"),
  loadReport: vi.fn(() => "report"),
  reportError: null as string | null,
  correlationError: null as string | null,
  correlationFailure: null as unknown,
  error: null as string | null,
  refresh: vi.fn(),
  grant: vi.fn(),
  open: vi.fn(),
}));
vi.mock(import("../evidence/evidenceRpc"), async (original) => {
  const rpc = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...rpc,
    grantEvidenceException: fixture.grant,
    openEvidenceWaiver: fixture.open,
    setSnapshotProjectConfig: fixture.setCapture,
    factorySnapshotEnvironment: {
      ...rpc.factorySnapshotEnvironment,
      listByRun: ((args: { input: unknown }) => {
        fixture.snapshotInput = args.input;
        return "snapshots";
      }) as never,
      setProjectConfig: {
        ...rpc.factorySnapshotEnvironment.setProjectConfig,
        permissionAtom: () => allowed,
      },
    },
    factoryEvidenceEnvironment: {
      ...rpc.factoryEvidenceEnvironment,
      getRunReport: fixture.loadReport as never,
      listArtifacts: (() => "artifacts") as never,
    },
  };
});
vi.mock(import("../intake/intakeRpc"), async (original) => {
  const rpc = await original();
  return {
    ...rpc,
    factoryIntakeEnvironment: {
      ...rpc.factoryIntakeEnvironment,
      listWorkItems: (() => "board") as never,
    },
  };
});
vi.mock(import("../execution/executionRpc"), async (original) => {
  const rpc = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...rpc,
    factoryExecutionEnvironment: {
      ...rpc.factoryExecutionEnvironment,
      deliverMergedPr: {
        ...rpc.factoryExecutionEnvironment.deliverMergedPr,
        permissionAtom: () => allowed,
      },
      rerunCandidateVerification: {
        ...rpc.factoryExecutionEnvironment.rerunCandidateVerification,
        permissionAtom: () => allowed,
      },
      getCorrelation: (() => "correlation") as never,
      getCandidateManifest: fixture.pollingManifest as never,
      getStoppedCandidate: (() => "candidate") as never,
    },
  };
});
vi.mock(import("../fleet/fleetRpc"), async (original) => ({
  ...(await original()),
  factoryRolesEnvironment: { whoami: () => "actor", listProjectMembers: () => "access" } as never,
}));
vi.mock(import("./previewRpc"), async (original) => {
  const rpc = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...rpc,
    openFactoryBuild: fixture.openBuild,
    reconcileFactoryPreview: fixture.reconcile,
    factoryPreviewEnvironment: {
      ...rpc.factoryPreviewEnvironment,
      openBuild: { ...rpc.factoryPreviewEnvironment.openBuild, permissionAtom: () => allowed },
      publish: { ...rpc.factoryPreviewEnvironment.publish, permissionAtom: () => allowed },
      reconcile: { ...rpc.factoryPreviewEnvironment.reconcile, permissionAtom: () => allowed },
      listByRequest: (() => "previews") as never,
    },
  };
});
vi.mock(import("../decisions/decisionRpc"), async (original) => {
  const rpc = await original();
  return {
    ...rpc,
    decideFactoryDecision: fixture.decide,
    factoryDecisionEnvironment: {
      ...rpc.factoryDecisionEnvironment,
      listForRequest: (() => "decisions") as never,
    },
  };
});
vi.mock(import("../ideation/ideationRpc"), async (original) => {
  const rpc = await original();
  return {
    ...rpc,
    factoryIdeationEnvironment: {
      ...rpc.factoryIdeationEnvironment,
      listScreenshotAnnotations: (() => "annotations") as never,
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data:
      query === "artifacts"
        ? fixture.artifacts
        : query === "report"
          ? fixture.report
          : query === "decisions"
            ? fixture.decisions
            : query === "previews"
              ? fixture.previews
              : query === "candidate"
                ? fixture.candidate
                : query === "correlation"
                  ? fixture.correlation
                  : query === "actor"
                    ? {
                        principal: {
                          actorId: fixture.actorId,
                          rolesByProject: { project: fixture.roles },
                          globalOperator: fixture.globalOperator,
                        },
                      }
                    : query === "access"
                      ? fixture.access
                      : query === "snapshots"
                        ? fixture.snapshots
                        : query === "annotations"
                          ? fixture.annotations
                          : query === "board"
                            ? fixture.board
                            : null,
    isSuccess: true,
    failure:
      query === "snapshots"
        ? fixture.snapshotFailure
        : query === "correlation"
          ? fixture.correlationFailure
          : null,
    error:
      query === "snapshots"
        ? fixture.snapshotError
        : query === "report"
          ? (fixture.reportError ?? fixture.error)
          : query === "correlation"
            ? fixture.correlationError
            : query === "decisions"
              ? fixture.error
              : query === "access"
                ? fixture.accessError
                : query === "actor"
                  ? fixture.actorError
                  : query === "annotations"
                    ? fixture.annotationError
                    : null,
    refresh: () => fixture.refresh(query),
  })) as never,
}));

describe("FactoryB2Panels (Wave 2 drop-in composite)", () => {
  it("renders nothing when no B2 previews, verdicts, artifacts, snapshots, or decisions exist yet", async () => {
    await using screen = await render(
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:empty")}
        activeThreadId={ThreadId.make("thread:1")}
        composerConnection={null}
      />,
    );

    expect(screen.container.querySelector('[data-testid="factory-b2-panels"]')).toBeNull();
    expect(typeof publishFactoryPreview).toBe("function");
  });

  it("rereads proof and decisions when verification finishes with review closed", async () => {
    const requestId = FactoryRequestId.make("request:live");
    const projectId = ProjectId.make("project");
    const runId = FactoryRunId.make("run:live");
    const scope = { requestId, projectId, correlationId: "live" };
    const panel = () => (
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env")}
        requestId={requestId}
        projectId={projectId}
        activeThreadId={ThreadId.make(requestId)}
        composerConnection={null}
        reviewOpen={false}
      />
    );
    fixture.correlation = {
      correlation: { ...scope, interpretedRunId: runId, status: "waiting_approval" },
    };
    fixture.decisions = {
      decisions: [
        {
          requestId,
          project: projectId,
          decisionId: `gate:${runId}:review:release`,
          stepId: "step:review",
          state: "open",
          title: "Review this build for delivery?",
          owner: "owner",
          permittedActions: ["approve", "reject"],
          scopeStepIds: [],
          alternativesConsidered: [],
        },
      ],
    };
    const manifest = { ...scope, runId, candidateId: "current", status: "committed" };
    fixture.candidate = { manifest, verification: { status: "running" } };
    fixture.pollingManifest.mockClear();
    try {
      await using screen = await render(panel());
      expect(fixture.pollingManifest).toHaveBeenCalledWith({
        environmentId: "env",
        input: { correlationId: "live" },
      });
      expect(screen.container.textContent).not.toContain("Review this build for delivery?");
      fixture.refresh.mockClear();
      fixture.candidate = { manifest, verification: { status: "verified" } };
      await screen.rerender(panel());
      for (const query of ["artifacts", "decisions", "report"]) {
        expect(fixture.refresh).toHaveBeenCalledWith(query);
      }
      expect(screen.container.textContent).toContain("Review this build for delivery?");
    } finally {
      fixture.candidate = null;
      fixture.correlation = null;
      fixture.decisions = null;
    }
  });

  it("refreshes on reconnect and limits temporary lookup failures to thirty seconds", async () => {
    using _clock = fakeTimers({ now: 10_000 });
    const refreshProgress = vi.fn();
    const panel = (offline: boolean) => (
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env")}
        requestId={FactoryRequestId.make("request:recover")}
        projectId={ProjectId.make("project")}
        activeThreadId={ThreadId.make("thread:recover")}
        composerConnection={null}
        reviewOpen
        offline={offline}
        refreshProgress={refreshProgress}
      />
    );
    fixture.correlationError = "Service unavailable";
    fixture.correlationFailure = {
      _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
      status: 503,
    };
    try {
      await using screen = await render(panel(true));
      fixture.refresh.mockClear();
      await screen.rerender(panel(false));
      expect(refreshProgress).toHaveBeenCalledOnce();
      expect(fixture.refresh).toHaveBeenCalledWith("correlation");
      expect(screen.container.textContent).toContain("Waiting for a build");
      expect(screen.container.textContent).not.toContain("Service unavailable");
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(screen.container.querySelector("details")?.textContent).toContain(
        "Service unavailable",
      );
      expect(screen.container.textContent).toContain("Could not load the build details");
      fixture.refresh.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(fixture.refresh).not.toHaveBeenCalled();
      fixture.correlationFailure = null;
      fixture.correlationError = "Permission denied on ticket 503";
      await screen.rerender(panel(false));
      expect(screen.container.querySelector("details")?.textContent).toContain("Permission denied");
    } finally {
      fixture.correlationError = null;
      fixture.correlationFailure = null;
    }
  });

  it("opens the current run's report before it has proof, even with a prior preview", async () => {
    const requestId = FactoryRequestId.make("request:corrected");
    const projectId = ProjectId.make("project");
    const environmentId = EnvironmentId.make("env");
    const runId = FactoryRunId.make("run:corrected");
    fixture.correlation = {
      correlation: { requestId, projectId, correlationId: "corr", interpretedRunId: runId },
    };
    fixture.previews = {
      cards: [
        {
          cardId: "old",
          requestId,
          runId: "run:old",
          intentRevision: 0,
          state: "blocked",
          artifactKind: "web_preview",
          artifactIdentity: "old deployment",
          testedHead: "abc",
          buildId: "build:old",
          previewUrl: null,
          expiresAtMs: null,
          binaryProvenance: { environment: "web", verifiedOnBinaryId: "build:old" },
        },
      ],
    };
    fixture.loadReport.mockClear();
    await using screen = await render(
      <FactoryB2Panels
        environmentId={environmentId}
        requestId={requestId}
        projectId={projectId}
        activeThreadId={ThreadId.make(requestId)}
        composerConnection={null}
        reviewOpen
      />,
    );
    expect(fixture.loadReport).toHaveBeenLastCalledWith({
      environmentId,
      input: { requestId, runId },
    });
    expect(screen.container.querySelector('[data-testid="preview-card-old"]')).toBeNull();
    fixture.correlation = null;
    fixture.previews = null;
  });

  it("names the run's project for snapshots and stays quiet when snapshots are refused", async () => {
    const requestId = FactoryRequestId.make("request:pm");
    const projectId = ProjectId.make("project");
    const runId = FactoryRunId.make("run:pm");
    fixture.correlation = {
      correlation: { requestId, projectId, correlationId: "corr", interpretedRunId: runId },
    };
    fixture.snapshotError = "Snapshot access denied.";
    fixture.snapshotFailure = new FactorySnapshotError({
      reason: "not_permitted",
      message: "Snapshot access denied.",
    });
    await using screen = await render(
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env")}
        requestId={requestId}
        projectId={projectId}
        activeThreadId={ThreadId.make(requestId)}
        composerConnection={null}
        reviewOpen
      />,
    );
    expect(fixture.snapshotInput).toEqual({ runId, projectId });
    expect(screen.container.textContent).not.toContain("Snapshot access denied.");
    expect(
      [...screen.container.querySelectorAll("button")].map((button) => button.textContent),
    ).not.toContain("Retry");
    fixture.correlation = null;
    fixture.snapshotError = null;
    fixture.snapshotFailure = null;
  });

  it("keeps cached snapshots and capture controls within the selected review", async () => {
    const requestId = FactoryRequestId.make("req:current");
    const projectId = ProjectId.make("project");
    const runId = FactoryRunId.make("run:current");
    const panel = (request = requestId, project = projectId, run = runId) => (
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env")}
        requestId={request}
        projectId={project}
        runId={run}
        activeThreadId={ThreadId.make(request)}
        composerConnection={{ author: "owner" } as FactoryComposerConnection}
      />
    );
    fixture.snapshots = {
      usage: { runId, frames: 1, bytes: 300, pausedReason: null },
      config: { projectId, enabled: true, bounds: DEFAULT_SNAPSHOT_BOUNDS },
      snapshots: [
        {
          snapshotId: "still",
          requestId,
          projectId,
          runId,
          store: "ambient",
          capturedAtMs: 1,
          expiresAtMs: 4_102_444_800_000,
          contentPath: "/api/factory/snapshots/still/content",
        },
      ],
    };
    try {
      await using screen = await render(panel());
      const toggle = screen.getByTestId("ambient-capture-toggle");
      const still = screen.getByTestId("ambient-still-still");
      await expect.element(toggle).toBeEnabled();
      await expect.element(still).toBeVisible();
      for (const other of [
        panel(FactoryRequestId.make("other")),
        panel(requestId, ProjectId.make("other")),
        panel(requestId, projectId, FactoryRunId.make("other")),
      ]) {
        await screen.rerender(other);
        expect(still.query()).toBeNull();
        expect(toggle.query()).toBeNull();
      }
      await screen.rerender(panel());
      await expect.element(toggle).toBeEnabled();
      fixture.setCapture.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
      await userEvent.click(toggle);
      await expect.element(toggle).toBeEnabled();
      expect(fixture.setCapture).toHaveBeenCalledWith(expect.anything(), "env", {
        projectId,
        enabled: false,
      });
      expect(toggle.element().getAttribute("aria-checked")).toBe("true");
      expect(screen.container.textContent).toContain("Capture change failed");
      fixture.setCapture.mockResolvedValueOnce(AsyncResult.success({}));
      await userEvent.click(toggle);
      await expect.element(toggle).toBeEnabled();
      expect(screen.container.textContent).not.toContain("Capture change failed");
      fixture.roles = ["pm"];
      await screen.rerender(panel());
      expect((toggle.element() as HTMLButtonElement).disabled).toBe(true);
      fixture.roles = ["operator"];
      await screen.rerender(
        <FactoryB2Panels
          environmentId={EnvironmentId.make("env")}
          requestId={requestId}
          projectId={projectId}
          runId={runId}
          activeThreadId={ThreadId.make(requestId)}
          composerConnection={null}
          reviewOpen
        />,
      );
      await expect.element(toggle).toBeEnabled();
    } finally {
      fixture.roles = ["owner"];
      fixture.snapshots = null;
    }
  });

  it("keeps an unsent correction and its context when requesting a revision twice", async () => {
    const requestId = FactoryRequestId.make("request:draft");
    const runId = FactoryRunId.make("run:draft");
    const projectId = ProjectId.make("project");
    const environmentId = EnvironmentId.make("env");
    const activeThreadId = ThreadId.make(requestId);
    const target = scopeThreadRef(environmentId, activeThreadId);
    const original = "Keep the heading [npm test](t3-context://v1/terminal/terminal_1)";
    fixture.correlation = { correlation: { requestId, projectId, interpretedRunId: runId } };
    const initial = {
      cards: [
        {
          cardId: "draft",
          requestId,
          runId,
          intentRevision: 1,
          artifactKind: "web_preview",
          artifactIdentity: "checkout",
          state: "blocked",
          previewUrl: null,
          expiresAtMs: null,
          testedHead: "head",
          buildId: "build",
          binaryProvenance: { environment: "web", verifiedOnBinaryId: "build" },
        },
      ],
    };
    fixture.previews = initial;
    const { setPrompt } = useComposerDraftStore.getState();
    try {
      await using screen = await render(
        <FactoryB2Slot
          {...{ environmentId, requestId, activeThreadId, projectId }}
          composerConnection={null}
        />,
      );
      await screen.getByTestId("factory-review-build").click();
      setPrompt(target, original);
      const revision = screen.getByRole("button", { name: "Request revision" });
      await revision.click();
      const revised = readComposerDraftPrompt(target);
      expect(revised).toContain("checkout");
      expect(revised).toContain(original);
      await revision.click();
      expect(readComposerDraftPrompt(target)).toBe(revised);
      const edit = " and change the banner";
      setPrompt(target, revised + edit);
      fixture.previews = {
        cards: [
          {
            ...initial.cards[0],
            cardId: "replacement",
            artifactIdentity: "cart",
            intentRevision: 2,
          },
        ],
      };
      await screen.rerender(
        <FactoryB2Slot
          {...{ environmentId, requestId, activeThreadId, projectId }}
          composerConnection="checking"
        />,
      );
      await revision.click();
      const updated = readComposerDraftPrompt(target);
      expect(updated).toContain("cart");
      expect(updated).not.toContain("checkout");
      expect(updated).toContain(original + edit);
    } finally {
      setPrompt(target, "");
      fixture.previews = null;
      fixture.correlation = null;
    }
  });

  it("lets a permitted reviewer reconcile without a composer and withdraws access after revocation", async () => {
    const requestId = FactoryRequestId.make("request:interrupted");
    const runId = FactoryRunId.make("run:interrupted");
    const projectId = ProjectId.make("project");
    const panel = (composerConnection: FactoryComposerConnection | null) => (
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env")}
        requestId={requestId}
        runId={runId}
        projectId={projectId}
        activeThreadId={ThreadId.make(requestId)}
        composerConnection={composerConnection}
        reviewOpen
      />
    );
    fixture.previews = {
      cards: [
        {
          cardId: "interrupted",
          requestId,
          runId,
          artifactKind: "web_preview",
          artifactIdentity: "deployment",
          state: "submission_ambiguous",
          previewUrl: null,
          testedHead: "head",
          buildId: "build",
          binaryProvenance: { environment: "web", verifiedOnBinaryId: "build" },
        },
      ],
    };
    const access = (publishPreview: string) => ({
      readiness: { actorId: "owner", projectId, actions: { publishPreview } },
    });
    fixture.access = access("allowed");
    await using screen = await render(panel(null));
    const retry = screen.getByRole("button", { name: "Reconcile" });
    await expect.element(retry).toBeEnabled();
    fixture.reconcile.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await userEvent.click(retry);
    await expect.element(screen.getByText(/Reconciliation failed/)).toBeVisible();
    fixture.actorId = "another-owner";
    await screen.rerender(panel(null));
    fixture.actorId = "owner";
    expect(screen.getByText(/Reconciliation failed/).query()).toBeNull();
    fixture.access = access("role_required");
    await screen.rerender(panel({ author: "owner" } as FactoryComposerConnection));
    await expect.element(retry).toBeDisabled();
    fixture.access = null;
    fixture.previews = null;
  });

  it("closes an expanded proof when the reviewer changes", async () => {
    const bytes = Uint8Array.from(
      atob(document.createElement("canvas").toDataURL().split(",")[1]!),
      (c) => c.charCodeAt(0),
    );
    const contentSha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    const original = globalThis.fetch;
    const read = vi.fn(
      async () => new Response(bytes, { headers: { "content-type": "image/png" } }),
    );
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        input === "/api/factory/evidence/private/content" ? read() : original(input, init),
      );
    const runId = FactoryRunId.make("run:proof");
    fixture.artifacts = {
      artifacts: [
        {
          runId,
          requestId: FactoryRequestId.make("request:proof"),
          artifactId: "private",
          kind: "screenshot",
          mimeType: "image/png",
          bytes: bytes.length,
          valid: true,
          invalidatedAtMs: null,
          binding: { contentSha256, intentRevision: 1 },
        },
      ],
    };
    const panel = () => (
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env")}
        requestId={FactoryRequestId.make("request:proof")}
        runId={runId}
        projectId={ProjectId.make("project")}
        activeThreadId={ThreadId.make("thread:proof")}
        composerConnection={null}
        reviewOpen
      />
    );
    try {
      await using screen = await render(panel());
      const image = screen.getByRole("img", { name: "Proof private" });
      await screen.getByText("Check details").click();
      await screen.getByRole("button", { name: "Preview private" }).click();
      await expect.element(image).toBeVisible();
      fixture.actorId = "another-owner";
      await screen.rerender(panel());
      expect(image.query()).toBeNull();
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      fixture.actorId = "owner";
      fixture.artifacts = null;
    }
  });

  it.each([
    "reviewer",
    "environment",
    "withdrawn proof",
    "replacement run",
    "replacement attempt",
    "new revision",
    "read-only access",
  ])("closes screenshot feedback when its context changes (%s)", async (change) => {
    const runId = FactoryRunId.make("run:proof");
    const requestId = FactoryRequestId.make("request:proof");
    const projectId = ProjectId.make("project");
    const correlation = {
      requestId,
      projectId,
      correlationId: "corr",
      interpretedRunId: runId,
      intentRevision: 1,
    };
    fixture.correlation = { correlation };
    const manifest = {
      requestId,
      projectId,
      correlationId: "corr",
      runId,
      status: "committed",
      attemptId: "attempt",
      headSha: "head",
      buildId: "build",
      changedPaths: ["index.html"],
    };
    fixture.candidate = { manifest, verification: { status: "failed" } };
    const access = (steer: string) => ({
      readiness: { actorId: "owner", projectId, actions: {} },
      requestAccess: { steer },
    });
    fixture.access = access("allowed");
    const artifact = {
      runId,
      requestId,
      artifactId: "private",
      kind: "screenshot",
      mimeType: "image/png",
      bytes: 12,
      valid: true,
      invalidatedAtMs: null,
      binding: {
        contentSha256: "1".repeat(64),
        intentRevision: 1,
        headRevision: "head",
        buildId: "build",
        criterionId: "visible:sess:checkout:1",
        attemptId: "attempt",
      },
    };
    fixture.artifacts = { artifacts: [artifact] };
    const previous = {
      projectId,
      requestId,
      artifactId: "prior",
      annotationId: "note:0",
      criterionId: "visible:sess:checkout:0",
      intentRevision: 0,
      historical: true,
      marks: [{ n: 1, kind: "pin", x: 0.5, y: 0.5, comment: "Update banner" }],
      dispositions: [{ markNumber: 1, result: "changed", reason: "Banner corrected" }],
    };
    if (change === "replacement run")
      fixture.annotations = {
        annotations: [
          previous,
          ...[
            { criterionId: "visible:sess:other:0" },
            { requestId: "other", criterionId: artifact.binding.criterionId },
            { projectId: "other", criterionId: artifact.binding.criterionId },
            { intentRevision: 2, criterionId: "visible:sess:checkout:2" },
          ].map((patch, i) => ({
            ...previous,
            ...patch,
            annotationId: `foreign:${i}`,
            dispositions: [{ markNumber: 1, result: "unchanged", reason: "Wrong context" }],
          })),
        ],
      };
    const original = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        input === "/api/factory/evidence/private/content"
          ? Promise.resolve(new Response(null, { status: 403 }))
          : original(input, init),
      );
    const draftStorage = vi.spyOn(Storage.prototype, "setItem");
    const slot = (refresh = false) => (
      <FactoryB2Slot
        environmentId={EnvironmentId.make(refresh && change === "environment" ? "other" : "env")}
        requestId={requestId}
        projectId={projectId}
        activeThreadId={ThreadId.make(requestId)}
        composerConnection={refresh ? "checking" : null}
      />
    );
    try {
      await using screen = await render(slot());
      await screen.getByTestId("factory-review-build").click();
      await screen.getByTestId("artifact-annotate-private").click();
      const editor = screen.getByTestId("annotate-screenshot-modal");
      await expect.element(editor).toBeVisible();
      if (change === "replacement run") {
        expect(editor.element().textContent).toContain("Banner corrected");
        expect(editor.element().textContent).not.toContain("Wrong context");
        fixture.annotationError = "Access withdrawn";
        await screen.rerender(slot(true));
        expect(editor.element().textContent).not.toContain("Banner corrected");
      }
      const note = screen.getByTestId("annotate-whole-note");
      if (change === "environment") {
        await note.fill("Draft for the original environment");
        await screen.getByRole("button", { name: "Keep draft" }).click();
        await screen.getByTestId("artifact-annotate-private").click();
        await expect.element(note).toHaveValue("Draft for the original environment");
      }
      if (change === "reviewer") fixture.actorId = "another-owner";
      if (change === "read-only access") fixture.access = access("read_only");
      if (change === "replacement attempt")
        fixture.candidate = { manifest: { ...manifest, attemptId: "another" } };
      if (change === "new revision")
        fixture.correlation = { correlation: { ...correlation, intentRevision: 2 } };
      if (change === "replacement run")
        fixture.correlation = {
          correlation: { requestId, projectId, interpretedRunId: "other" },
        };
      if (change === "withdrawn proof")
        fixture.artifacts = { artifacts: [{ ...artifact, valid: false, invalidatedAtMs: 1 }] };
      await screen.rerender(slot(change !== "replacement run"));
      expect(editor.query()).toBeNull();
      if (["read-only access", "replacement attempt", "new revision"].includes(change)) {
        expect(screen.getByTestId("artifact-annotate-private").query()).toBeNull();
        await expect.element(screen.getByRole("button", { name: "Preview private" })).toBeVisible();
      }
      if (change === "environment") {
        await screen.getByTestId("artifact-annotate-private").click();
        expect(note.element()).toHaveValue("");
      }
    } finally {
      for (const [key] of draftStorage.mock.calls) {
        if (key.startsWith("factory:annotate-draft:")) localStorage.removeItem(key);
      }
      draftStorage.mockRestore();
      fixture.annotations = null;
      fixture.annotationError = null;
      fixture.access = null;
      fixture.candidate = null;
      fixture.correlation = null;
      fixture.actorId = "owner";
      fixture.artifacts = null;
    }
  });

  it("waits for proof of this build before approving a release that did not start in PM chat", async () => {
    const requestId = FactoryRequestId.make("request:intake");
    const runId = FactoryRunId.make("run:intake");
    const projectId = ProjectId.make("project");
    const decisionId = `gate:${runId}:review:release`;
    const scope = { requestId, runId, intentRevision: 0 };
    fixture.access = {
      members: [{ actorId: "owner", projectId, roles: ["owner"] }],
      requestAccess: { approve: "allowed", steer: "allowed" },
      readiness: {
        actorId: "owner",
        projectId,
        actions: { publishPreview: "allowed", deliverPr: "allowed" },
      },
    };
    const card = (id: string, stepId: string, build: string | null) => ({
      ...scope,
      decisionId: id,
      sourceThreadId: `thread:${runId}`,
      stepId,
      project: projectId,
      title: id,
      owner: "owner",
      state: "open",
      action: null,
      headRevision: build && "head",
      build,
      supersededBy: null,
      supersedes: null,
      permittedActions: ["approve", "reject"],
      scopeStepIds: [stepId],
      alternativesConsidered: [],
      openedAtMs: 1,
      decidedAt: null,
      rationale: null,
    });
    const shipCard = "dec:intake-ship";
    const planGate = `gate:${runId}:plan:gate.accept_plan`;
    fixture.decisions = {
      decisions: [
        {
          ...scope,
          decisionId,
          sourceThreadId: `thread:${runId}`,
          stepId: "step:review",
          project: projectId,
          title: "Review",
          owner: "owner",
          state: "open",
          action: null,
          headRevision: "head",
          build: "current",
          supersededBy: null,
          supersedes: null,
          permittedActions: ["approve", "reject"],
          scopeStepIds: ["step:review"],
          alternativesConsidered: [],
          openedAtMs: 1,
          decidedAt: null,
          rationale: null,
        },
        card(shipCard, "step:review", "current"),
        card(planGate, "step:plan", null),
      ],
    };
    const accounting = { total: 1, passed: 0, failed: 0, blocked: 1, excepted: 0, executed: 0 };
    fixture.report = {
      acceptance: { ...scope, accepted: false, accounting, blockingReasons: [] },
      criteria: [
        {
          ...scope,
          criterionId: "checkout",
          title: "Checkout",
          expectationText: "Checkout is visible",
          platform: "web",
          scopeStepIds: [],
        },
      ],
      accounting,
      verdicts: [],
    };
    const view = (waitsForCheck = false) => (
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env")}
        requestId={requestId}
        runId={runId}
        projectId={projectId}
        activeThreadId={ThreadId.make(requestId)}
        composerConnection={null}
        waitsForCheck={waitsForCheck}
        reviewOpen
      />
    );
    await using screen = await render(view());
    await expect.element(screen.getByTestId(`decision-reject-button-${decisionId}`)).toBeVisible();
    expect(screen.getByTestId(`decision-approve-button-${decisionId}`).query()).toBeNull();
    // Any card that binds a build approves that build; a plan gate binds none.
    await userEvent.click(screen.getByRole("button", { name: `Open${shipCard}` }));
    await expect.element(screen.getByTestId(`decision-reject-button-${shipCard}`)).toBeVisible();
    expect(screen.getByTestId(`decision-approve-button-${shipCard}`).query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: `Open${planGate}` }));
    await expect.element(screen.getByTestId(`decision-approve-button-${planGate}`)).toBeVisible();
    // A check of this run has not run, so none of the run's approvals can be decided.
    await screen.rerender(view(true));
    expect(screen.getByRole("button", { name: `Open${planGate}` }).query()).toBeNull();
    for (const action of ["approve", "reject"])
      expect(screen.getByTestId(new RegExp(`^decision-${action}-button-gate:`)).query()).toBeNull();
  });

  it("keeps rejection available while release approval waits for proof of this build", async () => {
    const requestId = FactoryRequestId.make("request:release");
    const runId = FactoryRunId.make("run:release");
    const projectId = ProjectId.make("project");
    const decisionId = `gate:${runId}:review:release`;
    const scope = { requestId, runId, intentRevision: 2 };
    const access = (approve: string, actorId = "owner", role = "owner") => ({
      members: [{ actorId, projectId, roles: [role] }],
      requestAccess: { approve, steer: "allowed" },
      readiness: {
        actorId,
        projectId,
        webPreview: true,
        previewHost: "local",
        actions: { publishPreview: "allowed", deliverPr: approve },
      },
    });
    fixture.access = access("allowed");
    const initialDecisions = {
      decisions: [
        {
          ...scope,
          decisionId,
          sourceThreadId: requestId,
          stepId: "step:review",
          project: projectId,
          title: "Review",
          owner: "owner",
          state: "open",
          action: null,
          headRevision: "head",
          build: "current",
          supersededBy: null,
          supersedes: null,
          permittedActions: ["approve", "reject"],
          scopeStepIds: ["step:review"],
          alternativesConsidered: [],
          openedAtMs: 1,
          decidedAt: null,
          rationale: null,
        },
      ],
    };
    fixture.decisions = initialDecisions;
    const panel = (
      request = requestId,
      project = projectId,
      run = runId,
      reviewOpen = true,
      waitsForCheck = false,
    ) => (
      <FactoryB2Panels
        environmentId={EnvironmentId.make("env")}
        requestId={request}
        runId={run}
        projectId={project}
        activeThreadId={ThreadId.make(request)}
        composerConnection={null}
        reviewOpen={reviewOpen}
        waitsForCheck={waitsForCheck}
      />
    );
    const report = (accepted: boolean, buildId: string) => {
      const accounting = {
        total: 1,
        passed: Number(accepted),
        failed: Number(!accepted),
        blocked: 0,
        excepted: 0,
        executed: 1,
      };
      return {
        acceptance: { ...scope, accepted, accounting, blockingReasons: [] },
        criteria: [
          {
            ...scope,
            criterionId: "checkout",
            expectationText: "Page displays ‘Secure checkout’",
            title: "Checkout",
            platform: "web",
            scopeStepIds: ["step"],
          },
        ],
        accounting,
        verdicts: [
          {
            ...scope,
            criterionId: "checkout",
            artifactIds: ["capture"],
            attemptId: "attempt",
            headRevision: "head",
            buildId,
            verdict: accepted ? "pass" : "fail",
            executed: true,
            valid: true,
            invalidatedAtMs: null,
          },
        ],
      };
    };
    const preview = {
      ...scope,
      cardId: "release",
      stepId: "preview:candidate",
      artifactKind: "web_preview",
      artifactIdentity: "deployed",
      remoteRef: "deployed",
      state: "ready",
      previewUrl: "https://preview.example.test",
      testedHead: "head",
      buildId: "current",
      binaryProvenance: { environment: "web", verifiedOnBinaryId: "current" },
      expiresAtMs: 2_100_000_000_000,
    };
    const capture = {
      requestId,
      runId,
      artifactId: "capture",
      valid: true,
      invalidatedAtMs: null,
      mimeType: "image/png",
      kind: "screenshot",
      bytes: 12,
      store: "verification",
      binding: {
        buildId: "current",
        headRevision: "head",
        criterionId: "checkout",
        attemptId: "attempt",
        intentRevision: 2,
        contentSha256: "1".repeat(64),
      },
    };
    fixture.artifacts = { artifacts: [capture] };
    fixture.previews = { cards: [preview] };
    fixture.report = report(false, "current");
    await using screen = await render(panel());
    const sendBack = screen.getByTestId(`decision-send-back-toggle-${decisionId}`);
    const openNote = async () => {
      await expect.element(sendBack).toBeVisible();
      if (sendBack.element().getAttribute("aria-expanded") !== "true")
        await userEvent.click(sendBack);
    };
    const expectRejectable = async () => {
      const reject = screen.getByTestId(`decision-reject-button-${decisionId}`);
      if (!reject.query()) await openNote();
      await expect.element(reject).toBeVisible();
    };
    const openChecks = async () => {
      if (!screen.getByTestId("check-details").element().hasAttribute("open"))
        await userEvent.click(screen.getByText("Check details"));
    };
    const approveWithNote = async () => {
      await userEvent.click(approve);
      await userEvent.click(screen.getByTestId(`decision-approve-with-note-button-${decisionId}`));
    };
    await screen.rerender(<FactoryB2Panels {...panel().props} progress="revising" />);
    expect(screen.getByTestId("verdict-acceptance-banner").element().textContent).toContain(
      "Earlier result",
    );
    expect(screen.getByTestId("verdict-badge-checkout").element().textContent).toMatch(/fail/i);
    const accounting = { total: 1, passed: 0, failed: 0, blocked: 1, excepted: 0, executed: 0 };
    const pending = report(false, "current");
    fixture.report = {
      ...pending,
      verdicts: [],
      accounting,
      acceptance: { ...pending.acceptance, accounting },
    };
    await screen.rerender(<FactoryB2Panels {...panel().props} progress="resuming" />);
    await expect
      .element(screen.getByTestId("verdict-badge-checkout"))
      .toHaveTextContent("Not checked yet");
    expect(screen.getByTestId("verdict-acceptance-banner").query()).toBeNull();
    fixture.report = report(false, "current");
    expect(screen.getByTestId("decision-record-drawer").query()).toBeNull();
    await screen.rerender(panel());
    const link = screen.getByRole("link", { name: "Open web preview" });
    const approve = screen.getByTestId(`decision-approve-button-${decisionId}`);
    await expectRejectable();
    // The prior query result can remain in the cache as a reviewer switches context.
    await screen.rerender(panel(FactoryRequestId.make("other")));
    expect(screen.getByTestId("decision-record-drawer").query()).toBeNull();
    expect(screen.getByTestId("verdict-summary-table").query()).toBeNull();
    await screen.rerender(panel(requestId, ProjectId.make("other")));
    expect(screen.getByTestId("decision-record-drawer").query()).toBeNull();
    await screen.rerender(panel(requestId, projectId, FactoryRunId.make("other")));
    expect(screen.getByTestId("verdict-summary-table").query()).toBeNull();
    await screen.rerender(panel());
    await expect.element(screen.getByTestId("verdict-summary-table")).toBeVisible();
    await expectRejectable();
    expect(approve.query()).toBeNull();
    expect(link.query()).toBeNull();
    const workerPreview = { ...preview, stepId: "step:build" };
    const device = {
      ...workerPreview,
      artifactKind: "ios_device_build",
      artifactIdentity: "device",
      remoteRef: "device",
      previewUrl: "https://expo.dev/builds/device",
      binaryProvenance: {
        environment: "device",
        verifiedOnBinaryId: "simulator",
        installableBinaryId: "device",
      },
    };
    const install = screen.getByTestId("preview-device-install-release");
    for (const card of [
      device,
      {
        ...device,
        artifactKind: "eas_compatible_update",
        artifactIdentity: "group",
        remoteRef: "group",
        previewUrl: "https://expo.dev/updates/group",
      },
    ]) {
      fixture.previews = { cards: [card] };
      const verified = report(true, "current");
      const mobile = {
        ...verified,
        criteria: verified.criteria.map((criterion) => ({ ...criterion, platform: "ios" })),
      };
      fixture.report = mobile;
      await screen.rerender(panel());
      await expect.element(install).toBeVisible();
      for (const changed of [
        null,
        report(false, "current"),
        verified,
        {
          ...verified,
          criteria: verified.criteria.map((criterion) => ({ ...criterion, platform: "android" })),
        },
        {
          ...mobile,
          verdicts: mobile.verdicts.map((record) => ({ ...record, buildId: "old" })),
        },
      ]) {
        fixture.report = changed;
        await screen.rerender(panel());
        expect(install.query()).toBeNull();
      }
    }
    fixture.report = report(false, "current");
    fixture.previews = { cards: [workerPreview] };
    await screen.rerender(panel());
    expect(link.query()).toBeNull();
    fixture.report = report(true, "current");
    await screen.rerender(panel());
    await expect.element(link).toBeVisible();
    fixture.previews = { cards: [preview] };
    fixture.refresh.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Refresh previews" }));
    expect(fixture.refresh).toHaveBeenCalledWith("previews");
    expect(fixture.refresh).toHaveBeenCalledWith("report");
    expect(fixture.refresh).toHaveBeenCalledWith("artifacts");
    fixture.report = report(true, "old");
    await screen.rerender(panel());
    expect(approve.query()).toBeNull();
    expect(link.query()).toBeNull();
    fixture.report = report(true, "current");
    fixture.correlation = null;
    await screen.rerender(panel(requestId, projectId, runId, false));
    expect(screen.getByTestId("verdict-acceptance-banner").query()).toBeNull();
    const identity = { requestId, projectId, correlationId: "corr" };
    fixture.correlation = {
      correlation: { ...identity, interpretedRunId: runId, intentRevision: 2, baseBranch: "main" },
    };
    const opinion = "Check the usage example for an empty argument.";
    const candidate = {
      secondReviews: [
        {
          head: "head",
          ticket: null,
          builder: "GPT-5.4",
          reviewer: "Claude Sonnet 4.6",
          status: "opinion",
          text: opinion,
        },
      ],
      manifest: {
        ...identity,
        runId,
        status: "committed",
        candidateId: "candidate",
        attemptId: "attempt",
        headSha: "head",
        buildId: "current",
        changedPaths: [],
        sensitivePaths: [],
      },
      verification: { status: "verified" },
    };
    const initialCorrelation = fixture.correlation;
    fixture.correlation = {
      correlation: {
        ...identity,
        interpretedRunId: runId,
        intentRevision: 2,
        status: "superseded",
      },
    };
    fixture.candidate = candidate;
    fixture.decisions = {
      decisions: [
        {
          ...initialDecisions.decisions[0],
          state: "closed",
          action: "superseded",
          sentBackNote: "Try again",
        },
      ],
    };
    using _replacementClock = fakeTimers({ now: 10_000 });
    const interval = vi.spyOn(window, "setInterval");
    const clear = vi.spyOn(window, "clearInterval");
    try {
      await screen.rerender(panel());
      await openChecks();
      await expect.element(screen.getByText("Earlier version, replaced")).toBeVisible();
      expect(screen.getByTestId("verdict-acceptance-banner").query()).toBeNull();
      fixture.candidate = null;
      fixture.correlation = {
        correlation: { ...identity, interpretedRunId: "next", status: "running" },
      };
      await screen.rerender(<FactoryB2Panels {...panel().props} progress="revising" />);
      expect(approve.query()).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(35_000));
      expect(screen.container.textContent).toContain("Waiting for a build");
      expect(screen.container.textContent).not.toContain("Could not load the build details");
      const timerIndex = interval.mock.calls.findIndex(([, ms]) => ms === 5000);
      const poll = interval.mock.calls[timerIndex]?.[0];
      const timer = interval.mock.results[timerIndex]?.value;
      expect(clear).not.toHaveBeenCalledWith(timer);
      expect(typeof poll).toBe("function");
      fixture.refresh.mockClear();
      if (typeof poll === "function") poll();
      expect(fixture.refresh).toHaveBeenCalledWith("candidate");
      expect(fixture.refresh).toHaveBeenCalledWith("correlation");
      expect(fixture.refresh).toHaveBeenCalledWith("decisions");
      await screen.rerender(<FactoryB2Panels {...panel().props} progress="resuming" />);
      await act(() => vi.advanceTimersByTimeAsync(40_000));
      expect(screen.container.textContent).toContain("Picking up where it left off");
      expect(screen.container.textContent).not.toContain("Could not load the build details");
      fixture.refresh.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(fixture.refresh).toHaveBeenCalledWith("candidate");
      await screen.rerender(panel(requestId, projectId, runId, false));
      fixture.refresh.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(fixture.refresh).not.toHaveBeenCalled();
      fixture.correlation = {
        correlation: { ...identity, interpretedRunId: "next", status: "failed" },
      };
      await screen.rerender(<FactoryB2Panels {...panel().props} progress="revising" />);
      fixture.refresh.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(fixture.refresh).not.toHaveBeenCalled();
      const next = FactoryRunId.make("next");
      const nextId = "gate:next:review:release";
      const old = { ...initialDecisions.decisions[0], state: "closed", sentBackNote: "Try again" };
      fixture.correlation = {
        correlation: {
          ...identity,
          interpretedRunId: next,
          intentRevision: 2,
          status: "waiting_approval",
        },
      };
      fixture.candidate = candidate;
      await screen.rerender(panel(requestId, projectId, next));
      await act(() => vi.advanceTimersByTimeAsync(31_000));
      expect(screen.container.textContent).toContain("Could not load the build details");
      fixture.refresh.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(fixture.refresh).toHaveBeenCalledWith("candidate");
      fixture.candidate = {
        ...candidate,
        manifest: { ...candidate.manifest, runId: next, candidateId: "next-candidate" },
      };
      const passed = report(true, "current");
      fixture.report = {
        ...passed,
        acceptance: { ...passed.acceptance, runId: next },
        verdicts: passed.verdicts.map((v) => ({ ...v, runId: next })),
      };
      fixture.artifacts = { artifacts: [{ ...capture, runId: next }] };
      const earlierGate = {
        ...initialDecisions.decisions[0],
        state: "closed",
        decisionId: "gate:next:review:earlier",
        runId: next,
      };
      fixture.decisions = { decisions: [old, earlierGate] };
      await screen.rerender(panel(requestId, projectId, next));
      await act(() => vi.advanceTimersByTimeAsync(31_000));
      expect(screen.container.textContent).toContain("Could not load the build details");
      fixture.refresh.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(fixture.refresh).toHaveBeenCalledWith("decisions");
      fixture.decisions = {
        decisions: [old, { ...initialDecisions.decisions[0], decisionId: nextId, runId: next }],
      };
      await screen.rerender(panel(requestId, projectId, next));
      await expect.element(screen.getByTestId(`decision-approve-button-${nextId}`)).toBeVisible();
      expect(clear).toHaveBeenCalledWith(timer);
      fixture.refresh.mockClear();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(fixture.refresh).not.toHaveBeenCalled();
      expect(approve.query()).toBeNull();
      fixture.decisions = {
        decisions: [
          {
            ...initialDecisions.decisions[0],
            state: "closed",
            action: "approve",
            rationale: "Earlier approval reason",
          },
        ],
      };
      await screen.rerender(panel(requestId, projectId, next));
      await openChecks();
      await userEvent.click(screen.getByText("Earlier version, replaced"));
      await expect.element(screen.getByText("Earlier approval reason").first()).toBeVisible();
      fixture.decisions = {
        decisions: [{ ...initialDecisions.decisions[0], decisionId: "dec:ship", runId: next }],
      };
      await screen.rerender(panel(requestId, projectId, next));
      expect(screen.container.textContent).toContain("Another decision is open: Review");
      await userEvent.click(screen.getByRole("button", { name: "Go to this decision" }));
      await expect.element(screen.getByTestId("decision-approve-button-dec:ship")).toBeVisible();
    } finally {
      fixture.report = report(true, "current");
      fixture.artifacts = { artifacts: [capture] };
      interval.mockRestore();
      clear.mockRestore();
      fixture.correlation = initialCorrelation;
      fixture.decisions = initialDecisions;
    }
    fixture.candidate = { ...candidate, verification: { status: "pending" } };
    await screen.rerender(panel());
    expect(screen.getByTestId("decision-record-drawer").query()).toBeNull();
    expect(screen.getByTestId("verdict-acceptance-banner").query()).toBeNull();
    expect(approve.query()).toBeNull();
    fixture.candidate = { ...candidate, manifest: { ...candidate.manifest, runId: "old" } };
    await screen.rerender(panel());
    expect(screen.getByText(opinion).query()).toBeNull();
    fixture.correlation = {
      correlation: { ...identity, interpretedRunId: "old", intentRevision: 2, baseBranch: "main" },
    };
    await screen.rerender(panel());
    await expect
      .element(
        screen.getByText(
          "The checks shown are from another run of this request. Refresh to see this build’s checks before deciding.",
          { exact: false },
        ),
      )
      .toBeVisible();
    fixture.correlation = initialCorrelation;
    const projectOnly = {
      ...candidate,
      verification: { status: "project_checks_passed" },
      projectJudgment: {
        commands: [
          { command: "npm test", status: "passed", changed: ["w/package.json"], changedCount: 3 },
        ],
        criteria: [
          { id: "one", title: "Command line help", expectation: "Show usage" },
          { id: "two", title: "Error exit", expectation: "Return a nonzero code" },
        ],
      },
    };
    const blockedProject = (status: string, log?: string) => ({
      ...projectOnly,
      manifest: {
        ...candidate.manifest,
        branchName: "factory/usage",
        changedPaths: ["cli.js", "w/package.json", "usage.test.js", "help.test.js"],
      },
      verification: { status: "blocked" },
      projectJudgment: {
        ...projectOnly.projectJudgment,
        commands: [{ ...projectOnly.projectJudgment.commands[0], status, log }],
      },
    });
    fixture.candidate = blockedProject("failed", "Expected usage instructions, got no output.");
    await screen.rerender(panel());
    expect(approve.query()).toBeNull();
    await expectRejectable();
    await expect
      .element(screen.getByText("Expected usage instructions, got no output."))
      .toBeVisible();
    expect(screen.container.textContent).toContain("Project checks did not pass");
    expect(screen.container.textContent).toContain(
      "Review the failed checks above before deciding what to do.",
    );
    const failureReason = screen.getByTestId(`decision-rationale-input-${decisionId}`);
    await userEvent.type(failureReason, "Show usage when no arguments are given.");
    await expect.element(screen.getByTestId(`decision-reject-button-${decisionId}`)).toBeEnabled();
    expect(approve.query()).toBeNull();
    await userEvent.clear(failureReason);
    const retryCheck = screen.getByRole("button", { name: "Verify again", exact: true });
    expect(retryCheck.query()).toBeNull();
    fixture.candidate = blockedProject("restore");
    await screen.rerender(panel());
    expect(approve.query()).toBeNull();
    await expect.element(retryCheck).toBeEnabled();
    expect(screen.container.textContent).toContain("package-lock.json");
    fixture.access = {
      ...access("allowed"),
      requestAccess: { approve: "allowed", steer: "role_required" },
    };
    await screen.rerender(panel());
    expect(retryCheck.query()).toBeNull();
    expect(screen.container.textContent).toContain(
      "A project manager or developer can verify this build again.",
    );
    fixture.access = access("allowed");
    fixture.candidate = projectOnly;
    await screen.rerender(panel());
    await expect.element(screen.getByText(opinion)).toBeVisible();
    expect(approve.query()).toBeNull();
    expect(link.query()).toBeNull();
    expect(screen.container.textContent).toContain(
      "The project’s own checks passed. Factory has not verified this build.",
    );
    fixture.candidate = {
      ...projectOnly,
      manifest: {
        ...candidate.manifest,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        workspacePath: "/work/shop's demo",
      },
    };
    await screen.rerender(panel());
    await userEvent.click(screen.getByText("Run the project checks yourself"));
    const line = screen.getByText(/factory try-check/).element().textContent;
    expect(line).toBe(
      "anduril factory try-check --repo '/work/shop'\\''s demo' --base '" +
        "b".repeat(40) +
        "' --head '" +
        "a".repeat(40) +
        "' --script 'test'",
    );
    await expect.element(screen.getByRole("button", { name: "Copy commands" })).toBeVisible();
    fixture.candidate = projectOnly;
    await screen.rerender(panel());
    expect(screen.getByText("Not checked").all()).toHaveLength(2);
    await userEvent.click(screen.getByRole("checkbox", { name: /Show usage/ }));
    expect(screen.getByText("Confirmed by you").all()).toHaveLength(1);
    expect(screen.getByText("Not checked").all()).toHaveLength(1);
    expect(approve.query()).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: /Return a nonzero code/ }));
    await expect.element(approve).toBeVisible();
    const reason = screen.getByTestId(`decision-rationale-input-${decisionId}`);
    await openNote();
    await userEvent.type(reason, "Reviewed");
    fixture.decide.mockResolvedValueOnce(AsyncResult.initial(false));
    await approveWithNote();
    expect(fixture.decide.mock.lastCall?.[2]).toMatchObject({
      decisionId,
      projectJudgment: { candidateId: "candidate", criterionIds: ["one", "two"] },
    });
    await userEvent.clear(reason);
    for (const change of ["head", "person", "candidate"]) {
      fixture.candidate = {
        ...projectOnly,
        manifest: {
          ...candidate.manifest,
          ...(change === "candidate"
            ? { candidateId: "another" }
            : change === "head"
              ? { headSha: "replacement" }
              : {}),
        },
      };
      fixture.actorId = change === "person" ? "another-owner" : "owner";
      fixture.access = access("allowed", fixture.actorId);
      await screen.rerender(panel());
      expect(approve.query()).toBeNull();
      await expect.element(screen.getByRole("checkbox", { name: /Show usage/ })).not.toBeChecked();
      fixture.actorId = "owner";
      fixture.access = access("allowed");
      fixture.candidate = projectOnly;
      await screen.rerender(panel());
      await expect.element(approve).toBeVisible();
    }
    fixture.candidate = {
      ...projectOnly,
      projectJudgment: { ...projectOnly.projectJudgment, confirmed: { actor: "owner", atMs: 123 } },
    };
    await screen.rerender(panel());
    expect(screen.getByText("Confirmed", { exact: true }).all()).toHaveLength(2);
    expect(screen.getByText("Not checked").query()).toBeNull();
    expect(screen.getByText("Confirmed by you").query()).toBeNull();
    expect(approve.query()).toBeNull();
    fixture.candidate = candidate;
    await screen.rerender(panel());
    await expect.element(screen.getByText(opinion)).toBeVisible();
    fixture.candidate = {
      ...candidate,
      verification: { status: "verified", reverify: "settings_changed" },
    };
    fixture.artifacts = { artifacts: [capture], currentArtifactIds: ["capture"] };
    await screen.rerender(panel());
    const earlier = screen.getByTestId("verdict-acceptance-banner").element();
    expect(earlier.textContent).toContain("Earlier result");
    expect(earlier.textContent).toContain("settings changed");
    expect(earlier.textContent).not.toContain("Checks passed");
    expect(
      screen.getByTestId("verdict-summary-table").element().querySelector(".text-success"),
    ).toBeNull();
    expect(screen.getByTestId("verification-artifact-viewer").element().textContent).toContain(
      "0 current",
    );
    expect(approve.query()).toBeNull();
    fixture.candidate = candidate;
    fixture.artifacts = { artifacts: [capture] };
    const compare = (state: string, feature = false) => {
      fixture.board = {
        operations: [
          {
            projectId,
            requestId,
            runId,
            verification: "verified",
            comparisonCandidateId: "candidate",
            ...(!feature && { buildNotice: ["locations", "Studio", ["Lab"]] }),
            ...(feature && { feature: { id: "checkout", generation: 0, tickets: [] } }),
            comparisons: [{ criterionId: "checkout", state, reason: "build" }],
          },
        ],
      };
      return screen.rerender(panel());
    };
    expect(screen.getByText(/Built on /).query()).toBeNull();
    await compare("already_true");
    const locations = "Built on Studio. Verified on this server. Extra checks on Lab.";
    expect(screen.getByTestId("candidate-review").element().textContent).toContain(locations);
    expect(screen.getByTestId("verdict-summary-table").element().textContent).toContain(locations);
    const already = "The check passed, but this was already true before the build.";
    const advice = `${already} Look at the build yourself before you decide.`;
    // Said once where the build is tried; the proof table keeps the bare fact.
    expect(screen.getByText(advice, { exact: true }).all()).toHaveLength(1);
    expect(screen.getByText(already, { exact: true }).all()).toHaveLength(1);
    expect(screen.getByTestId("build-decision").element().textContent).not.toContain(already);
    await compare("already_true", true);
    expect(screen.getByText(advice, { exact: true }).all()).toHaveLength(1);
    await compare("comparing");
    expect(screen.getByText(/Comparing with the starting version/).all()).toHaveLength(1);
    await compare("not_compared");
    expect(screen.getByText(/starting version couldn’t be built/).all()).toHaveLength(1);
    await compare("not_already_true");
    expect(screen.getByText(/already true before/).query()).toBeNull();
    fixture.board = null;
    await expect.element(approve).toBeVisible();
    await expect.element(link).toBeVisible();
    expect(screen.getByText(/factory try-check/).query()).toBeNull();
    for (const platform of ["android", "ios"]) {
      const current = report(true, "current");
      fixture.report = {
        ...current,
        criteria: current.criteria.map((criterion) => ({ ...criterion, platform })),
      };
      await screen.rerender(panel());
      fixture.openBuild.mockResolvedValueOnce(AsyncResult.success("app_missing"));
      await userEvent.click(
        screen.getByRole("button", {
          name: platform === "ios" ? "Show iOS app" : "Show Android app",
        }),
      );
      expect(fixture.openBuild.mock.lastCall?.[2]).toEqual({
        requestId,
        candidateId: "candidate",
        platform,
      });
      await expect.element(screen.getByText(/app file is no longer saved/)).toBeVisible();
      await expect
        .element(
          screen.getByText(
            platform === "ios" ? /cannot run on a real iPhone/ : /checked only on an emulator/,
          ),
        )
        .toBeVisible();
    }
    fixture.report = report(true, "current");
    await screen.rerender(panel());
    const decisions = fixture.decide.mock.calls.length;
    const opens = fixture.openBuild.mock.calls.length;
    const works = screen.getByRole("button", { name: "Works", exact: true });
    await userEvent.click(works);
    await expect.element(works).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "Something’s wrong" }));
    await expect.element(works).toHaveAttribute("aria-pressed", "false");
    expect(fixture.openBuild).toHaveBeenCalledTimes(opens);
    const openBuild = screen.getByRole("button", { name: "Open this build" });
    const previews = fixture.previews;
    fixture.previews = { cards: [], localViewer: false };
    {
      const slot = (refresh = false) => (
        <FactoryB2Slot
          environmentId={EnvironmentId.make("env")}
          requestId={requestId}
          projectId={projectId}
          activeThreadId={ThreadId.make(requestId)}
          composerConnection={refresh ? "checking" : null}
        />
      );
      const decision = initialDecisions.decisions[0];
      fixture.decisions = {
        decisions: [
          { ...decision, sendBack: { candidateId: "candidate", tickets: [], version: 1 } },
        ],
      };
      await using remote = await render(slot());
      await remote.getByTestId("factory-review-build").click();
      expect(remote.getByRole("button", { name: "Open this build" }).query()).toBeNull();
      await expect.element(remote.getByText(/only opens on the server computer/)).toBeVisible();
      await expect
        .element(remote.getByRole("link", { name: "View recorded proof 1" }))
        .toHaveAttribute("href", "/api/factory/evidence/capture/content");
      expect(fixture.openBuild).toHaveBeenCalledTimes(opens);
      await userEvent.click(remote.getByTestId(`decision-send-back-toggle-${decisionId}`));
      await userEvent.fill(
        remote.getByTestId(`decision-rationale-input-${decisionId}`),
        "My unfinished note",
      );
      fixture.actorError = "Reviewer temporarily unavailable";
      await remote.rerender(slot(true));
      expect(remote.container.textContent).not.toContain("My unfinished note");
      fixture.actorError = null;
      await remote.rerender(slot());
      expect(remote.getByTestId(`decision-rationale-input-${decisionId}`).element()).toHaveValue(
        "My unfinished note",
      );
      fixture.decisions = {
        decisions: [
          {
            ...decision,
            state: "closed",
            action: "approve",
            approvalValid: true,
            permittedActions: [],
            rationale: "Looks good.",
          },
        ],
      };
      await remote.rerender(slot(true));
      expect(remote.container.textContent).toContain("My unfinished note");
      await userEvent.click(remote.getByTestId("decision-drawer-toggle"));
      expect(remote.container.textContent).toContain("Looks good.");
      fixture.openBuild.mockResolvedValueOnce(AsyncResult.success({ localhostPort: 9123 }));
      await remote.getByRole("button", { name: "I’m at the server computer" }).click();
      await expect
        .element(remote.getByRole("link", { name: "http://localhost:9123" }))
        .toHaveAttribute("href", "http://localhost:9123");
      expect(fixture.openBuild.mock.lastCall?.[2]).toEqual({ requestId, candidateId: "candidate" });
      fixture.actorError = "Reviewer temporarily unavailable";
      await remote.rerender(slot());
      expect(remote.container.textContent).not.toContain("My unfinished note");
      fixture.actorError = null;
      fixture.actorId = "another-owner";
      await remote.rerender(slot(true));
      expect(remote.container.textContent).not.toContain("My unfinished note");
      fixture.actorId = "owner";
      fixture.decisions = initialDecisions;
    }
    for (const platform of ["ios", "android"]) {
      const current = report(true, "current");
      fixture.report = { ...current, criteria: current.criteria.map((c) => ({ ...c, platform })) };
      await using mobile = await render(panel());
      expect(mobile.getByRole("button", { name: /Show (iOS|Android) app/ }).query()).toBeNull();
      await expect.element(mobile.getByText(/only opens on the server computer/)).toBeVisible();
      await expect
        .element(mobile.getByRole("link", { name: "View recorded proof 1" }))
        .toBeVisible();
    }
    fixture.report = report(true, "current");
    fixture.previews = previews;
    fixture.openBuild.mockResolvedValueOnce(AsyncResult.success({ localhostPort: 9123 }));
    await userEvent.click(openBuild);
    await expect.element(screen.getByText("http://localhost:9123")).toBeVisible();
    expect(fixture.decide).toHaveBeenCalledTimes(decisions);
    expect(fixture.openBuild).toHaveBeenCalledTimes(opens + 2);
    expect(screen.getByText(opinion).all()).toHaveLength(1);
    expect(
      screen.getByText(opinion).element().closest("section")?.querySelector("h3")?.textContent,
    ).toBe("Second model’s opinion");
    await expect.element(approve).toBeVisible();
    fixture.openBuild.mockResolvedValueOnce(AsyncResult.success("too_large"));
    await userEvent.click(openBuild);
    await expect.element(screen.getByText(/This site is too large/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Rebuild and open" }).query()).toBeNull();
    for (const unavailable of [
      access("role_required"),
      access("read_only"),
      access("unavailable"),
      access("allowed", "another-owner"),
      access("allowed", "owner", "pm"),
      null,
    ]) {
      fixture.access = unavailable;
      await screen.rerender(panel());
      await expect.element(screen.getByText(opinion)).toBeVisible();
      expect(approve.query()).toBeNull();
      expect(screen.getByTestId(`decision-reject-button-${decisionId}`).query()).toBeNull();
    }
    fixture.access = access("allowed");
    fixture.accessError = "Review access could not be checked";
    await screen.rerender(panel());
    expect(approve.query()).toBeNull();
    expect(screen.container.textContent).toContain(fixture.accessError);
    fixture.refresh.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));
    expect(fixture.refresh).toHaveBeenCalledWith("access");
    fixture.accessError = null;
    fixture.actorError = "Could not confirm reviewer role";
    await screen.rerender(panel());
    expect(approve.query()).toBeNull();
    expect(screen.container.textContent).toContain(fixture.actorError);
    fixture.refresh.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));
    expect(fixture.refresh).toHaveBeenCalledWith("actor");
    fixture.actorError = null;
    fixture.roles = ["pm"];
    await screen.rerender(panel());
    expect(approve.query()).toBeNull();
    fixture.refresh.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
    expect(fixture.refresh).toHaveBeenCalledWith("actor");
    expect(fixture.refresh).toHaveBeenCalledWith("access");
    // Mirrors the server: without an org policy a global operator needs a project role to approve.
    for (const viewer of [
      { roles: ["owner"], globalOperator: false, approve: "allowed", decides: true },
      { roles: [], globalOperator: true, approve: "role_required", decides: false },
      { roles: [], globalOperator: true, approve: "allowed", decides: true },
      { roles: ["owner"], globalOperator: true, approve: "allowed", decides: true },
    ]) {
      fixture.roles = viewer.roles;
      fixture.globalOperator = viewer.globalOperator;
      fixture.access = {
        ...access(viewer.approve),
        ...(viewer.roles.length ? {} : { members: [] }),
      };
      await screen.rerender(panel());
      const reject = screen.getByTestId(`decision-reject-button-${decisionId}`);
      if (!viewer.decides) {
        expect(approve.query()).toBeNull();
        expect(reject.query()).toBeNull();
        continue;
      }
      const input = screen.getByTestId(`decision-rationale-input-${decisionId}`);
      await openNote();
      await userEvent.type(input, "Reviewed");
      await expect.element(approve).toBeEnabled();
      await expect.element(reject).toBeEnabled();
      fixture.decide.mockResolvedValueOnce(AsyncResult.initial(false));
      await approveWithNote();
      expect(fixture.decide.mock.lastCall?.[2]).toMatchObject({ decisionId, action: "approve" });
      await userEvent.clear(input);
    }
    fixture.globalOperator = false;
    fixture.access = access("allowed");
    fixture.roles = ["owner"];
    await screen.rerender(panel());
    const rationale = screen.getByTestId(`decision-rationale-input-${decisionId}`);
    await openNote();
    await userEvent.type(rationale, "First owner's assessment");
    await expect.element(approve).toBeEnabled();
    fixture.decide.mockResolvedValueOnce(AsyncResult.initial(false));
    await approveWithNote();
    await expect.element(screen.getByText("Action failed")).toBeVisible();
    await expect.element(rationale).toHaveValue("First owner's assessment");
    const lost = fixture.decide.mock.lastCall?.[2];
    fixture.decide.mockResolvedValueOnce(AsyncResult.initial(false));
    await approveWithNote();
    expect(fixture.decide.mock.lastCall?.[2]).toEqual(lost);
    await userEvent.type(rationale, " with edits");
    fixture.decide.mockResolvedValueOnce(AsyncResult.initial(false));
    await approveWithNote();
    expect(fixture.decide.mock.lastCall?.[2].commandId).not.toBe(lost.commandId);
    fixture.snapshots = {
      usage: { runId, frames: 0, bytes: 0, pausedReason: null },
      config: { projectId, enabled: true, bounds: DEFAULT_SNAPSHOT_BOUNDS },
      snapshots: [],
    };
    await screen.rerender(panel());
    expect(
      screen.container.querySelectorAll('[data-testid="verification-artifact-viewer"]'),
    ).toHaveLength(1);
    await expect.element(link).toBeVisible();
    fixture.actorId = "another-owner";
    fixture.access = access("allowed", fixture.actorId);
    fixture.artifacts = null;
    fixture.previews = null;
    fixture.snapshots = null;
    await screen.rerender(panel());
    expect(screen.getByTestId("verification-artifact-viewer").query()).toBeNull();
    expect(link.query()).toBeNull();
    fixture.artifacts = { artifacts: [capture] };
    fixture.previews = { cards: [preview] };
    fixture.actorId = "owner";
    fixture.access = access("allowed");
    expect(screen.getByText("Action failed").query()).toBeNull();
    await screen.rerender(panel());
    await userEvent.click(approve);
    await expect.element(rationale).toHaveValue("");
    await expect
      .element(screen.getByTestId(`decision-approve-with-note-button-${decisionId}`))
      .toBeDisabled();
    const acceptance = screen.getByTestId("verdict-acceptance-banner");
    const review = screen.getByTestId("candidate-review");
    expect(review.element().textContent).toContain("Verified");
    expect(acceptance.element().textContent).toContain("Checks passed");
    // The build's own proof is not the result of a workflow check that still has to run.
    await screen.rerender(panel(undefined, undefined, undefined, true, true));
    for (const place of [review.getByRole("status").first(), acceptance]) {
      const text = place.element().textContent;
      expect(text).toContain("The build’s own checks passed. A later check has not run yet.");
      expect(text).not.toMatch(/Verified|Checks passed/);
    }
    await screen.rerender(panel());
    const publish = screen.getByRole("button", { name: "Publish preview" });
    await expect.element(publish).toBeVisible();
    for (const artifacts of [
      [{ ...capture, valid: false, invalidatedAtMs: 1 }],
      [],
      [{ ...capture, runId: "other" }],
      [{ ...capture, requestId: "other" }],
      [{ ...capture, binding: { ...capture.binding, attemptId: "previous" } }],
    ]) {
      fixture.artifacts = { artifacts };
      await screen.rerender(panel());
      expect(approve.query()).toBeNull();
      expect(link.query()).toBeNull();
      expect(publish.query()).toBeNull();
      expect(acceptance.element().textContent).toContain("Not all checks passed");
      await expectRejectable();
    }
    const checked = report(true, "current");
    const waived = { ...checked.accounting, passed: 0, excepted: 1 };
    fixture.report = {
      ...checked,
      accounting: waived,
      acceptance: { ...checked.acceptance, accounting: waived },
      verdicts: checked.verdicts.map((record) => ({
        ...record,
        verdict: "exception",
        waiver: { grantedBy: "owner", intentRevision: 2, rationale: "Reviewed the evidence" },
      })),
    };
    fixture.artifacts = { artifacts: [{ ...capture, valid: false, invalidatedAtMs: 1 }] };
    await screen.rerender(panel());
    expect(approve.query()).toBeNull();
    expect(publish.query()).toBeNull();
    expect(link.query()).toBeNull();
    expect(acceptance.element().textContent).toContain("Not all checks passed");
    expect(screen.getByTestId("verdict-suite-accounting").element().textContent).toContain(
      "Excepted: 0",
    );
    fixture.report = checked;
    fixture.artifacts = { artifacts: [capture] };
    await screen.rerender(panel());
    await expect.element(publish).toBeVisible();
    fixture.correlation = {
      correlation: { ...identity, interpretedRunId: "run:replacement", intentRevision: 2 },
    };
    fixture.candidate = {
      ...candidate,
      manifest: { ...candidate.manifest, runId: "run:replacement" },
    };
    await screen.rerender(panel());
    expect(publish.query()).toBeNull();
    expect(approve.query()).toBeNull();
    expect(link.query()).toBeNull();
    fixture.correlation = {
      correlation: { ...identity, interpretedRunId: runId, intentRevision: 2, baseBranch: "main" },
    };
    fixture.candidate = candidate;
    await screen.rerender(panel());
    fixture.refresh.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Refresh previews" }));
    expect(fixture.refresh).toHaveBeenCalledWith("correlation");
    expect(fixture.refresh).toHaveBeenCalledWith("candidate");
    fixture.correlationError = "Could not load the current run";
    fixture.previews = { cards: [workerPreview] };
    await screen.rerender(panel());
    expect(acceptance.element().textContent).toContain("Not all checks passed");
    expect(approve.query()).toBeNull();
    expect(link.query()).toBeNull();
    await expectRejectable();
    fixture.correlationError = null;
    await screen.rerender(panel());
    await expect.element(link).toBeVisible();
    expect(acceptance.element().textContent).toContain("Checks passed");
    fixture.previews = { cards: [preview] };
    for (const change of [
      { ...candidate, verification: { status: "blocked" } },
      { ...candidate, verification: { status: "failed" } },
      { ...candidate, manifest: { ...candidate.manifest, attemptId: "replacement" } },
      { ...candidate, manifest: { ...candidate.manifest, buildId: "replacement" } },
    ]) {
      fixture.candidate = change;
      await screen.rerender(panel());
      expect(screen.getByTestId("verdict-suite-accounting").element().textContent).toContain(
        "Passed: 0",
      );
      expect(screen.getByTestId("verdict-badge-checkout").element().textContent).not.toBe("pass");
      expect(approve.query()).toBeNull();
      expect(link.query()).toBeNull();
      expect(acceptance.element().textContent).toContain(
        change.manifest === candidate.manifest ? "Not all checks passed" : "Earlier result",
      );
      await expectRejectable();
    }
    fixture.candidate = candidate;
    fixture.reportError = "Proof is unavailable";
    await screen.rerender(panel());
    expect(review.element().textContent).toContain("Blocked");
    expect(approve.query()).toBeNull();
    expect(link.query()).toBeNull();
    await expectRejectable();
    fixture.reportError = null;
    const empty = {
      ...report(false, "current"),
      accounting: { total: 0, passed: 0, blocked: 0, failed: 0, excepted: 0, executed: 0 },
      verdicts: [],
    };
    const withdrawn = report(true, "current");
    for (const patch of [
      { blockedCause: "driver_unavailable" },
      { executed: false },
      { artifactIds: [] },
      { valid: false },
      { invalidatedAtMs: 1 },
    ]) {
      fixture.report = {
        ...withdrawn,
        verdicts: withdrawn.verdicts.map((record) => ({ ...record, ...patch })),
      };
      await screen.rerender(panel());
      expect(approve.query()).toBeNull();
      expect(link.query()).toBeNull();
      expect(acceptance.element().textContent).toContain("Not all checks passed");
      expect(screen.getByTestId("verdict-badge-checkout").element().textContent).toBe("blocked");
      const counts = screen.getByTestId("verdict-suite-accounting").element().textContent;
      expect(counts).toContain("Passed: 0");
      expect(counts).toContain("Blocked: 1");
      if (patch.executed === false) expect(counts).toContain("Executed: 0");
      await expectRejectable();
    }
    for (const inconsistent of [
      ...[
        { intentRevision: 1 },
        { runId: "other-run" },
        { criterionId: "other-check" },
        { verdict: "fail" },
      ].map((patch) => ({
        ...withdrawn,
        verdicts: withdrawn.verdicts.map((record) => ({ ...record, ...patch })),
      })),
      { ...withdrawn, verdicts: [] },
      { ...withdrawn, accounting: { ...withdrawn.accounting, total: 2 } },
      { ...withdrawn, accounting: { ...withdrawn.accounting, failed: 1, passed: 0 } },
      { ...withdrawn, accounting: { ...withdrawn.accounting, executed: 0 } },
      {
        ...withdrawn,
        acceptance: {
          ...withdrawn.acceptance,
          accounting: { ...withdrawn.accounting, blocked: 1, passed: 0 },
        },
      },
      {
        ...withdrawn,
        acceptance: { ...withdrawn.acceptance, blockingReasons: ["The proof was withdrawn."] },
      },
      ...[{ requestId: "other-request" }, { intentRevision: 1 }].map((patch) => ({
        ...withdrawn,
        criteria: withdrawn.criteria.map((criterion) => ({ ...criterion, ...patch })),
      })),
      {
        ...withdrawn,
        acceptance: {
          ...withdrawn.acceptance,
          accounting: { ...withdrawn.accounting, total: 2, passed: 2, executed: 2 },
        },
        criteria: [...withdrawn.criteria, ...withdrawn.criteria],
        verdicts: [
          ...withdrawn.verdicts,
          ...withdrawn.verdicts.map((record) => ({ ...record, criterionId: "other" })),
        ],
        accounting: { ...withdrawn.accounting, total: 2, passed: 2, executed: 2 },
      },
    ]) {
      fixture.report = inconsistent;
      await screen.rerender(panel());
      expect(approve.query()).toBeNull();
      expect(link.query()).toBeNull();
      expect(acceptance.element().textContent).toContain("Not all checks passed");
      await expectRejectable();
    }
    for (const missing of [
      empty,
      null,
      { ...withdrawn, acceptance: { ...withdrawn.acceptance, accepted: false } },
    ]) {
      fixture.report = missing;
      await screen.rerender(panel());
      expect(review.element().textContent).toContain("Blocked");
      expect(approve.query()).toBeNull();
      expect(link.query()).toBeNull();
      await expectRejectable();
    }
    fixture.report = report(true, "current");
    await screen.rerender(panel());
    expect(review.element().textContent).toContain("Verified");
    await expect.element(approve).toBeVisible();
    fixture.previews = {
      cards: [
        { ...preview, state: "blocked", previewUrl: null, blockedReason: "proof_unavailable" },
      ],
    };
    await screen.rerender(panel());
    expect(approve.query()).toBeNull();
    expect(acceptance.element().textContent).toContain("Not all checks passed");
    expect(review.element().textContent).toContain("Blocked");
    await expectRejectable();
    expect(screen.container.textContent).toContain("access to this build’s proof");
    expect(screen.container.textContent).not.toContain("check the preview host");
    const verifyAgain = screen.getByRole("button", { name: "Verify again" });
    await expect.element(verifyAgain).toBeVisible();
    fixture.previews = { cards: [preview] };
    await screen.rerender(panel());
    await expect.element(approve).toBeVisible();
    expect(verifyAgain.query()).toBeNull();
    expect(acceptance.element().textContent).toContain("Checks passed");
    expect(review.element().textContent).toContain("Verified");
    fixture.previews = { cards: [] };
    const failed = report(false, "current");
    fixture.report = failed;
    fixture.artifacts = { artifacts: [{ ...capture, valid: false, invalidatedAtMs: 1 }] };
    await screen.rerender(panel());
    expect(review.element().textContent).toContain("Blocked");
    expect(screen.getByTestId("verdict-badge-checkout").element().textContent).toBe("blocked");
    expect(screen.getByTestId("verdict-suite-accounting").element().textContent).toContain(
      "Failed: 0",
    );
    fixture.candidate = { ...candidate, verification: { status: "failed" } };
    await screen.rerender(panel());
    expect(review.element().textContent).toContain("Blocked");
    expect(review.element().textContent).toContain("access to this build’s proof");
    expect(approve.query()).toBeNull();
    fixture.artifacts = { artifacts: [capture] };
    await screen.rerender(panel());
    expect(review.element().textContent).toContain("Failed");
    fixture.candidate = candidate;
    for (const attemptId of ["previous", "attempt"]) {
      fixture.report = {
        ...failed,
        verdicts: failed.verdicts.map((record) => ({ ...record, attemptId })),
      };
      await screen.rerender(panel());
      expect(review.element().textContent).toContain(
        attemptId === "previous" ? "Verified" : "Failed",
      );
      expect(approve.query()).toBeNull();
      await expectRejectable();
    }
    // A second attempt that stopped halfway leaves the first attempt's failure on the other check.
    const [own] = report(true, "current").verdicts;
    fixture.report = {
      ...failed,
      accounting: { ...failed.accounting, total: 2, passed: 1, executed: 2 },
      criteria: [
        ...failed.criteria,
        { ...failed.criteria[0], criterionId: "refund", title: "Refund" },
      ],
      verdicts: [
        own,
        { ...failed.verdicts[0], criterionId: "refund", attemptId: "previous", artifactIds: [] },
      ],
    };
    await screen.rerender(panel());
    expect(screen.getByTestId("verdict-badge-checkout").element().textContent).toBe("pass");
    expect(screen.getByTestId("verdict-row-refund").element().textContent).toContain(
      "No result yet",
    );
    expect(screen.getByTestId("verdict-suite-accounting").element().textContent).toContain(
      "Failed: 0",
    );
    expect(approve.query()).toBeNull();
    await expectRejectable();
    for (const attemptId of ["previous", "attempt"]) {
      fixture.report = {
        ...report(false, "current"),
        accounting: { total: 1, passed: 0, blocked: 1, failed: 0, excepted: 0, executed: 1 },
        verdicts: [
          {
            ...scope,
            attemptId,
            verdict: "blocked",
            blockedCause: "missing_artifact",
            executed: true,
          },
        ],
      };
      await screen.rerender(panel());
      expect(review.element().textContent).toContain(
        attemptId === "previous" ? "Verified" : "Blocked",
      );
    }
    const blockedReport = (blockedCause: string) => ({
      ...failed,
      accounting: { total: 1, passed: 0, blocked: 1, failed: 0, excepted: 0, executed: 0 },
      verdicts: [
        {
          ...scope,
          attemptId: "attempt",
          verdict: "blocked",
          blockedCause,
          executed: false,
        },
      ],
    });
    fixture.report = blockedReport("driver_unavailable");
    await screen.rerender(panel());
    expect(review.element().textContent).toContain("Blocked");
    // The hint is shown inside the build review, so it must not point back at it.
    expect(review.element().textContent).toContain("Check the verifier setup.");
    expect(review.element().textContent).not.toContain("The build review shows");
    fixture.report = blockedReport("result_without_click");
    await screen.rerender(panel());
    expect(review.element().textContent).toContain("Send the build back or change the check.");
    expect(review.element().textContent).not.toContain("Check the verifier setup.");
    fixture.report = report(true, "current");
    fixture.correlation = {
      correlation: {
        ...identity,
        interpretedRunId: runId,
        intentRevision: 2,
        status: "merged",
        localDelivery: true,
        mergeCommitSha: "head",
        prNumber: null,
      },
    };
    fixture.decisions = { decisions: [] };
    fixture.previews = { cards: [] };
    fixture.artifacts = { artifacts: [capture] };
    await screen.rerender(panel());
    expect(review.element().textContent).toContain("Added to your project");
    expect(openBuild.query()).toBeNull();
    expect(review.element().textContent).toContain("Verified");
    expect(acceptance.element().textContent).toContain("Checks passed");
    for (const artifacts of [
      [],
      [{ ...capture, binding: { ...capture.binding, headRevision: "another" } }],
      [{ ...capture, valid: false, invalidatedAtMs: 1 }],
    ]) {
      fixture.artifacts = { artifacts };
      await screen.rerender(panel());
      expect(review.element().textContent).toContain("Added to your project");
      expect(review.element().textContent).toContain("Blocked");
      expect(acceptance.element().textContent).toContain("Not all checks passed");
    }
    fixture.artifacts = { artifacts: [capture] };
    fixture.previews = { cards: [preview] };
    fixture.correlation = null;
    fixture.candidate = null;
    fixture.error = "Proof is unavailable";
    await screen.rerender(panel());
    expect(link.query()).toBeNull();
    fixture.error = null;
    fixture.artifacts = null;
    fixture.previews = null;
    fixture.report = null;
    fixture.decisions = null;
    fixture.access = null;
  });

  it("points a viewer who may decide to the review instead of calling the decision read only", async () => {
    const requestId = FactoryRequestId.make("request:thread");
    const runId = FactoryRunId.make("run:thread");
    const decisionId = `gate:${runId}:review:release`;
    Object.assign(fixture, {
      actorId: "owner",
      globalOperator: false,
      actorError: null,
      accessError: null,
      access: null,
      report: null,
      artifacts: null,
      previews: null,
      snapshots: null,
      correlation: null,
      candidate: null,
    });
    fixture.decisions = {
      decisions: [
        {
          requestId,
          runId,
          intentRevision: 0,
          decisionId,
          sourceThreadId: requestId,
          stepId: "step:review",
          project: "project",
          title: "Approve this verified build for delivery?",
          owner: "owner",
          state: "open",
          action: null,
          headRevision: "head",
          build: "build",
          supersededBy: null,
          supersedes: null,
          permittedActions: ["approve", "reject"],
          scopeStepIds: ["step:review"],
          alternativesConsidered: [],
          openedAtMs: 1,
          decidedAt: null,
          rationale: null,
        },
      ],
    };
    fixture.correlation = {
      correlation: {
        requestId,
        projectId: "project",
        interpretedRunId: runId,
        correlationId: "corr",
        intentRevision: 0,
      },
    };
    fixture.candidate = {
      manifest: {
        requestId,
        projectId: "project",
        runId,
        correlationId: "corr",
        headSha: "head",
        buildId: "build",
        status: "committed",
      },
      verification: { status: "failed" },
    };
    fixture.access = {
      members: [{ actorId: "owner", projectId: "project", roles: ["owner"] }],
      readiness: { actorId: "owner", projectId: "project", actions: { deliverPr: "allowed" } },
    };
    // The first owner of a fresh install holds the owner role without being a global operator.
    for (const [roles, mayDecide] of [
      [["owner"], true],
      [["developer"], false],
    ] as const) {
      fixture.roles = [...roles];
      await using screen = await render(
        <FactoryB2Panels
          environmentId={EnvironmentId.make("env")}
          requestId={requestId}
          runId={runId}
          projectId={ProjectId.make("project")}
          activeThreadId={ThreadId.make(requestId)}
          composerConnection={null}
        />,
      );
      await expect.element(screen.getByTestId(`decision-item-${decisionId}`)).toBeVisible();
      if (mayDecide) {
        await expect
          .element(
            screen.getByText(
              "Checks failed. Open Review build to see what failed or reject this build.",
            ),
          )
          .toBeVisible();
        expect(screen.container.textContent).not.toContain("Read only");
      } else {
        await expect.element(screen.getByText(/^Read only\./)).toBeVisible();
      }
    }
  });

  it("requires a matching waiver approval and hides cached results after review access fails", async () => {
    const requestId = FactoryRequestId.make("request:one");
    const runId = FactoryRunId.make("run:one");
    const criterionId = CriterionId.make("check:one");
    const scope = {
      requestId,
      runId,
      criterionId,
      intentRevision: 1,
      verdictId: VerdictId.make("first"),
    };
    const accounting = { total: 1, passed: 0, failed: 1, blocked: 0, excepted: 0, executed: 1 };
    const report = {
      acceptance: { ...scope, accepted: false, accounting, blockingReasons: [] },
      accounting,
      criteria: [
        {
          ...scope,
          title: "Check",
          expectationText: "Checkout is visible",
          platform: "web",
          scopeStepIds: ["step"],
        },
      ],
      verdicts: [
        {
          ...scope,
          valid: true,
          invalidatedAtMs: null,
          verdict: "fail",
          headRevision: "abc",
          buildId: "build",
          artifactIds: [],
        },
      ],
    };
    fixture.report = report;
    const props = {
      requestId,
      runId,
      environmentId: EnvironmentId.make("env"),
      activeThreadId: ThreadId.make("thread"),
      composerConnection: { author: "owner" } as FactoryComposerConnection,
    };
    const decision = {
      requestId,
      project: "project",
      intentRevision: 1,
      headRevision: "abc",
      build: "build",
      supersededBy: null,
      supersedes: null,
      state: "closed",
      action: "approve",
      approvalValid: true,
      title: "Waiver",
      owner: "owner",
      scopeStepIds: ["step"],
      permittedActions: ["approve"],
      alternativesConsidered: [],
      rationale: "Reason",
      openedAtMs: 1,
      decidedAt: 2,
      decisionId: waiverDecisionId({
        ...scope,
        runId: FactoryRunId.make("other"),
        commandId: CommandId.make("wrong"),
      }),
    };
    fixture.decisions = { decisions: [decision] };
    await using screen = await render(<FactoryB2Panels {...props} />);
    fixture.open.mockRejectedValueOnce(new Error("Interrupted"));
    await userEvent.click(screen.getByText("Request waiver approval"));
    await expect.element(screen.getByText(/Waiver request was not confirmed/)).toBeVisible();
    const firstRequest = fixture.open.mock.lastCall?.[2];
    fixture.open.mockClear().mockResolvedValueOnce(undefined);
    await userEvent.click(screen.getByText("Request waiver approval"));
    expect(fixture.open.mock.lastCall?.[2]).toEqual(firstRequest);
    expect(screen.getByText(/Waiver request was not confirmed/).query()).toBeNull();
    expect(fixture.grant).not.toHaveBeenCalled();
    expect(fixture.open).toHaveBeenCalledWith(
      expect.anything(),
      props.environmentId,
      expect.objectContaining({
        runId,
        criterionId,
        verdictId: scope.verdictId,
        headRevision: "abc",
        build: "build",
      }),
    );
    const commandId = fixture.open.mock.calls[0]?.[2].commandId;
    const matching = { ...decision, decisionId: waiverDecisionId({ ...scope, commandId }) };
    fixture.decisions = {
      decisions: [{ ...matching, action: "reject", approvalValid: false }],
    };
    await screen.rerender(<FactoryB2Panels {...props} />);
    await userEvent.click(screen.getByText("Request waiver approval"));
    expect(fixture.open.mock.lastCall?.[2].commandId).not.toBe(commandId);
    fixture.decisions = {
      decisions: [decision, { ...matching, state: "open", action: null, approvalValid: false }],
    };
    await screen.rerender(<FactoryB2Panels {...props} />);
    await expect.element(screen.getByText("Awaiting approval in Decisions")).toBeVisible();
    fixture.decisions = { decisions: [decision, matching] };
    await screen.rerender(<FactoryB2Panels {...props} />);
    await userEvent.click(screen.getByTestId("grant-exception-button-check:one"));
    const waiver = screen.getByTestId("waiver-rationale-check:one");
    await userEvent.type(waiver, "Private draft");
    await screen.rerender(
      <FactoryB2Panels
        {...props}
        composerConnection={{ author: "other" } as FactoryComposerConnection}
      />,
    );
    expect(waiver.query()).toBeNull();
    await screen.rerender(<FactoryB2Panels {...props} />);
    expect(waiver.query()).toBeNull();
    await userEvent.click(screen.getByTestId("grant-exception-button-check:one"));
    await userEvent.type(screen.getByTestId("waiver-rationale-check:one"), "Manual review");
    await userEvent.click(screen.getByTestId("waiver-submit-check:one"));
    expect(fixture.grant).toHaveBeenCalledWith(
      expect.anything(),
      props.environmentId,
      expect.objectContaining({
        commandId,
        requestId,
        runId,
        criterionId,
        verdictId: scope.verdictId,
      }),
    );
    fixture.report = {
      ...report,
      verdicts: [{ ...report.verdicts[0], verdictId: VerdictId.make("retry") }],
    };
    await screen.rerender(<FactoryB2Panels {...props} />);
    expect(
      screen.container.querySelector('[data-testid="grant-exception-button-check:one"]'),
    ).toBeNull();
    await expect.element(screen.getByText("Request waiver approval")).toBeVisible();
    const waived = { ...accounting, executed: 0, excepted: 1, failed: 0 };
    fixture.report = {
      acceptance: { ...scope, accepted: true, accounting: waived, blockingReasons: [] },
      accounting: waived,
      criteria: report.criteria,
      verdicts: [
        {
          ...report.verdicts[0],
          executed: false,
          verdict: "exception",
          waiver: { grantedBy: "owner", intentRevision: 1, rationale: "Checked manually" },
        },
      ],
    };
    await screen.rerender(<FactoryB2Panels {...props} />);
    expect(screen.getByTestId("verdict-acceptance-banner").element().textContent).toContain(
      "Checks passed",
    );
    fixture.error = "Review access was revoked";
    await screen.rerender(<FactoryB2Panels {...props} />);
    expect(screen.container.querySelector('[data-testid="verdict-acceptance-banner"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="decision-record-drawer"]')).toBeNull();
    expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(fixture.error);
    fixture.refresh.mockClear();
    await userEvent.click(screen.getByText("Retry"));
    expect(fixture.refresh).toHaveBeenCalledTimes(2);
    fixture.error = null;
    fixture.report = null;
    fixture.decisions = null;
  });
});
