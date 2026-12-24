import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import {
  FactoryExecutionCheckPrInput,
  FactoryExecutionGetCorrelationResult,
  FactoryKnownExecutionStatus,
  FactoryKnownManifestStatus,
  FactoryKnownCandidateVerificationStatus,
  type FactoryCandidateReverifyReason,
} from "@t3tools/contracts/factoryExecution";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import { DecisionReadPort } from "../evidence/decisions/DecisionReadPort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as ApplicationRevertService from "./ApplicationRevertService.ts";
import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import * as ExecutionRpc from "./ExecutionRpc.ts";
import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";
import { makePrReviewScan } from "./GitHubPrReviewWorker.ts";

const checkCorrelation = Schema.decodeUnknownEffect(FactoryKnownExecutionStatus);
const checkCandidate = Schema.decodeUnknownEffect(
  Schema.Struct({
    manifest: Schema.Struct({ status: FactoryKnownManifestStatus }),
    verification: Schema.optional(
      Schema.Struct({ status: FactoryKnownCandidateVerificationStatus }),
    ),
  }),
);
const checkedExecution = Effect.map(
  ExecutionRpc.ExecutionRpc,
  (rpc): ExecutionRpc.ExecutionRpc["Service"] => ({
    ...rpc,
    getCorrelation: (input, session) =>
      rpc
        .getCorrelation(input, session)
        .pipe(
          Effect.tap(({ correlation }) => checkCorrelation(correlation.status).pipe(Effect.orDie)),
        ),
    getCandidateManifest: (input, session) =>
      rpc
        .getCandidateManifest(input, session)
        .pipe(Effect.tap((result) => checkCandidate(result).pipe(Effect.orDie))),
  }),
);

const encodeCorrelation = Schema.encodeEffect(FactoryExecutionGetCorrelationResult);
const isCheckPrInput = Schema.is(FactoryExecutionCheckPrInput);

const makeTestLayer = (workspace?: () => ExecutionRpc.ServerProjectWorkspaceBinding | null) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));

  let requestAllowed = true;
  const reviewed: (number | null)[] = [];
  let opened: ExecutionLedgerStore.ExecutionCorrelationRecord | undefined;
  let checkAccess: GitHubPrDeliveryService.DeliverMergedPrInput["checkAccess"];
  const roles = Layer.succeed(
    ProjectRolePort,
    ProjectRolePort.of({
      resolveActor: (session) => {
        if (session.subject === "dev") {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make("dev"),
            displayName: TrimmedNonEmptyString.make("Developer"),
            rolesByProject: { [ProjectId.make("proj-a")]: ["developer"] },
            globalOperator: false,
          });
        }
        if (session.subject === "pm-proj-a") {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make("pm-proj-a"),
            displayName: TrimmedNonEmptyString.make("PM A"),
            rolesByProject: { [ProjectId.make("proj-a")]: ["pm"] },
            globalOperator: false,
          });
        }
        if (session.subject === "op-proj-a") {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make("op-proj-a"),
            displayName: TrimmedNonEmptyString.make("Op A"),
            rolesByProject: { [ProjectId.make("proj-a")]: ["operator"] },
            globalOperator: false,
          });
        }
        if (session.subject === "owner-proj-a" || session.subject === "global-op") {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make(session.subject),
            displayName: TrimmedNonEmptyString.make(session.subject),
            rolesByProject:
              session.subject === "owner-proj-a" ? { [ProjectId.make("proj-a")]: ["owner"] } : {},
            globalOperator: session.subject === "global-op",
          });
        }
        if (session.subject === "pm-proj-b") {
          return Effect.succeedSome({
            actorId: SteeringAuthorId.make("pm-proj-b"),
            displayName: TrimmedNonEmptyString.make("PM B"),
            rolesByProject: { [ProjectId.make("proj-b")]: ["pm"] },
            globalOperator: false,
          });
        }
        return Effect.succeedNone;
      },
      canAccessProject: (check) => {
        if (check.actorId === "dev" && check.projectId === "proj-a") {
          return Effect.succeed(check.action === "open_pr");
        }
        if (check.actorId === "op-proj-a" && check.projectId === "proj-a") {
          return Effect.succeed(true);
        }
        if (
          check.actorId === "pm-proj-a" &&
          check.projectId === "proj-a" &&
          (check.action === "read_request" || check.action === "approve")
        ) {
          return Effect.succeed(true);
        }
        return Effect.succeed(false);
      },
      canAccessRequest: (actorId, requestId) =>
        Effect.succeed(
          requestAllowed &&
            (actorId === "dev" || actorId === "pm-proj-a" || actorId === "op-proj-a") &&
            requestId === "req-a-1",
        ),
      listVisibleRequestIds: () => Effect.succeed([]),
      bindRequestProject: () => Effect.void,
      getProjectForRequest: () => Effect.succeedNone,
      listProjectMembers: () => Effect.succeed([]),
      setRole: () => Effect.die("unused"),
      revokeRole: () => Effect.die("unused"),
    }),
  );

  const prDelivery = Layer.succeed(
    GitHubPrDeliveryService.GitHubPrDeliveryService,
    GitHubPrDeliveryService.GitHubPrDeliveryService.of({
      observationFor: () => undefined,
      verifyDeliveryEligibility: () => Effect.die("unused"),
      checkPr: (input) => {
        reviewed.push(input.expectedPrNumber);
        checkAccess = input.checkAccess;
        return Effect.succeed({ ...opened!, repo: input.repo, baseBranch: input.baseBranch });
      },
      openPr: (input) => {
        checkAccess = input.checkAccess;
        return Effect.succeed({ ...opened!, repo: input.repo, baseBranch: input.baseBranch });
      },
      addLocal: (input) => {
        checkAccess = input.checkAccess;
        return Effect.void;
      },
      deliverMergedPr: (input) => {
        checkAccess = input.checkAccess;
        if (input.title === "Loosened reviews")
          return Effect.fail(
            new GitHubPrDeliveryService.GitHubPrDeliveryError({
              reason: "eligibility_failed",
              message: "main now requires fewer approvals.",
              reviewRequirement: { required: 2, live: 1 },
            }),
          );
        return Effect.succeed({
          correlationId: input.correlationId,
          prNumber: 77,
          prUrl: "https://github.com/org/repo/pull/77",
          prBranch: "factory/corr-a-1",
          headSha: input.expectedHeadSha,
          mergeCommitSha: "merge-77",
          mergeMethod: "squash",
          adoptedExistingPr: false,
          alreadyMerged: false,
          body: "body",
        });
      },
    }),
  );

  let revertInput: ApplicationRevertService.RevertRunInput | undefined;
  let repoPath = "/tmp/repo";
  const revertService = Layer.succeed(
    ApplicationRevertService.ApplicationRevertService,
    ApplicationRevertService.ApplicationRevertService.of({
      revertRun: (input) => {
        revertInput = input;
        if (input.reason === "blocked rollback")
          return Effect.fail(
            new ApplicationRevertService.ApplicationRevertError({
              reason: "verification_blocked",
              message: "Revert check blocked: No preset.",
              revertCheck: { status: "blocked", detail: "No preset." },
            }),
          );
        return Effect.succeed({
          operation: {
            revertId: "rev-77",
            sourceCorrelationId: input.sourceCorrelationId,
            sourcePrNumber: 77,
            sourceMergeSha: "merge-77",
            sourceMergeMethod: "squash",
            preRunTreeSha: "tree-0",
            revertBranch: "factory/revert-rev-77",
            revertCommitSha: "rev-commit-77",
            revertPrNumber: 78,
            revertPrUrl: "https://github.com/org/repo/pull/78",
            postRevertTreeSha: "tree-0",
            exactTreeMatch: true,
            status: "verified_restored",
            actorId: "op-proj-a",
            reason: input.reason,
            errorMessage: null,
            createdAtMs: 1_000,
            completedAtMs: 2_000,
          },
          adoptedExisting: false,
          exactTreeMatch: true,
        });
      },
    }),
  );

  let lastResumeProjectId: string | undefined;
  const resumeService = Layer.succeed(
    DurableApprovalResumeService.DurableApprovalResumeService,
    DurableApprovalResumeService.DurableApprovalResumeService.of({
      notifyDecisionApproved: () => Effect.die("unused"),
      processPendingWakeups: (input) => {
        lastResumeProjectId = input?.projectId;
        return Effect.succeed([
          {
            wakeupId: "wk-1",
            decisionId: "dec-1",
            correlationId: "corr-a-1",
            interpretedRunId: "irun-1",
            status: "completed",
            interpretedStatus: "completed",
            outerRunUpdated: true,
            errorMessage: null,
          },
        ]);
      },
    }),
  );

  const revertChecks: Array<string> = [];
  const proofChecks: Array<string> = [];
  let reverify: FactoryCandidateReverifyReason | undefined;
  const decisions = Layer.succeed(
    DecisionReadPort,
    DecisionReadPort.of({
      listForRequest: () => Effect.succeed([]),
      getDecision: () => Effect.succeedNone,
      decide: () => Effect.die("unused"),
    }),
  );
  const rpc = ExecutionRpc.layerWith({
    candidateReverify: (manifest, viewer) => {
      proofChecks.push(`${manifest.candidateId}:${viewer.actorId}:${viewer.intentRevision}`);
      return Effect.succeed(reverify);
    },
    resolveProjectWorkspace: () => Effect.succeed(workspace ? workspace() : { repoPath }),
    runRevertCheck: (input) => {
      revertChecks.push(`${input.projectId}:${input.workspacePath}:${input.revertCommitSha}`);
      return Effect.succeed({ ok: true });
    },
  }).pipe(
    Layer.provide(
      Layer.mergeAll(roles, decisions, ledger, prDelivery, revertService, resumeService),
    ),
  );

  return {
    layer: Layer.mergeAll(
      sqlite,
      ledger,
      roles,
      decisions,
      prDelivery,
      revertService,
      resumeService,
      Layer.effect(ExecutionRpc.ExecutionRpc, checkedExecution).pipe(Layer.provide(rpc)),
    ),
    setRequestAllowed: (allowed: boolean) => {
      requestAllowed = allowed;
    },
    reviewed,
    getCheckAccess: () => checkAccess,
    setOpened: (row: ExecutionLedgerStore.ExecutionCorrelationRecord) => {
      opened = row;
    },
    getRevertInput: () => revertInput,
    revertChecks,
    proofChecks,
    setReverify: (reason: FactoryCandidateReverifyReason | undefined) => {
      reverify = reason;
    },
    changeProjectPath: () => {
      repoPath = "/tmp/moved-project";
    },
    getLastResumeProjectId: () => lastResumeProjectId,
  };
};

describe("ExecutionRpc", () => {
  it.effect("rechecks local delivery rights and routes a newly linked project to GitHub", () => {
    const local = { repoPath: "/project", baseBranch: "main" };
    let binding: ExecutionRpc.ServerProjectWorkspaceBinding = local;
    const env = makeTestLayer(() => binding);
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const rpc = yield* ExecutionRpc.ExecutionRpc;
      const correlation = yield* ledger.createCorrelation({
        ...local,
        correlationId: "local",
        projectId: "proj-a",
        requestId: "req-a-1",
        intentRevision: 1,
      });
      const input = {
        correlationId: "local",
        baseBranch: "main",
        decisionId: SteeringDecisionId.make("decision"),
        title: "Add",
        summary: "Verified",
        expectedHeadSha: "abc",
        expectedBuildId: "build",
        expectedIntentRevision: FactoryIntentRevision.make(1),
      };
      const session = { subject: "op-proj-a", scopes: [] as never };
      yield* rpc.addLocal(input, session);
      const check = env.getCheckAccess();
      if (!check) return yield* Effect.die("Missing delivery check");
      yield* check(correlation);
      env.setRequestAllowed(false);
      yield* Effect.flip(check(correlation));
      env.setRequestAllowed(true);
      binding = { ...local, repo: "org/project" };
      yield* Effect.flip(check(correlation));
      yield* Effect.flip(rpc.addLocal(input, session));
      const view = yield* rpc.getCorrelation({ correlationId: "local" }, session);
      assert.strictEqual(view.correlation.repo, "org/project");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("rotates past inaccessible PRs and rechecks the saved chat owner and workspace", () => {
    const env = makeTestLayer();
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const target = { repo: "org/repo", baseBranch: "main" };
      let binding = target;
      const scan = yield* makePrReviewScan(() => Effect.succeed(binding));
      for (let number = 1; number <= 6; number++) {
        const requestId = number === 6 ? "req-a-1" : `unrelated-${number}`;
        const correlationId = `corr-${number}`;
        yield* ledger.createCorrelation({
          correlationId,
          projectId: "proj-a",
          requestId,
          pmThreadId: requestId,
          pmActorId: "pm-proj-a",
          intentRevision: 1,
          ...target,
        });
        yield* ledger.updateCorrelation(correlationId, {
          prNumber: number,
          prDecisionId: "dec-1",
          prHeadSha: "head-1",
          prBranch: `factory/${correlationId}`,
          prUrl: `https://github.com/org/repo/pull/${number}`,
          status: "pr_pending_checks",
        });
      }
      const candidate = yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        candidateId: "cand-a-1",
        correlationId: "corr-6",
        projectId: "proj-a",
        requestId: "req-a-1",
        runId: "run-1",
        stepId: "step-1",
        attemptId: "att-1",
        workerId: "w-1",
        leaseId: "lease-1",
        leaseFence: 1,
        baseSha: "base-0",
        headSha: "head-1",
        branchName: "factory/corr-6",
        workspacePath: "/tmp/wt",
        buildId: "build-1",
        buildDigest: "a".repeat(64),
        changedPaths: ["src/index.ts"],
      });

      yield* scan;
      assert.deepStrictEqual(env.reviewed, []);
      yield* scan;
      assert.deepStrictEqual(env.reviewed, [6]);
      const check = env.getCheckAccess();
      if (!check) return yield* Effect.die("Missing worker access check");
      const saved = yield* ledger.updateCorrelation("corr-6", { status: "pr_pending_review" });
      yield* check(saved);
      assert.strictEqual(
        (yield* Effect.flip(check(saved, "open_pr"))).reason,
        "eligibility_failed",
      );
      binding = { ...target, baseBranch: "release" };
      assert.strictEqual((yield* Effect.flip(check(saved))).reason, "eligibility_failed");
      yield* scan;
      binding = target;
      env.setRequestAllowed(false);
      assert.strictEqual((yield* Effect.flip(check(saved))).reason, "eligibility_failed");
      yield* scan;
      env.setRequestAllowed(true);
      yield* ledger.updateCorrelation("corr-6", { status: "remote_unknown_parked" });
      yield* scan;
      assert.deepStrictEqual(env.reviewed, [6]);
      for (const hold of [
        { status: "pr_opened", repairReason: "ci_failed" },
        { status: "pr_opened", repairReason: "changes_requested" },
        { status: "pr_conflict", repairReason: null },
        { status: "pr_closed", repairReason: null },
        { status: "pr_blocked", repairReason: null },
      ] as const) {
        yield* ledger.updateCorrelation("corr-6", hold);
        const before = env.reviewed.length;
        // Six PRs span two batches.
        yield* scan;
        yield* scan;
        assert.isAbove(env.reviewed.length, before, hold.repairReason ?? hold.status);
      }
      // Pre-migration PRs have no pinned release decision and cannot be reviewed automatically.
      for (let number = 1; number <= 5; number++) {
        yield* ledger.updateCorrelation(`corr-${number}`, { prDecisionId: null });
      }
      const startup = yield* makePrReviewScan(() => Effect.succeed(target));
      const beforeRestart = env.reviewed.length;
      yield* startup;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6]);
      const parked = {
        status: "remote_unknown_parked" as const,
        pendingDelivery: "merge" as const,
        pendingMergeBaseSha: "base-0",
      };
      const pending = yield* ledger.updateCorrelation("corr-6", {
        ...parked,
        pendingMergeMethod: "merge",
      });
      yield* startup;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6]);
      // The restart and claim can share a clock tick.
      const restarted = yield* makePrReviewScan(() => Effect.succeed(target));
      // A settings sync after startup must not hide the previous process's pending merge.
      const synced = yield* ledger.markBuiltModes({
        correlationId: "corr-6",
        yoloEnabled: true,
        nowMs: pending.updatedAtMs + 1,
      });
      // Live merges still awaiting a reply must not use up the restart batch.
      for (let number = 1; number <= 5; number++) {
        yield* ledger.updateCorrelation(`corr-${number}`, {
          ...parked,
          pendingMergeMethod: "merge",
          prDecisionId: "dec-1",
        });
      }
      yield* restarted;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6]);
      for (let number = 1; number <= 5; number++) {
        yield* ledger.updateCorrelation(`corr-${number}`, { prDecisionId: null });
      }
      const reconcile = env.getCheckAccess();
      if (!reconcile) return yield* Effect.die("Missing readback access check");
      yield* reconcile(synced);
      assert.isTrue(yield* Effect.isFailure(reconcile(synced, "open_pr")));
      assert.isTrue(yield* Effect.isFailure(reconcile({ ...synced, pendingMergeBaseSha: null })));
      const sameTick = yield* makePrReviewScan(() => Effect.succeed(target));
      yield* ledger.updateCorrelation("corr-6", {
        pendingMergeBaseSha: "other-base",
        nowMs: synced.updatedAtMs,
      });
      yield* sameTick;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6]);
      yield* ledger.updateCorrelation("corr-6", { pendingMergeMethod: "squash" });
      yield* TestClock.adjust("1 second");
      const afterSquash = yield* makePrReviewScan(() => Effect.succeed(target));
      // A pending squash is recoverable from the landed tree, like a two-parent merge.
      yield* afterSquash;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6, 6]);
      const creating = yield* ledger.updateCorrelation("corr-6", {
        pendingDelivery: "create",
        nowMs: 10_000,
        pendingMergeMethod: null,
        pendingMergeBaseSha: null,
        prNumber: null,
        prUrl: null,
      });
      yield* TestClock.adjust("1 second");
      yield* restarted;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6, 6]);
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        directory: "/tmp",
        prefix: "factory-pr-startup-",
      });
      let initialRead = true;
      const afterCreate = yield* makePrReviewScan(() => Effect.succeed(target)).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement, sql) => {
          if (!initialRead) return Effect.succeed(statement);
          initialRead = false;
          // Force SQLite's retryable CANTOPEN on the first startup read only.
          return Effect.succeed(
            sql`ATTACH DATABASE ${`file:${dir}/missing.sqlite?mode=ro`} AS unavailable`,
          );
        }),
      );
      yield* afterCreate;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6, 6, null]);
      const lookup = env.getCheckAccess();
      if (!lookup) return yield* Effect.die("Missing creation lookup access check");
      assert.isTrue(yield* Effect.isFailure(lookup(creating, "open_pr")));

      yield* ledger.updateCorrelation("corr-6", {
        pendingDelivery: null,
        prNumber: 6,
        prUrl: "https://github.com/org/repo/pull/6",
        prHeadSha: "initial",
        repairHeadSha: "initial",
        interpretedRunId: "run-1",
        prDecisionId: "gate:previous:review:release",
        nowMs: creating.updatedAtMs,
      });
      yield* afterCreate;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6, 6, null]);
      const afterCorrection = yield* makePrReviewScan(() => Effect.succeed(target));
      const correcting = yield* ledger.markBuiltModes({
        correlationId: "corr-6",
        yoloEnabled: false,
        nowMs: creating.updatedAtMs + 1,
      });
      yield* afterCorrection;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6, 6, null, 6]);
      const checkCorrection = env.getCheckAccess();
      if (!checkCorrection) return yield* Effect.die("Missing correction access check");
      yield* checkCorrection(correcting);
      assert.isTrue(yield* Effect.isFailure(checkCorrection(correcting, "open_pr")));
      assert.isTrue(
        yield* Effect.isFailure(checkCorrection({ ...correcting, repairHeadSha: null })),
      );
      yield* ledger.updateCorrelation("corr-6", { prHeadSha: "head-1", repairHeadSha: "head-1" });
      const afterChangedTarget = yield* makePrReviewScan(() => Effect.succeed(target));
      yield* afterChangedTarget;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6, 6, null, 6]);
      // A new build after startup is not the previous process's missing correction.
      yield* ledger.recordCandidateManifest({
        ...candidate,
        baselineFindings: [],
        candidateId: "cand-a-2",
        attemptId: "att-2",
        headSha: "head-2",
        buildId: "build-2",
      });
      yield* afterChangedTarget;
      assert.deepStrictEqual(env.reviewed.slice(beforeRestart), [6, 6, 6, null, 6]);
    }).pipe(Effect.scoped, Effect.provide([env.layer, NodeServices.layer]));
  });

  it.effect.each([
    "repo",
    "host",
    "baseBranch",
    "repoPath",
    "worktreeRoot",
    "removed",
    "saved:repo",
    "saved:baseBranch",
    "saved:repoPath",
    "saved:worktreeRoot",
    "saved:pmThreadId",
    "saved:pmActorId",
  ] as const)(
    "stops delivery when a chat project's binding changes during review (%s)",
    (change) => {
      const target = {
        repo: "org/repo",
        baseBranch: "main",
        repoPath: "/tmp/repo",
        worktreeRoot: "/tmp/wt",
      };
      let binding: ExecutionRpc.ServerProjectWorkspaceBinding | null = target;
      const env = makeTestLayer(() => binding);
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const rpc = yield* ExecutionRpc.ExecutionRpc;
        const saved = yield* ledger.createCorrelation({
          correlationId: "corr-a-1",
          projectId: "proj-a",
          requestId: "req-a-1",
          pmThreadId: "req-a-1",
          pmActorId: "pm-proj-a",
          intentRevision: 1,
          ...target,
        });
        const input = {
          correlationId: saved.correlationId,
          title: "Ship feature",
          summary: "Verified",
          decisionId: SteeringDecisionId.make("dec-1"),
          expectedHeadSha: "head-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
        };
        const session = { subject: "op-proj-a", scopes: [] as never };
        if (change === "host") {
          const onHost = (host: string) =>
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ GH_HOST: host }),
            );
          yield* rpc
            .deliverMergedPr({ ...input, expectedPrHost: "first.invalid" }, session)
            .pipe(onHost("first.invalid"));
          const check = env.getCheckAccess();
          if (!check) return yield* Effect.die("Missing delivery access check");
          for (const action of ["open_pr", undefined] as const) {
            yield* check(saved, action).pipe(onHost("first.invalid"));
            assert.isTrue(
              yield* Effect.isFailure(check(saved, action).pipe(onHost("second.invalid"))),
            );
          }
          return;
        }
        yield* rpc.deliverMergedPr(input, session);
        const loosened = yield* Effect.flip(
          rpc.deliverMergedPr({ ...input, title: "Loosened reviews" }, session),
        );
        assert.strictEqual(loosened.reason, "eligibility_failed");
        assert.deepStrictEqual(loosened.reviewRequirement, { required: 2, live: 1 });
        const check = env.getCheckAccess();
        if (!check) return yield* Effect.die("Missing delivery access check");
        yield* check(saved, "open_pr");
        if (change.startsWith("saved:")) {
          const current = yield* ledger.updateCorrelation(saved.correlationId, {
            [change.slice(6)]: null,
          });
          assert.isTrue(yield* Effect.isFailure(check(current)));
          assert.isTrue(yield* Effect.isFailure(check(current, "open_pr")));
          return;
        }
        yield* ledger.updateCorrelation(saved.correlationId, {
          mergeCommitSha: "merge-77",
          mergeMethod: "squash",
          status: "merged",
        });
        const undo = { sourceCorrelationId: saved.correlationId, reason: "Rollback" };
        yield* rpc.revertRun(undo, session);
        const checkTarget = env.getRevertInput()?.checkTarget;
        if (!checkTarget) return yield* Effect.die("Missing revert target check");
        assert.isTrue(yield* checkTarget);
        binding = change === "removed" ? null : { ...target, [change]: "changed" };
        assert.isFalse(yield* checkTarget);
        assert.strictEqual(
          (yield* Effect.flip(rpc.revertRun(undo, session))).reason,
          "eligibility_failed",
        );
        assert.strictEqual(
          (yield* Effect.flip(check(saved, "open_pr"))).reason,
          "eligibility_failed",
        );
        assert.strictEqual((yield* Effect.flip(check(saved))).reason, "eligibility_failed");
        assert.strictEqual(
          (yield* Effect.flip(rpc.deliverMergedPr(input, session))).reason,
          "eligibility_failed",
        );
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect("lets only an owner of the dispatch's own project settle its turn", () => {
    const env = makeTestLayer();
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const rpc = yield* ExecutionRpc.ExecutionRpc;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_dispatch_outbox
        (dispatch_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,status,
         project_id,request_id,input_digest,created_at_ms,updated_at_ms)
        VALUES ('disp:a','corr-a-1','n','n','a','claude','claude-opus-5-5','dispatched',
         'proj-a','req-a-1','digest',1,1)`;
      const as = (subject: string, projectId = "proj-a", dispatchId = "disp:a") =>
        rpc.authorizeDispatchSettlement(
          { projectId: ProjectId.make(projectId), dispatchId },
          { subject, scopes: [] as never },
        );
      assert.deepStrictEqual(yield* as("owner-proj-a"), { actorId: "owner-proj-a" });
      for (const denied of [
        as("op-proj-a"),
        as("global-op"),
        as("pm-proj-a"),
        as("anonymous"),
        as("owner-proj-a", "proj-b"),
        as("owner-proj-a", "proj-a", "disp:missing"),
      ]) {
        assert.strictEqual((yield* Effect.flip(denied)).reason, "not_permitted");
      }
      // A released reservation leaves only its audit row, and a repeat must still reach it.
      yield* sql`DELETE FROM factory_dispatch_outbox WHERE dispatch_id='disp:a'`;
      yield* sql`INSERT INTO factory_dispatch_resolutions
        (dispatch_id,project_id,request_id,actor_id,reason,outcome,cost_usd,created_at_ms)
        VALUES ('disp:a','proj-a','req-a-1','owner-proj-a','lost','released',0,2)`;
      assert.deepStrictEqual(yield* as("owner-proj-a"), { actorId: "owner-proj-a" });
      assert.strictEqual((yield* Effect.flip(as("op-proj-a"))).reason, "not_permitted");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("asks for the steer permission on the candidate's request before a rerun", () => {
    const env = makeTestLayer();
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const rpc = yield* ExecutionRpc.ExecutionRpc;
      yield* ledger.createCorrelation({
        correlationId: "corr-a-1",
        projectId: "proj-a",
        requestId: "req-a-1",
        intentRevision: 1,
        repo: "org/repo",
        repoPath: "/tmp/repo",
        worktreeRoot: "/tmp/wt",
        baseBranch: "main",
      });
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        candidateId: "cand-a-1",
        correlationId: "corr-a-1",
        projectId: "proj-a",
        requestId: "req-a-1",
        runId: "run-1",
        stepId: "step-1",
        attemptId: "att-1",
        workerId: "w-1",
        leaseId: "lease-1",
        leaseFence: 1,
        baseSha: "base-0",
        headSha: "head-1",
        branchName: "factory/corr-a-1",
        workspacePath: "/tmp/wt",
        buildId: "build-1",
        buildDigest: "a".repeat(64),
        changedPaths: ["src/index.ts"],
      });
      const as = (subject: string, candidateId = "cand-a-1") =>
        rpc.authorizeCandidateRerun({ candidateId }, { subject, scopes: [] as never });
      assert.equal(
        (yield* Effect.flip(
          rpc.authorizeCandidateRerun(
            { candidateId: "cand-a-1", ownerOnly: true },
            { subject: "op-proj-a", scopes: [] },
          ),
        )).reason,
        "not_permitted",
      );
      // The fake grants op-proj-a every action, pm-proj-a only read/approve, dev only open_pr.
      assert.deepStrictEqual(yield* as("op-proj-a"), { actorId: "op-proj-a" });
      for (const subject of ["pm-proj-a", "dev", "pm-proj-b", "unknown"]) {
        assert.strictEqual((yield* Effect.flip(as(subject))).reason, "not_permitted", subject);
      }
      assert.strictEqual((yield* Effect.flip(as("op-proj-a", "cand-missing"))).reason, "not_found");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("asks for steer on the project to verify a head, and read access to show one", () => {
    const env = makeTestLayer();
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const rpc = yield* ExecutionRpc.ExecutionRpc;
      yield* ledger.createCorrelation({
        correlationId: "corr-a-1",
        projectId: "proj-a",
        requestId: "req-a-1",
        intentRevision: 1,
      });
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        candidateId: "cand:verify-head:1",
        correlationId: "corr-a-1",
        projectId: "proj-a",
        requestId: "req-a-1",
        runId: "verify-head:1",
        stepId: "verify-head",
        attemptId: "verify-head:1",
        workerId: "w-1",
        leaseId: "verify-head:1",
        leaseFence: 0,
        baseSha: "base-0",
        headSha: "head-1",
        branchName: "feature",
        workspacePath: "/tmp/wt",
        buildId: "build-1",
        buildDigest: "a".repeat(64),
        changedPaths: ["src/index.ts"],
      });
      const start = (subject: string, projectId = "proj-a") =>
        rpc.authorizeVerifyHead({ projectId }, { subject, scopes: [] as never });
      assert.deepStrictEqual(yield* start("op-proj-a"), { actorId: "op-proj-a" });
      for (const [subject, projectId] of [
        ["pm-proj-a", "proj-a"],
        ["dev", "proj-a"],
        ["op-proj-a", "proj-b"],
        ["unknown", "proj-a"],
      ] as const) {
        const denied = yield* Effect.flip(start(subject, projectId));
        assert.strictEqual(denied.reason, "not_permitted", subject);
      }
      const read = (subject: string, verificationId = "cand:verify-head:1") =>
        rpc.authorizeVerifyHeadRead({ verificationId }, { subject, scopes: [] as never });
      yield* read("op-proj-a");
      yield* read("pm-proj-a");
      for (const subject of ["pm-proj-b", "unknown"]) {
        assert.strictEqual((yield* Effect.flip(read(subject))).reason, "not_permitted", subject);
      }
      assert.strictEqual(
        (yield* Effect.flip(read("op-proj-a", "cand:missing"))).reason,
        "not_found",
      );
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("returns a merged delivery's latest rollback so its review survives a reload", () => {
    const env = makeTestLayer();
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const rpc = yield* ExecutionRpc.ExecutionRpc;
      yield* ledger.createCorrelation({
        correlationId: "corr-a-1",
        projectId: "proj-a",
        requestId: "req-a-1",
        intentRevision: 1,
        repo: "org/repo",
        repoPath: "/tmp/repo",
        worktreeRoot: "/tmp/wt",
        baseBranch: "main",
      });
      yield* ledger.updateCorrelation("corr-a-1", {
        status: "merged",
        prNumber: 7,
        prUrl: "https://github.com/org/repo/pull/7",
        mergeCommitSha: "merge-7",
        mergeMethod: "squash",
        preRunTreeSha: "tree-0",
      });
      const pm = { subject: "pm-proj-a", scopes: [] as never };
      const read = () => rpc.getCorrelation({ requestId: "req-a-1" }, pm);
      assert.isNull((yield* read()).revert ?? null);
      const revert = (sourceMergeSha: string, nowMs: number) =>
        ledger.recordRevertOperation({
          sourceCorrelationId: "corr-a-1",
          sourcePrNumber: 7,
          sourceMergeSha,
          sourceMergeMethod: "squash",
          preRunTreeSha: "tree-0",
          revertBranch: `factory/revert-${nowMs}`,
          status: "conflict_parked",
          actorId: "op-proj-a",
          reason: "Heading not approved",
          errorMessage: "Revert of merge-7 onto main conflicts in index.html.",
          nowMs,
        });
      // A rollback recorded against a different merge is not this delivery's.
      yield* revert("older-merge", 1);
      assert.isNull((yield* read()).revert ?? null);
      yield* revert("merge-7", 2);
      const result = yield* read();
      assert.strictEqual(result.revert?.status, "conflict_parked");
      assert.include(result.revert?.errorMessage ?? "", "index.html");
      const encoded = yield* encodeCorrelation(result);
      assert.strictEqual(encoded.revert?.sourceMergeSha, "merge-7");
    }).pipe(Effect.provide(env.layer));
  });

  it.effect(
    "enforces strict project-role ACLs across all 5 execution RPCs, derives repo/paths from server ledger (H-4), and scopes resume by projectId (H-9)",
    () => {
      const env = makeTestLayer();
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const rpc = yield* ExecutionRpc.ExecutionRpc;

        yield* ledger.createCorrelation({
          correlationId: "corr-a-1",
          projectId: "proj-a",
          requestId: "req-a-1",
          intentRevision: 1,
          repo: "org/repo",
          repoPath: "/tmp/repo",
          worktreeRoot: "/tmp/wt",
          baseBranch: "main",
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
          candidateId: "cand-a-1",
          correlationId: "corr-a-1",
          projectId: "proj-a",
          requestId: "req-a-1",
          runId: "run-1",
          stepId: "step-1",
          attemptId: "att-1",
          workerId: "w-1",
          leaseId: "lease-1",
          leaseFence: 1,
          baseSha: "base-0",
          headSha: "head-1",
          branchName: "factory/corr-a-1",
          workspacePath: "/tmp/wt",
          buildId: "build-1",
          buildDigest: "a".repeat(64),
          changedPaths: ["src/index.ts"],
        });

        const pmA = { subject: "pm-proj-a", scopes: [] as never };
        const opA = { subject: "op-proj-a", scopes: [] as never };
        const pmB = { subject: "pm-proj-b", scopes: [] as never };
        const anon = { subject: "unknown", scopes: [] as never };

        // 1. Unauthenticated & cross-project actors are refused
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(rpc.getCorrelation({ correlationId: "corr-a-1" }, anon)),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(rpc.getCorrelation({ correlationId: "corr-a-1" }, pmB)),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(rpc.getCandidateManifest({ correlationId: "corr-a-1" }, pmB)),
          ),
        );

        // 2. Authorized PM on proj-a can read correlation, read candidate manifest, and deliver merged PR
        yield* ledger.updateCorrelation("corr-a-1", {
          prDecisionId: "release-gate",
          repairHeadSha: "head-1",
          repairReason: "ci_failed",
        });
        const corrRes = yield* rpc.getCorrelation({ requestId: "req-a-1" }, pmA);
        assert.strictEqual(corrRes.correlation.correlationId, "corr-a-1");

        const encoded = yield* encodeCorrelation(corrRes);
        assert.strictEqual(encoded.correlation.prDecisionId, "release-gate");
        assert.strictEqual(encoded.correlation.repairHeadSha, "head-1");
        assert.strictEqual(encoded.correlation.repairReason, "ci_failed");

        const candRes = yield* rpc.getCandidateManifest({ candidateId: "cand-a-1" }, pmA);
        assert.strictEqual(candRes.manifest.headSha, "head-1");

        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_candidate_jobs SET status='verified', intent_revision=0`;
        const stale = yield* rpc.getCandidateManifest({ candidateId: "cand-a-1" }, pmA);
        assert.strictEqual(stale.verification?.status, "stale");
        const mismatch = yield* Effect.flip(
          rpc.getCandidateManifest({ candidateId: "cand-a-1", correlationId: "other" }, pmA),
        );
        assert.strictEqual(mismatch.reason, "not_found");

        const prInput = {
          correlationId: "corr-a-1",
          title: "Ship feature",
          summary: "Verified",
          decisionId: SteeringDecisionId.make("dec-1"),
          expectedHeadSha: "head-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
        };
        env.setOpened({ ...corrRes.correlation, prNumber: 77, status: "pr_opened" });
        const dev = { subject: "dev", scopes: [] as never };
        const open = yield* rpc.openPr(prInput, dev);
        assert.strictEqual(open.correlation.prNumber, 77);
        assert.strictEqual(open.correlation.repo, "org/repo");
        assert.strictEqual(
          (yield* Effect.flip(rpc.deliverMergedPr(prInput, dev))).reason,
          "not_permitted",
        );
        assert.strictEqual((yield* Effect.flip(rpc.openPr(prInput, pmB))).reason, "not_permitted");
        const checkOpen = env.getCheckAccess();
        if (!checkOpen) return yield* Effect.die("Missing open access check");
        yield* checkOpen(corrRes.correlation);
        env.setRequestAllowed(false);
        assert.strictEqual(
          (yield* Effect.flip(checkOpen(corrRes.correlation))).reason,
          "eligibility_failed",
        );
        env.setRequestAllowed(true);
        const creating = yield* ledger.updateCorrelation(prInput.correlationId, {
          pendingDelivery: "create",
          status: "remote_unknown_parked",
        });
        assert.strictEqual(
          (yield* encodeCorrelation({ correlation: creating })).correlation.pendingDelivery,
          "create",
        );
        const lookup = { ...prInput, expectedPrNumber: null };
        assert.isTrue(isCheckPrInput(lookup));
        yield* rpc.checkPr(lookup, dev);
        assert.isNull(env.reviewed.at(-1));
        const recorded = yield* ledger.updateCorrelation(prInput.correlationId, {
          pendingDelivery: null,
          prNumber: 77,
          prUrl: "https://github.com/org/repo/pull/77",
          status: "pr_opened",
        });
        const wrongPr = { ...prInput, expectedPrNumber: 78 };
        assert.isTrue(yield* Effect.isFailure(rpc.checkPr(lookup, dev)));
        assert.isTrue(yield* Effect.isFailure(rpc.deliverMergedPr(wrongPr, pmA)));
        assert.isTrue(yield* Effect.isFailure(rpc.openPr(wrongPr, dev)));
        const checkInput = { ...prInput, expectedPrNumber: 77 };
        assert.strictEqual(
          (yield* Effect.flip(rpc.checkPr(checkInput, pmB))).reason,
          "not_permitted",
        );
        assert.strictEqual((yield* Effect.flip(rpc.openPr(prInput, pmA))).reason, "not_permitted");
        for (const actor of [dev, pmA]) {
          const checked = yield* rpc.checkPr(checkInput, actor);
          assert.strictEqual(checked.correlation.prNumber, 77);
          const checkAgain = env.getCheckAccess();
          if (!checkAgain) return yield* Effect.die("Missing review access check");
          yield* checkAgain(recorded);
          env.setRequestAllowed(false);
          assert.strictEqual(
            (yield* Effect.flip(checkAgain(recorded))).reason,
            "eligibility_failed",
          );
          env.setRequestAllowed(true);
        }
        // Older clients omit the PR number. Keep the receipt read when the command began.
        yield* rpc.deliverMergedPr(prInput, pmA);
        const checkSaved = env.getCheckAccess();
        if (!checkSaved) return yield* Effect.die("Missing delivery access check");
        yield* checkSaved(recorded);
        assert.isTrue(
          yield* Effect.isFailure(
            checkSaved({ ...recorded, prNumber: 78, prUrl: "https://github.com/org/repo/pull/78" }),
          ),
        );
        const prRes = yield* rpc.deliverMergedPr(checkInput, pmA);
        assert.strictEqual(prRes.delivery.prNumber, 77);
        assert.strictEqual(prRes.delivery.mergeCommitSha, "merge-77");

        const recheck = env.getCheckAccess();
        if (!recheck) return yield* Effect.die("Missing delivery access check");
        yield* recheck(recorded);
        assert.isTrue(yield* Effect.isFailure(recheck({ ...recorded, prNumber: 78 })));
        // This mock grants approve but not open_pr. An approver may not create via delivery.
        assert.strictEqual(
          (yield* Effect.flip(recheck(recorded, "open_pr"))).reason,
          "eligibility_failed",
        );
        env.setRequestAllowed(false);
        assert.strictEqual((yield* Effect.flip(recheck(recorded))).reason, "eligibility_failed");
        env.setRequestAllowed(true);
        assert.strictEqual(
          (yield* Effect.flip(recheck({ ...recorded, repo: "other/repo" }))).reason,
          "eligibility_failed",
        );

        // 2b. H-4: Client-supplied mismatched repo/repoPath are REJECTED (never trusted!)
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.deliverMergedPr(
                {
                  correlationId: "corr-a-1",
                  repo: "evil/other-repo",
                  title: "Hijack",
                  summary: "Hijack",
                  decisionId: SteeringDecisionId.make("dec-1"),
                  expectedHeadSha: "head-1",
                  expectedBuildId: "build-1",
                  expectedIntentRevision: FactoryIntentRevision.make(1),
                },
                pmA,
              ),
            ),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.revertRun(
                {
                  sourceCorrelationId: "corr-a-1",
                  repoPath: "/tmp/evil-repo",
                  reason: "hijack",
                },
                opA,
              ),
            ),
          ),
        );

        // 3. PM without manage_fleet cannot revert or resumeApprovedRuns, while operator CAN
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.revertRun(
                {
                  sourceCorrelationId: "corr-a-1",
                  reason: "rollback",
                },
                pmA,
              ),
            ),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.resumeApprovedRuns({ projectId: ProjectId.make("proj-a") }, pmA),
            ),
          ),
        );

        env.setRequestAllowed(false);
        const denied = yield* Effect.flip(
          rpc.revertRun({ sourceCorrelationId: "corr-a-1", reason: "rollback" }, opA),
        );
        assert.strictEqual(denied.reason, "not_permitted");
        env.setRequestAllowed(true);
        yield* ledger.updateCorrelation("corr-a-1", {
          repoPath: null,
          mergeCommitSha: "merge-77",
          mergeMethod: "squash",
          status: "merged",
        });
        const undo = { sourceCorrelationId: "corr-a-1", reason: "rollback" };
        for (const expectedPrUrl of [
          "https://other.test/org/repo/pull/77",
          "https://github.com/org/other/pull/77",
          "https://github.com/org/repo/pull/78",
        ]) {
          const mismatch = yield* Effect.flip(rpc.revertRun({ ...undo, expectedPrUrl }, opA));
          assert.strictEqual(mismatch.reason, "not_permitted");
        }
        const revertRes = yield* rpc.revertRun(
          { ...undo, expectedPrUrl: "https://github.com/Org/Repo/pull/77" },
          opA,
        );
        assert.strictEqual(revertRes.revert.operation.status, "verified_restored");

        const captured = env.getRevertInput();
        assert.strictEqual(captured?.expectedMergeCommitSha, "merge-77");
        assert.strictEqual(captured?.expectedPrUrl, "https://github.com/org/repo/pull/77");
        assert.strictEqual(captured?.repoPath, "/tmp/repo");
        assert.isDefined(captured?.checkTarget);
        assert.isTrue(yield* captured!.checkTarget!);
        env.changeProjectPath();
        assert.isFalse(yield* captured!.checkTarget!);
        assert.isUndefined(captured?.skipBlockedCheck);
        yield* captured!.runVerificationCheck!({ workspacePath: "/tmp/wt", revertCommitSha: "r1" });
        assert.deepStrictEqual(env.revertChecks, ["proj-a:/tmp/wt:r1"]);
        const skipBlockedCheck = { blockedReason: "No preset." };
        const held = yield* Effect.flip(
          rpc.revertRun({ ...undo, reason: "blocked rollback", skipBlockedCheck }, opA),
        );
        assert.strictEqual(held.reason, "eligibility_failed");
        assert.deepStrictEqual(held.revertCheck, { status: "blocked", detail: "No preset." });
        assert.deepStrictEqual(env.getRevertInput()?.skipBlockedCheck, skipBlockedCheck);

        const resumeRes = yield* rpc.resumeApprovedRuns(
          { projectId: ProjectId.make("proj-a") },
          opA,
        );
        assert.strictEqual(resumeRes.outcomes.length, 1);
        assert.strictEqual(resumeRes.outcomes[0]!.status, "completed");
        assert.strictEqual(env.getLastResumeProjectId(), "proj-a");

        const mismatchedRequest = yield* Effect.flip(
          rpc.getCorrelation({ correlationId: "corr-a-1", requestId: "another-request" }, pmA),
        );
        assert.strictEqual(mismatchedRequest.reason, "not_found");
        const current = rpc.getCandidateManifest({ candidateId: "cand-a-1" }, pmA);
        yield* sql`UPDATE factory_candidate_jobs SET intent_revision=1`;
        assert.strictEqual((yield* current).verification?.status, "verified");
        assert.strictEqual((yield* current).verification?.reverify, undefined);
        for (const reason of ["proof_lost", "settings_changed", "verifier_off"] as const) {
          env.setReverify(reason);
          assert.strictEqual((yield* current).verification?.reverify, reason);
        }
        assert.match(env.proofChecks.at(-1) ?? "", /^cand-a-1:.+:1$/);
        env.setReverify(undefined);
        for (const binding of [
          { baseSha: "another-base" },
          { workspacePath: "/tmp/replacement" },
          { prBranch: "factory/replacement" },
        ]) {
          yield* ledger.updateCorrelation("corr-a-1", binding);
          assert.strictEqual(
            (yield* current).verification?.status,
            "stale",
            JSON.stringify(binding),
          );
          yield* ledger.updateCorrelation("corr-a-1", {
            baseSha: null,
            workspacePath: null,
            prBranch: null,
          });
        }
        for (const status of [
          "cancelled",
          "superseded",
          "timed_out",
          "failed",
          "budget_exceeded",
        ] as const) {
          yield* ledger.updateCorrelation("corr-a-1", { status });
          assert.strictEqual((yield* current).verification?.status, "stale", status);
        }
        yield* ledger.updateCorrelation("corr-a-1", { status: corrRes.correlation.status });
        yield* ledger.recordCandidateManifest({
          ...candRes.manifest,
          baselineFindings: [],
          candidateId: "new-build",
          attemptId: "att-2",
          headSha: "head-2",
          buildId: "build-2",
        });
        assert.strictEqual((yield* current).verification?.status, "stale");
      }).pipe(Effect.provide(env.layer));
    },
  );
});
