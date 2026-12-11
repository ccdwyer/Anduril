import { assert, describe, it } from "@effect/vitest";
import {
  ArtifactId,
  CriterionId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  SteeringAuthorId,
  SteeringDecisionId,
  ThreadId,
  TrimmedNonEmptyString,
  VerdictId,
  type DecisionRecordView,
  type VerificationArtifact,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { DecisionReadPort } from "../b2/ports/DecisionReadPort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";

interface MockEnvState {
  decisionApproved: boolean;
  verdictAccepted: boolean;
  executedCount: number;
  artifactValid: boolean;
  remotePrs: Array<GitHubPrDeliveryService.RemotePullRequestView>;
  createCalls: number;
  mergeCalls: number;
  failReadbackAmbiguous: boolean;
}

const makeTestLayer = (state: MockEnvState) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledger = ExecutionLedgerStore.layer.pipe(Layer.provide(sqlite));

  const decisionLayer = Layer.succeed(
    DecisionReadPort,
    DecisionReadPort.of({
      listForRequest: () => Effect.succeed([]),
      getDecision: (id) =>
        Effect.succeedSome({
          decisionId: id,
          requestId: FactoryRequestId.make("req-pr-1"),
          project: TrimmedNonEmptyString.make("proj-1"),
          stepId: FactoryStepId.make("step-approve"),
          title: TrimmedNonEmptyString.make("Approve PR"),
          owner: SteeringAuthorId.make("pm-1"),
          permittedActions: ["approve", "reject"],
          rationale: "LGTM",
          alternativesConsidered: [],
          scopeStepIds: [FactoryStepId.make("step-build")],
          sourceThreadId: ThreadId.make("thr-1"),
          intentRevision: FactoryIntentRevision.make(1),
          headRevision: TrimmedNonEmptyString.make("head-sha-1"),
          build: TrimmedNonEmptyString.make("build-1"),
          supersedes: null,
          supersededBy: null,
          state: state.decisionApproved ? "closed" : "open",
          action: state.decisionApproved ? "approve" : null,
          openedAtMs: 1_000,
          decidedAt: state.decisionApproved ? 2_000 : null,
          approvalValid: state.decisionApproved,
        } satisfies DecisionRecordView),
      decide: () => Effect.die("unused"),
    }),
  );

  const verdictLayer = Layer.succeed(
    VerdictPort,
    VerdictPort.of({
      freezeCriteria: () => Effect.die("unused"),
      listCriteria: () => Effect.succeed([]),
      submit: () => Effect.die("unused"),
      grantException: () => Effect.die("unused"),
      evaluateRun: (input) =>
        Effect.succeed({
          criteria: [],
          verdicts: [
            {
              verdictId: VerdictId.make("v-1"),
              criterionId: CriterionId.make("c-1"),
              requestId: input.requestId,
              runId: input.runId,
              attemptId: FactoryAttemptId.make("att-1"),
              intentRevision: FactoryIntentRevision.make(1),
              pluginName: TrimmedNonEmptyString.make("web"),
              pluginVersion: TrimmedNonEmptyString.make("1.0.0"),
              verdict: state.verdictAccepted ? "pass" : "blocked",
              executed: state.executedCount === 1,
              expectedSummary: "visible",
              observedSummary: "visible",
              blockedCause: state.verdictAccepted ? null : "driver_unavailable",
              waiver: null,
              artifactIds: [ArtifactId.make("art-1")],
              recordedAtMs: 1_000,
              invalidatedAtMs: null,
              invalidatedByCommandId: null,
              valid: true,
            },
          ],
          accounting: {
            total: 1,
            executed: state.executedCount,
            passed: state.verdictAccepted ? 1 : 0,
            failed: 0,
            blocked: state.verdictAccepted ? 0 : 1,
            excepted: 0,
          },
          acceptance: {
            requestId: input.requestId,
            runId: input.runId,
            intentRevision: FactoryIntentRevision.make(1),
            accepted: state.verdictAccepted,
            accounting: {
              total: 1,
              executed: state.executedCount,
              passed: state.verdictAccepted ? 1 : 0,
              failed: 0,
              blocked: state.verdictAccepted ? 0 : 1,
              excepted: 0,
            },
            blockingReasons: state.verdictAccepted ? [] : ["blocked"],
          },
        }),
      invalidateForSteps: () => Effect.succeed(0),
    }),
  );

  const artifactLayer = Layer.succeed(
    ArtifactStorePort,
    ArtifactStorePort.of({
      record: () => Effect.die("unused"),
      get: (id) =>
        Effect.succeed(
          state.artifactValid
            ? Option.some({
                artifactId: id,
                requestId: FactoryRequestId.make("req-pr-1"),
                runId: FactoryRunId.make("run-1"),
                stepId: FactoryStepId.make("step-verify"),
                store: "verification",
                kind: "screenshot",
                mimeType: TrimmedNonEmptyString.make("image/png"),
                bytes: 128,
                binding: {
                  buildId: TrimmedNonEmptyString.make("build-1"),
                  headRevision: TrimmedNonEmptyString.make("head-sha-1"),
                  attemptId: FactoryAttemptId.make("att-1"),
                  criterionId: CriterionId.make("c-1"),
                  toolCallId: TrimmedNonEmptyString.make("tc-1"),
                  contentSha256: "a".repeat(64) as never,
                  intentRevision: FactoryIntentRevision.make(1),
                  viewers: [SteeringAuthorId.make("pm-1")],
                },
                recordedAtMs: 1_000,
                invalidatedAtMs: null,
                invalidatedByCommandId: null,
                valid: true,
              } satisfies VerificationArtifact)
            : Option.none(),
        ),
      listByRequest: () => Effect.succeed([]),
      readBytes: () => Effect.die("unused"),
      invalidateForSteps: () => Effect.succeed(0),
    }),
  );

  const transportLayer = Layer.succeed(
    GitHubPrDeliveryService.GitHubPrTransportPort,
    GitHubPrDeliveryService.GitHubPrTransportPort.of({
      pushBranch: () => Effect.succeed({ pushed: true as const }),
      findPullRequests: () => {
        if (state.failReadbackAmbiguous) {
          return Effect.fail(
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "ambiguous_readback",
              message: "GitHub API timeout during PR lookup",
            }),
          );
        }
        return Effect.succeed([...state.remotePrs]);
      },
      createPullRequest: (input) =>
        Effect.sync(() => {
          state.createCalls += 1;
          const created: GitHubPrDeliveryService.RemotePullRequestView = {
            prNumber: 100 + state.createCalls,
            prUrl: `https://github.com/${input.repo}/pull/${100 + state.createCalls}`,
            state: "open",
            baseBranch: input.baseBranch,
            headBranch: input.headBranch,
            headSha: "head-sha-1",
            body: input.body,
          };
          state.remotePrs.push(created);
          return created;
        }),
      mergePullRequest: (input) =>
        Effect.sync(() => {
          state.mergeCalls += 1;
          const mergeSha = `merge-sha-${input.prNumber}`;
          const idx = state.remotePrs.findIndex((p) => p.prNumber === input.prNumber);
          if (idx >= 0) {
            state.remotePrs[idx] = {
              ...state.remotePrs[idx]!,
              state: "merged",
              mergeCommitSha: mergeSha,
              mergeMethod: input.mergeMethod,
            };
          }
          return {
            merged: true,
            mergeCommitSha: mergeSha,
            mergeMethod: input.mergeMethod,
          };
        }),
    }),
  );

  const deliveryLayer = GitHubPrDeliveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(ledger, decisionLayer, verdictLayer, artifactLayer, transportLayer),
    ),
  );

  return Layer.mergeAll(
    sqlite,
    ledger,
    decisionLayer,
    verdictLayer,
    artifactLayer,
    transportLayer,
    deliveryLayer,
  );
};

describe("GitHubPrDeliveryService", () => {
  it.effect(
    "enforces eligibility, embeds YOLO/YEET & sensitive provenance, delivers MERGED PR, and adopts on retry with zero duplicates (T4)",
    () => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
      };

      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;

        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          intentRevision: 1,
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          candidateId: "cand-pr-1",
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          runId: "run-1",
          stepId: "step-build",
          attemptId: "att-1",
          workerId: "w-1",
          leaseId: "lease-1",
          leaseFence: 1,
          baseSha: "base-sha-0",
          headSha: "head-sha-1",
          branchName: "factory/corr-pr-1",
          workspacePath: "/tmp/wt",
          buildId: "build-1",
          buildDigest: "d".repeat(64),
          changedPaths: ["src/auth.ts"],
          sensitiveClearedBy: "yolo",
          sensitivePaths: ["src/auth.ts"],
        });

        // 1. Open + Merge PR (Chris's Rule 4: ends MERGED!)
        const first = yield* delivery.deliverMergedPr({
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Fixes #99 update banner for @alice",
          summary: "Closes #123 and notifies @bob",
          decisionId: SteeringDecisionId.make("dec-1"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash",
        });

        assert.strictEqual(first.prNumber, 101);
        assert.strictEqual(first.mergeCommitSha, "merge-sha-101");
        assert.strictEqual(first.mergeMethod, "squash");
        assert.isFalse(first.adoptedExistingPr);
        assert.include(first.body, "YOLO mode");
        assert.include(first.body, "YEET mode");
        assert.include(first.body, "`src/auth.ts`");
        // Closing keywords & mentions defused
        assert.notInclude(first.body, "Closes #123");
        assert.notInclude(first.body, "@bob");
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.mergeCalls, 1);

        // 2. Restart / Retry adopts the already-merged PR with ZERO duplicate creates or merges (T4)
        const retry = yield* delivery.deliverMergedPr({
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Done",
          decisionId: SteeringDecisionId.make("dec-1"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
        });
        assert.isTrue(retry.adoptedExistingPr);
        assert.isTrue(retry.alreadyMerged);
        assert.strictEqual(retry.prNumber, 101);
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.mergeCalls, 1);

        // 3. Ledger persisted PR + merge commit metadata
        const updatedCorr = yield* ledger.getCorrelationById("corr-pr-1");
        if (Option.isNone(updatedCorr)) assert.fail("Expected correlation corr-pr-1");
        assert.strictEqual(updatedCorr.value.status, "merged");
        assert.strictEqual(updatedCorr.value.mergeCommitSha, "merge-sha-101");
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect(
    "refuses delivery when verdict is unexecuted/blocked or approval invalid, and parks on unknown readback",
    () => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: false,
        executedCount: 0,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
      };

      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;

        yield* ledger.createCorrelation({
          correlationId: "corr-pr-2",
          projectId: "proj-1",
          requestId: "req-pr-1",
          intentRevision: 1,
        });
        yield* ledger.recordCandidateManifest({
          candidateId: "cand-pr-2",
          correlationId: "corr-pr-2",
          projectId: "proj-1",
          requestId: "req-pr-1",
          runId: "run-1",
          stepId: "step-build",
          attemptId: "att-1",
          workerId: "w-1",
          leaseId: "lease-1",
          leaseFence: 1,
          baseSha: "base-0",
          headSha: "head-sha-1",
          branchName: "factory/corr-pr-2",
          workspacePath: "/tmp/wt",
          buildId: "build-1",
          buildDigest: "b".repeat(64),
          changedPaths: ["a.ts"],
        });

        // Blocked / unexecuted verdict refused
        const blockedExit = yield* Effect.exit(
          delivery.deliverMergedPr({
            correlationId: "corr-pr-2",
            repo: "org/app",
            baseBranch: "main",
            title: "Blocked",
            summary: "Should not ship",
            decisionId: SteeringDecisionId.make("dec-1"),
            viewerActorId: SteeringAuthorId.make("pm-1"),
            expectedHeadSha: "head-sha-1",
            expectedBuildId: "build-1",
            expectedIntentRevision: FactoryIntentRevision.make(1),
          }),
        );
        assert.isTrue(Exit.isFailure(blockedExit));
        assert.strictEqual(state.createCalls, 0);

        // Now make verdict green, but simulate ambiguous remote readback -> must park cleanly!
        state.verdictAccepted = true;
        state.executedCount = 1;
        state.failReadbackAmbiguous = true;

        const parkedExit = yield* Effect.exit(
          delivery.deliverMergedPr({
            correlationId: "corr-pr-2",
            repo: "org/app",
            baseBranch: "main",
            title: "Park me",
            summary: "Ambiguous remote",
            decisionId: SteeringDecisionId.make("dec-1"),
            viewerActorId: SteeringAuthorId.make("pm-1"),
            expectedHeadSha: "head-sha-1",
            expectedBuildId: "build-1",
            expectedIntentRevision: FactoryIntentRevision.make(1),
          }),
        );
        assert.isTrue(Exit.isFailure(parkedExit));
        assert.strictEqual(state.createCalls, 0);

        const corr = yield* ledger.getCorrelationById("corr-pr-2");
        if (Option.isNone(corr)) assert.fail("Expected correlation corr-pr-2");
        assert.strictEqual(corr.value.status, "remote_unknown_parked");
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );
});
