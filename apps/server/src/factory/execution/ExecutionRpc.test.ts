import { assert, describe, it } from "@effect/vitest";
import {
  FactoryIntentRevision,
  ProjectId,
  SteeringAuthorId,
  SteeringDecisionId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as ApplicationRevertService from "./ApplicationRevertService.ts";
import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import * as ExecutionRpc from "./ExecutionRpc.ts";
import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));

  const roles = Layer.succeed(
    ProjectRolePort,
    ProjectRolePort.of({
      resolveActor: (session) => {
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
          (actorId === "pm-proj-a" || actorId === "op-proj-a") && requestId === "req-a-1",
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
      verifyDeliveryEligibility: () => Effect.die("unused"),
      deliverMergedPr: (input) =>
        Effect.succeed({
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
        }),
    }),
  );

  const revertService = Layer.succeed(
    ApplicationRevertService.ApplicationRevertService,
    ApplicationRevertService.ApplicationRevertService.of({
      revertRun: (input) =>
        Effect.succeed({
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
        }),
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

  const rpc = ExecutionRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(roles, ledger, prDelivery, revertService, resumeService)),
  );

  return {
    layer: Layer.mergeAll(sqlite, ledger, roles, prDelivery, revertService, resumeService, rpc),
    getLastResumeProjectId: () => lastResumeProjectId,
  };
};

describe("ExecutionRpc", () => {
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
        const corrRes = yield* rpc.getCorrelation({ requestId: "req-a-1" }, pmA);
        assert.strictEqual(corrRes.correlation.correlationId, "corr-a-1");

        const candRes = yield* rpc.getCandidateManifest({ candidateId: "cand-a-1" }, pmA);
        assert.strictEqual(candRes.manifest.headSha, "head-1");

        const prRes = yield* rpc.deliverMergedPr(
          {
            correlationId: "corr-a-1",
            title: "Ship feature",
            summary: "Verified",
            decisionId: SteeringDecisionId.make("dec-1"),
            expectedHeadSha: "head-1",
            expectedBuildId: "build-1",
            expectedIntentRevision: FactoryIntentRevision.make(1),
          },
          pmA,
        );
        assert.strictEqual(prRes.delivery.prNumber, 77);
        assert.strictEqual(prRes.delivery.mergeCommitSha, "merge-77");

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

        const revertRes = yield* rpc.revertRun(
          {
            sourceCorrelationId: "corr-a-1",
            reason: "rollback",
          },
          opA,
        );
        assert.strictEqual(revertRes.revert.operation.status, "verified_restored");

        const resumeRes = yield* rpc.resumeApprovedRuns(
          { projectId: ProjectId.make("proj-a") },
          opA,
        );
        assert.strictEqual(resumeRes.outcomes.length, 1);
        assert.strictEqual(resumeRes.outcomes[0]!.status, "completed");
        assert.strictEqual(env.getLastResumeProjectId(), "proj-a");
      }).pipe(Effect.provide(env.layer));
    },
  );
});
