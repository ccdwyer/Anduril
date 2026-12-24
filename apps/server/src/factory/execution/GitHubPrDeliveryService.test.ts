// oxlint-disable effecttsgo/node-builtin-import -- Reopen a disposable SQLite delivery ledger after process restart.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ThreadId, TrimmedNonEmptyString, CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import {
  ArtifactId,
  CriterionId,
  ExceptionWaiverId,
  VerdictId,
  waiverDecisionId,
  type CriterionSpec,
  type VerificationArtifact,
} from "@t3tools/contracts/factoryEvidence";
import { lookSentence } from "@t3tools/contracts/factoryIdeation";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { ArtifactStoreError, ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { DecisionReadPort } from "../evidence/decisions/DecisionReadPort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { collaborationMigration } from "../collaboration/Migration.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { makeFakeReadOnlyRecoveryGuardPort } from "../ops/fakes/FakeOpsPorts.ts";
import { MINIMAL_PNG_BYTES } from "../plugins/verifiers/web/WebBrowserDriver.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import { makeLiveGitHubPrTransport } from "./ExecutionRuntime.ts";
import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";
import { FeatureApprovalGate, type FeatureApproval } from "../features/FeatureScheduler.ts";
import { runFactoryFeatureMigrations } from "../features/FeatureMigrations.ts";
import { githubProblem, pendingGitHubNames } from "./LiveGitHubPrTransport.ts";
import { makePrReviewScan } from "./GitHubPrReviewWorker.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../../config.ts";
import * as ArtifactStore from "../evidence/artifacts/ArtifactStore.ts";
import { checkCandidateProof } from "../evidence/checkCandidateProof.ts";
import { runFactoryEvidenceMigrations } from "../evidence/EvidenceMigrations.ts";
import * as VerdictStore from "../evidence/verdicts/VerdictStore.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";

type Boundary =
  | "lookup"
  | "push_target"
  | "push"
  | "create"
  | "check"
  | "merge"
  | "confirm"
  | "merged";
interface MockEnvState {
  /** The platform of the one verdict's criterion; by default the run lists no criteria. */
  criterionPlatform?: "web" | "ios";
  /** The approval is the chat request's release gate, as a background review needs. */
  chatGate?: boolean;
  /** Overrides the card the decision id reads back as; a gate id otherwise reads as its gate. */
  decisionCard?: {
    stepId?: string;
    requiredRole?: "gate_approver" | "pm" | null;
    owner?: string;
    decidedBy?: string;
  };
  /** Gate cards the request lists, by id, with the role each needs and when it opened. */
  runGates?: Record<
    string,
    {
      requiredRole: "gate_approver" | "owner" | "pm";
      openedAtMs: number;
      decided?: "open" | "approve" | "reject";
      superseded?: boolean;
      /** Approved, then invalidated. */
      invalid?: boolean;
    }
  >;
  pending?: "pr_pending_review" | "pr_pending_checks";
  protectedBranch?: boolean;
  closedDuringReview?: boolean;
  conflict?: boolean;
  feedback?: "ci_failed" | "changes_requested";
  approvedVersion?: number;
  localHead?: string;
  verifiedVersion?: number;
  atBoundary?: (stage: Boundary) => Effect.Effect<void>;
  onProofRead?: () => void;
  confirmHead?: Effect.Effect<void, GitHubPrDeliveryService.GitHubPrTransportError>;
  confirmReady?: Effect.Effect<void, GitHubPrDeliveryService.GitHubPrTransportError>;
  loseReply?: "push" | "create" | "merge";
  incompleteMerge?: boolean;
  mergeBase?: string;
  twoParentMerge?: { base: string; head: string; tree: string };
  staleRead?: GitHubPrDeliveryService.RemotePullRequestView[];
  superseded?: boolean;
  decisionApproved: boolean;
  verdictAccepted: boolean;
  waived?: boolean;
  /** Leave candidate verification jobs as the trigger created them instead of verified. */
  keepJobStatus?: boolean;
  executedCount: number;
  artifactValid: boolean;
  corruptAfterOpen?: boolean;
  /** Fail every proof read with this store reason instead of returning the proof. */
  proofReadReason?: "store" | "not_permitted";
  pushCalls?: number;
  decisionProject?: string;
  remotePrs: Array<GitHubPrDeliveryService.RemotePullRequestView>;
  createCalls: number;
  mergeCalls: number;
  failReadbackAmbiguous: boolean;
  lookupUnavailable?: boolean;
  reviewUnavailable?: boolean;
  lookups?: Array<
    Parameters<GitHubPrDeliveryService.GitHubPrTransportPort["Service"]["findPullRequests"]>[0]
  >;
  /** Answers to successive review requirement reads; absent means the transport cannot read one. */
  reviewRequirements?: Array<GitHubPrDeliveryService.ReviewRequirement | "error">;
  requirementReads?: number;
  onRequirementRead?: (reads: number) => void;
  mergeApprovals?: Array<number | undefined>;
  mergeBases?: Array<string | undefined>;
  /** The verified base each PR check was asked to confirm. */
  checkBases?: Array<string | undefined>;
  /** The base branch no longer contains the commit the build was verified on. */
  rewoundBase?: boolean;
  /** GitHub refuses the PR create outright. */
  createRefusal?: string;
  /** The PR create never reaches GitHub and gets no answer. */
  createUnanswered?: boolean;
  /** GitHub refuses the merge after the pending merge is recorded. */
  mergeRefusal?: string;
  /** Overrides the fresh merge-activity read, which otherwise follows remotePrs. */
  mergeActivity?: GitHubPrDeliveryService.MergeActivity | "error";
  activityReads?: number;
}

// SQL runs asynchronously. Advance the test clock only after the first lookup.
const checkAfterEmptyList = Effect.fn("test.checkAfterEmptyList")(function* <A, E, R, E2 = never>(
  state: MockEnvState,
  check: Effect.Effect<A, E, R>,
  duringWait?: Effect.Effect<unknown, E2>,
) {
  const first = yield* Deferred.make<void>();
  state.atBoundary = () => Deferred.succeed(first, undefined).pipe(Effect.asVoid);
  const fiber = yield* Effect.forkChild(check);
  yield* Deferred.await(first);
  delete state.atBoundary;
  yield* TestClock.adjust("2 seconds");
  if (duringWait) yield* duringWait;
  yield* TestClock.adjust("1 second");
  return yield* Fiber.join(fiber);
});

const makeTestLayer = (state: MockEnvState, filename = ":memory:") => {
  const sqlite = NodeSqliteClient.layer({ filename });
  // Delivery requires a verified job for the candidate. Most cases start from one.
  const ledger = Layer.effect(
    ExecutionLedgerStore.ExecutionLedgerStore,
    Effect.gen(function* () {
      const store = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const sql = yield* SqlClient.SqlClient;
      return ExecutionLedgerStore.ExecutionLedgerStore.of({
        ...store,
        recordCandidateManifest: (input) =>
          store.recordCandidateManifest(input).pipe(
            Effect.tap((manifest) =>
              state.keepJobStatus
                ? Effect.void
                : sql`UPDATE factory_candidate_jobs SET status='verified'
                    WHERE candidate_id=${manifest.candidateId}`.pipe(Effect.orDie),
            ),
          ),
      });
    }),
  ).pipe(
    Layer.provide(ExecutionLedgerStore.layerWith({ checkBuilds: false })),
    Layer.provide(sqlite),
  );

  const decisionLayer = Layer.succeed(
    DecisionReadPort,
    DecisionReadPort.of({
      listForRequest: () =>
        Effect.succeed(Object.keys(state.runGates ?? {}).map((id) => decisionCard(id))),
      getDecision: (id) => Effect.succeedSome(decisionCard(id)),
      decide: () => Effect.die("unused"),
    }),
  );
  function decisionCard(id: string): DecisionRecordView {
    // A workflow gate id is gate:<run>:<node>:<gate>, opened for step:<node>.
    const node = /^gate:[^:]+:([^:]+):./.exec(id)?.[1];
    const seeded = state.runGates?.[id];
    const decided = seeded?.decided ?? (state.decisionApproved ? "approve" : "open");
    const card = seeded ? undefined : state.decisionCard;
    const requiredRole = seeded
      ? seeded.requiredRole
      : card && "requiredRole" in card
        ? card.requiredRole
        : node
          ? "gate_approver"
          : null;
    return {
      decisionId: SteeringDecisionId.make(id),
      requestId: FactoryRequestId.make("req-pr-1"),
      project: TrimmedNonEmptyString.make(state.decisionProject ?? "proj-1"),
      stepId: FactoryStepId.make(card?.stepId ?? (node ? `step:${node}` : "step-approve")),
      ...(requiredRole ? { requiredRole } : {}),
      title: TrimmedNonEmptyString.make("Approve PR"),
      owner: SteeringAuthorId.make(card?.owner ?? "pm-1"),
      permittedActions: ["approve", "reject"],
      rationale: "LGTM",
      alternativesConsidered: [],
      scopeStepIds: [FactoryStepId.make("step-build")],
      sourceThreadId: ThreadId.make(state.chatGate ? "req-pr-1" : "thr-1"),
      intentRevision: FactoryIntentRevision.make(1),
      headRevision: TrimmedNonEmptyString.make(
        state.localHead ?? `head-sha-${state.approvedVersion ?? 1}`,
      ),
      build: TrimmedNonEmptyString.make(`build-${state.approvedVersion ?? 1}`),
      supersedes: null,
      supersededBy: state.superseded || seeded?.superseded ? SteeringDecisionId.make("new") : null,
      state: decided === "open" ? "open" : "closed",
      action: decided === "open" ? null : decided,
      openedAtMs: seeded?.openedAtMs ?? 1_000,
      decidedAt: decided === "open" ? null : 2_000,
      ...(card?.decidedBy ? { decidedBy: SteeringAuthorId.make(card.decidedBy) } : {}),
      approvalValid: decided === "approve" && !seeded?.invalid,
    };
  }

  const verdictLayer = Layer.succeed(
    VerdictPort,
    VerdictPort.of({
      freezeCriteria: () => Effect.die("unused"),
      listCriteria: () => Effect.succeed([]),
      submit: () => Effect.die("unused"),
      grantException: () => Effect.die("unused"),
      evaluateRun: (input) =>
        Effect.succeed({
          criteria: state.criterionPlatform
            ? [
                {
                  criterionId: CriterionId.make("c-1"),
                  requestId: input.requestId,
                  intentRevision: FactoryIntentRevision.make(1),
                  platform: state.criterionPlatform,
                  title: TrimmedNonEmptyString.make("Banner"),
                  expectationText: TrimmedNonEmptyString.make("The banner is visible"),
                  textSha256: "0".repeat(64),
                  scopeStepIds: [FactoryStepId.make("step:verify")],
                  createdAtMs: 1,
                },
              ]
            : [],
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
              verdict: state.waived ? "exception" : state.verdictAccepted ? "pass" : "blocked",
              executed: state.executedCount === 1,
              expectedSummary: "visible",
              observedSummary: "visible",
              blockedCause: state.verdictAccepted ? null : "driver_unavailable",
              waiver: state.waived
                ? {
                    waiverId: ExceptionWaiverId.make("waiver-1"),
                    decisionId: SteeringDecisionId.make("waiver-decision"),
                    intentRevision: FactoryIntentRevision.make(1),
                    grantedBy: SteeringAuthorId.make("owner"),
                    rationale: TrimmedNonEmptyString.make("Accepted display difference"),
                    alternativesConsidered: [],
                    grantedAtMs: 1_000,
                  }
                : null,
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
            passed: state.verdictAccepted && !state.waived ? 1 : 0,
            failed: 0,
            blocked: state.verdictAccepted ? 0 : 1,
            excepted: state.waived ? 1 : 0,
          },
          acceptance: {
            requestId: input.requestId,
            runId: input.runId,
            intentRevision: FactoryIntentRevision.make(1),
            accepted: state.verdictAccepted,
            accounting: {
              total: 1,
              executed: state.executedCount,
              passed: state.verdictAccepted && !state.waived ? 1 : 0,
              failed: 0,
              blocked: state.verdictAccepted ? 0 : 1,
              excepted: state.waived ? 1 : 0,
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
      get: () => Effect.die("Metadata alone cannot authorize delivery"),
      readBytes: (id) => {
        state.onProofRead?.();
        if (state.proofReadReason) {
          return Effect.fail(
            new ArtifactStoreError({
              reason: state.proofReadReason,
              message: "Proof store unavailable",
            }),
          );
        }
        if (!state.artifactValid || (state.corruptAfterOpen && state.createCalls > 0)) {
          return Effect.fail(
            new ArtifactStoreError({
              reason: state.artifactValid ? "sha256_mismatch" : "not_found",
              message: "Missing or corrupt verification proof",
            }),
          );
        }
        return Effect.succeed({
          bytes: MINIMAL_PNG_BYTES,
          artifact: {
            artifactId: id,
            requestId: FactoryRequestId.make("req-pr-1"),
            runId: FactoryRunId.make("run-1"),
            stepId: FactoryStepId.make("step-verify"),
            store: "verification",
            kind: "screenshot",
            mimeType: TrimmedNonEmptyString.make("image/png"),
            bytes: MINIMAL_PNG_BYTES.byteLength,
            binding: {
              buildId: TrimmedNonEmptyString.make(`build-${state.verifiedVersion ?? 1}`),
              headRevision: TrimmedNonEmptyString.make(
                state.localHead ?? `head-sha-${state.verifiedVersion ?? 1}`,
              ),
              attemptId: FactoryAttemptId.make("att-1"),
              criterionId: CriterionId.make("c-1"),
              toolCallId: TrimmedNonEmptyString.make("tc-1"),
              contentSha256: NodeCrypto.createHash("sha256")
                .update(MINIMAL_PNG_BYTES)
                .digest("hex"),
              intentRevision: FactoryIntentRevision.make(1),
              viewers: [SteeringAuthorId.make("pm-1")],
            },
            recordedAtMs: 1_000,
            invalidatedAtMs: null,
            invalidatedByCommandId: null,
            valid: true,
          } satisfies VerificationArtifact,
        });
      },
      listByRequest: () => Effect.succeed([]),
      invalidateForSteps: () => Effect.succeed(0),
    }),
  );

  const transportLayer = Layer.succeed(
    GitHubPrDeliveryService.GitHubPrTransportPort,
    GitHubPrDeliveryService.GitHubPrTransportPort.of({
      pushBranch: Effect.fn("test.pushBranch")(function* (input) {
        if (state.atBoundary) yield* state.atBoundary("push_target");
        yield* input.beforePush();
        state.pushCalls = (state.pushCalls ?? 0) + 1;
        if (input.expectedPreviousHeadSha) {
          const pr = state.remotePrs[0]!;
          assert.strictEqual(pr.headSha, input.expectedPreviousHeadSha);
          state.remotePrs[0] = { ...pr, headSha: input.headSha };
        }
        if (state.atBoundary) yield* state.atBoundary("push");
        if (state.loseReply === "push") {
          delete state.loseReply;
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "push_failed",
            message: "Branch updated but the connection closed.",
          });
        }
        return {
          pushed: true as const,
          ...(state.confirmHead ? { confirmHead: state.confirmHead } : {}),
        };
      }),
      findPullRequests: (lookup) => {
        const { expectedMergeBaseSha } = lookup;
        state.lookups?.push(lookup);
        if (state.failReadbackAmbiguous || state.lookupUnavailable) {
          return Effect.fail(
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: state.lookupUnavailable ? "readback_failed" : "ambiguous_readback",
              message: "GitHub API timeout during PR lookup",
            }),
          );
        }
        const rows = state.staleRead ?? [...state.remotePrs];
        delete state.staleRead;
        const history = state.twoParentMerge;
        const pr = rows[0];
        if (
          history &&
          pr?.state === "merged" &&
          expectedMergeBaseSha === history.base &&
          pr.headSha === history.head
        ) {
          return Effect.succeed([
            {
              ...pr,
              mergeMethod: "merge" as const,
              landedBaseSha: history.base,
              landedTreeSha: history.tree,
            },
          ]);
        }
        return Effect.succeed(rows).pipe(
          Effect.tap(() => state.atBoundary?.("lookup") ?? Effect.void),
        );
      },
      readMergeActivity: (target) =>
        Effect.suspend(() => {
          state.activityReads = (state.activityReads ?? 0) + 1;
          const pr = state.remotePrs.find((p) => p.prNumber === target.prNumber);
          const answer =
            state.mergeActivity ??
            (pr?.state === "open" && pr.headSha === target.expectedHeadSha
              ? { status: "idle" as const }
              : { status: "active" as const, detail: `PR #${target.prNumber} moved on.` });
          return answer === "error"
            ? Effect.fail(
                new GitHubPrDeliveryService.GitHubPrTransportError({
                  reason: "readback_failed",
                  message: "GitHub did not answer.",
                }),
              )
            : Effect.succeed(answer);
        }),
      ...(state.reviewRequirements
        ? {
            readReviewRequirement: () =>
              Effect.suspend(() => {
                state.requirementReads = (state.requirementReads ?? 0) + 1;
                state.onRequirementRead?.(state.requirementReads);
                const answer = state.reviewRequirements?.shift() ?? "error";
                return answer === "error"
                  ? Effect.fail(
                      new GitHubPrDeliveryService.GitHubPrTransportError({
                        reason: "readback_failed",
                        message: "Branch rules timed out.",
                      }),
                    )
                  : Effect.succeed(answer);
              }),
          }
        : {}),
      createPullRequest: (input) =>
        Effect.suspend(() => {
          if (state.createUnanswered) {
            delete state.createUnanswered;
            return Effect.fail(
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: "gh pr create timed out",
              }),
            );
          }
          // GitHub allows one open PR per head and base branch.
          const open = state.remotePrs.some(
            (pr) =>
              pr.state === "open" &&
              pr.headBranch === input.headBranch &&
              pr.baseBranch === input.baseBranch,
          );
          const refusal =
            state.createRefusal ??
            (open
              ? `GraphQL: A pull request already exists for org:${input.headBranch}.`
              : undefined);
          delete state.createRefusal;
          return refusal
            ? Effect.fail(
                new GitHubPrDeliveryService.GitHubPrTransportError({
                  reason: "create_failed",
                  message: refusal,
                }),
              )
            : Effect.void;
        }).pipe(
          Effect.map(() => {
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
          Effect.tap(() => state.atBoundary?.("create") ?? Effect.void),
          Effect.tap(() => {
            if (state.loseReply !== "create") return Effect.void;
            delete state.loseReply;
            state.staleRead = [];
            // The PR exists; only the answer was lost.
            return Effect.fail(
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: "response lost",
              }),
            );
          }),
        ),
      checkPullRequest: (input) =>
        Effect.gen(function* () {
          if (state.atBoundary) yield* state.atBoundary("check");
          assert.strictEqual(input.prNumber, 101);
          assert.strictEqual(input.expectedHeadSha, state.remotePrs[0]?.headSha);
          state.checkBases?.push(input.verifiedBaseSha);
          if (state.rewoundBase)
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_blocked",
              message: "main was rewritten since this build was verified.",
            });
          if (state.reviewUnavailable)
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "readback_failed",
              message: "Review read timed out after the PR lookup.",
            });
          if (state.feedback) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_failed",
              message: "CI failed.",
              feedback: state.feedback,
            });
          }
        }),
      mergePullRequest: (input) =>
        Effect.gen(function* () {
          state.mergeApprovals?.push(input.requiredApprovals);
          state.mergeBases?.push(input.verifiedBaseSha);
          if (state.atBoundary) yield* state.atBoundary("merge");
          if (state.reviewUnavailable)
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "readback_failed",
              message: "Review read timed out before merge.",
            });
          if (state.pending)
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: state.pending,
              checks: ["lint"],
              reviewers: ["reviewer"],
              message: "Waiting on GitHub.",
            });
          if (state.conflict) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "pr_conflict",
              message: "Resolve conflicts.",
            });
          }
          if (state.closedDuringReview) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "pr_closed",
              message: "Closed before merge.",
            });
          }
          if (state.protectedBranch || state.rewoundBase) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_blocked",
              message: state.rewoundBase
                ? "main was rewritten since this build was verified."
                : "Check branch rules.",
            });
          }
          if (state.feedback) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_failed",
              message: "Check the pull request.",
              feedback: state.feedback,
            });
          }
          // The live readiness read refuses a PR that has already merged.
          if (state.remotePrs.some((p) => p.prNumber === input.prNumber && p.state === "merged")) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "readback_failed",
              message:
                "The pull request changed. Confirm the remote branch and merge state before retrying delivery.",
            });
          }
          if (input.beforeMerge)
            yield* input.beforeMerge(
              "base-at-merge",
              state.confirmReady ?? state.atBoundary?.("confirm"),
            );
          if (state.mergeRefusal) {
            const message = state.mergeRefusal;
            delete state.mergeRefusal;
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_failed",
              message,
            });
          }
          const before = [...state.remotePrs];
          state.mergeCalls += 1;
          const mergeSha = `merge-sha-${input.prNumber}`;
          const idx = state.remotePrs.findIndex((p) => p.prNumber === input.prNumber);
          if (idx >= 0) {
            state.remotePrs[idx] = {
              ...state.remotePrs[idx]!,
              state: "merged",
              mergeCommitSha: mergeSha,
              mergeMethod: input.mergeMethod,
              landedBaseSha: state.mergeBase ?? "base-at-merge",
              landedTreeSha: "resulting-tree",
            };
          }
          if (state.atBoundary) yield* state.atBoundary("merged");
          if (state.loseReply === "merge") {
            delete state.loseReply;
            state.staleRead = before;
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "merge_failed",
              message: "response lost",
            });
          }
          return {
            merged: true,
            mergeCommitSha: mergeSha,
            mergeMethod: input.mergeMethod,
            landedBaseSha: state.mergeBase ?? "base-at-merge",
            landedTreeSha: state.incompleteMerge ? null : "resulting-tree",
          };
        }),
    }),
  );

  const deliveryLayer = GitHubPrDeliveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        // The runtime builds delivery where SqlClient is present, so a settled request is seen.
        sqlite,
        ledger,
        decisionLayer,
        verdictLayer,
        artifactLayer,
        transportLayer,
        makeFakeReadOnlyRecoveryGuardPort().layer,
      ),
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
  it.effect("only advances the recorded PR tip to a descendant for a repair", () =>
    Effect.gen(function* () {
      const previous = "c".repeat(40);
      const next = "d".repeat(40);
      const pushes: string[][] = [];
      let descendant = false;
      const transport = makeLiveGitHubPrTransport((_binary, args) =>
        Effect.gen(function* () {
          if (args.includes("rev-parse")) return { stdout: next, stderr: "" };
          if (args.includes("merge-base")) {
            assert.deepStrictEqual(args.slice(-3), ["--is-ancestor", previous, next]);
            if (!descendant)
              return yield* Effect.fail({ message: "unrelated history", stderr: "" });
          }
          if (args[0] === "push") pushes.push([...args]);
          return { stdout: "https://github.com/org/app.git", stderr: "" };
        }),
      );
      const push = transport.pushBranch({
        workspacePath: "/fixture",
        branchName: "factory/feature",
        repo: "github.com/org/app",
        headSha: next,
        expectedPreviousHeadSha: previous,
        beforePush: () => Effect.void,
      });
      assert.isTrue(yield* Effect.isFailure(push));
      assert.lengthOf(pushes, 0);
      descendant = true;
      yield* push;
      assert.lengthOf(pushes, 1);
      assert.include(pushes[0]!, "--force-with-lease=refs/heads/factory/feature:" + previous);
      assert.include(pushes[0]!, next + ":refs/heads/factory/feature");
    }),
  );

  it.effect("publishes only a new branch or an identical retry without a recorded repair", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-pr-push-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@fixture.invalid",
            ...args,
          ],
          {
            cwd: root,
            encoding: "utf8",
            stdio: "pipe",
            env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
          },
        ).trim();
      git("init", "-b", "main");
      git("commit", "--allow-empty", "-m", "Existing work");
      const original = git("rev-parse", "HEAD");
      git("branch", "factory/occupied");
      git("clone", "--bare", ".", "origin.git");
      git("remote", "add", "origin", NodePath.join(root, "origin.git"));
      git("commit", "--allow-empty", "-m", "New work");
      const headSha = git("rev-parse", "HEAD");
      const transport = makeLiveGitHubPrTransport((binary, args) =>
        Effect.try({
          try: () => {
            if (binary === "gh") {
              assert.strictEqual(args[args.indexOf("--hostname") + 1], "fixture.invalid");
              const endpoint = args.find((arg) => arg.startsWith("repos/org/app/git/ref/heads/"))!;
              const ref = "refs/" + endpoint.slice("repos/org/app/git/ref/".length);
              const sha = git("--git-dir=origin.git", "rev-parse", ref);
              return {
                stdout: JSON.stringify({ ref, object: { type: "commit", sha } }),
                stderr: "",
              };
            }
            const stdout = args[0] === "remote" ? "git@fixture.invalid:org/app.git" : git(...args);
            if (args[0] === "push" && args.at(-1)?.endsWith(":refs/heads/factory/moved")) {
              git("--git-dir=origin.git", "update-ref", "refs/heads/factory/moved", original);
            }
            return { stdout, stderr: "" };
          },
          catch: () => ({ message: "Push rejected", stderr: "" }),
        }),
      );
      const publish = (branchName: string, beforePush = () => Effect.void) =>
        transport.pushBranch({
          workspacePath: root,
          branchName,
          repo: "fixture.invalid/org/app",
          headSha,
          beforePush,
        });
      yield* publish("factory/new");
      yield* publish("factory/new");
      assert.strictEqual(git("--git-dir=origin.git", "rev-parse", "factory/new"), headSha);
      const occupied = yield* publish("factory/occupied").pipe(Effect.result);
      assert.strictEqual(git("--git-dir=origin.git", "rev-parse", "factory/occupied"), original);
      assert.strictEqual(occupied._tag, "Failure");
      const moved = yield* publish("factory/moved").pipe(Effect.result);
      assert.strictEqual(git("--git-dir=origin.git", "rev-parse", "factory/moved"), original);
      assert.strictEqual(moved._tag, "Failure");
      if (moved._tag === "Failure") assert.strictEqual(moved.failure.reason, "ambiguous_readback");
      const amended = yield* publish("factory/amended", () =>
        Effect.sync(() => {
          git("commit", "--allow-empty", "--amend", "-m", "Edited after approval");
        }),
      ).pipe(Effect.result);
      assert.notStrictEqual(git("rev-parse", "HEAD"), headSha);
      assert.strictEqual(git("--git-dir=origin.git", "branch", "--list", "factory/amended"), "");
      assert.strictEqual(amended._tag, "Failure");
      if (amended._tag === "Failure")
        assert.strictEqual(amended.failure.reason, "eligibility_changed");
      let authorized = false;
      const stale = yield* publish("factory/stale", () =>
        Effect.sync(() => {
          authorized = true;
        }),
      ).pipe(Effect.result);
      assert.strictEqual(stale._tag, "Failure");
      assert.isFalse(authorized);
    }),
  );

  it.effect("rejects an origin redirected during the push authorization check", () =>
    Effect.gen(function* () {
      let origin = "https://github.com/org/app.git";
      let pushes = 0;
      const transport = makeLiveGitHubPrTransport((binary, args) =>
        Effect.sync(() => {
          if (binary === "gh") {
            assert.strictEqual(pushes, 1);
            return {
              stdout: JSON.stringify({
                ref: "refs/heads/factory/feature",
                object: { type: "commit", sha: "a".repeat(40) },
              }),
              stderr: "",
            };
          }
          assert.strictEqual(binary, "git");
          if (args.includes("rev-parse")) return { stdout: "a".repeat(40), stderr: "" };
          if (args[0] === "push") pushes++;
          return { stdout: origin, stderr: "" };
        }),
      );
      let redirect = true;
      const attempt = transport.pushBranch({
        workspacePath: "/fixture",
        branchName: "factory/feature",
        repo: "github.com/org/app",
        headSha: "a".repeat(40),
        beforePush: () =>
          Effect.sync(() => {
            if (redirect) origin = "https://github.com/other/repo.git";
          }),
      });
      const result = yield* Effect.exit(attempt);
      assert.strictEqual(pushes, 0);
      assert.isTrue(Exit.isFailure(result));
      redirect = false;
      origin = "https://github.com/org/app.git";
      yield* attempt;
      assert.strictEqual(pushes, 1);
    }),
  );

  it.effect.each([
    "redirect",
    "branch protection",
    "draft",
    "cancelled check",
    "action required",
    "behind base",
    "pr_conflict",
    "unresolved",
    "unresolved while approval pending",
    "unresolved while CI pending",
    "unresolved before CI starts",
    "unresolved then force push after scan",
    "unresolved then closed after scan",
    "base advanced and CI failed after scan",
    "unresolved during authorization",
    "retarget during authorization",
    "CI failed during authorization",
    "branch protection during authorization",
    "before CI starts",
    "approval pending",
    "CI pending",
    "CI failed during review",
    "CI timed out during review",
    "approval withdrawn during review",
    "changes requested on prior commit",
    "changes requested on unknown commit",
    "changes requested on current commit during review",
    "approver replaced approval with change request during review",
    "approval dismissed during authorization",
    "anonymous dismissal during authorization",
    "dismissal without commit during authorization",
    "change request without commit during authorization",
    "anonymous approval dismissed during authorization",
    "summary-only change request during review",
    "change request without a verdict during review",
    "incomplete latest reviews",
    "force push after scan",
    "retarget after scan",
    "merged after scan",
    "merge commit on open PR during authorization",
    "closed after scan",
    "changed review head",
    "changed review base",
    "incomplete threads",
    "missing middle page",
    "repeated thread",
    "changing thread count",
    "deleted thread during pagination",
    "missing threads",
    "renumber",
    "marker",
    "short oid",
    "bad state",
    "wrong merge parent",
    "wrong base parent",
    "squash with two parents",
    "merge with one parent",
    "missing tree",
    "advanced base",
    "rewritten base",
    "rewound base",
    "rewound base and approval pending",
    "rewritten base and CI failed during review",
    "rewound base and unresolved conversation",
    "identical base",
    "unknown comparison",
    "force push during authorization",
    "CI failed before scan",
    "CI failed with approval pending",
    "unreadable base history",
    "confirmed merge",
    "confirmed",
  ] as const)("binds merge readiness and readback to the same GitHub PR (%s)", (scenario) =>
    Effect.gen(function* () {
      const head = "a".repeat(40);
      const merged = "b".repeat(40);
      const base = "c".repeat(40);
      const tree = "d".repeat(40);
      const isMerge = ["confirmed merge", "merge with one parent", "wrong merge parent"].includes(
        scenario,
      );
      const marker = "<!--request-->";
      let merges = 0;
      const unboundRequest =
        scenario === "changes requested on prior commit" ||
        scenario === "changes requested on unknown commit" ||
        scenario === "approval withdrawn during review";
      const dismissal = scenario.includes("dismiss");
      const missingCommit = scenario.endsWith("without commit during authorization");
      const withdrawn = scenario.startsWith("approver replaced") || dismissal || missingCommit;
      let scannedThreads = false;
      let mergeClaims = 0;
      let authorized = false;
      // The base no longer contains the verified commit, whatever else holds the PR.
      const rewound = scenario.startsWith("rewritten base") || scenario.startsWith("rewound base");
      // The build was verified on an older base for the base-history scenarios.
      const verifiedBase =
        rewound ||
        [
          "advanced base",
          "identical base",
          "unknown comparison",
          "unreadable base history",
        ].includes(scenario)
          ? "e".repeat(40)
          : base;
      const comparisons: string[] = [];
      const compareBase = (args: readonly string[]) => {
        comparisons.push(args.join(" "));
        return scenario === "unreadable base history"
          ? Effect.fail({ message: "gh failed", stderr: "gh: Server Error (HTTP 502)" })
          : Effect.succeed({
              stdout: `${scenario.startsWith("rewritten base") ? "diverged" : scenario.startsWith("rewound base") ? "behind" : scenario === "identical base" ? "identical" : scenario === "unknown comparison" ? "unknown" : "ahead"}\n`,
              stderr: "",
            });
      };
      const transport = makeLiveGitHubPrTransport((binary, args) =>
        args[0] === "api" && args[1]?.includes("/compare/")
          ? compareBase(args)
          : Effect.sync(() => {
              assert.strictEqual(binary, "gh");
              if (args[0] === "api" && !merges) {
                assert.includeMembers(
                  [...args],
                  ["graphql", "--paginate", "--slurp", "owner=org", "name=app", "number=42"],
                );
                assert.strictEqual(args[args.indexOf("--hostname") + 1], "github.com");
                assert.include(args.join(" "), "isResolved");
                assert.include(args.join(" "), "latestReviews");
                scannedThreads = true;
                const request = {
                  author: { login: withdrawn ? "Alex" : "sam" },
                  state: "CHANGES_REQUESTED",
                  isMinimized: false,
                  commit:
                    scenario === "changes requested on prior commit"
                      ? { oid: base }
                      : scenario === "changes requested on unknown commit"
                        ? null
                        : { oid: head },
                };
                const reviews =
                  authorized && (dismissal || missingCommit)
                    ? [
                        {
                          ...request,
                          author:
                            scenario === "anonymous dismissal during authorization"
                              ? null
                              : request.author,
                          commit: missingCommit ? null : request.commit,
                          state: dismissal ? "DISMISSED" : "CHANGES_REQUESTED",
                        },
                      ]
                    : scenario.startsWith("changes requested") ||
                        (!missingCommit && scenario.includes("change request")) ||
                        scenario === "confirmed"
                      ? [request]
                      : scenario === "approval pending"
                        ? [
                            { ...request, isMinimized: true },
                            { ...request, commit: { oid: merged } },
                          ]
                        : [];
                const pages = [true, false].map((hasNextPage) => ({
                  data: {
                    repository: {
                      pullRequest: {
                        url:
                          scenario === "confirmed merge"
                            ? "https://github.com/Org/App/pull/42"
                            : "https://github.com/org/app/pull/42",
                        headRefOid:
                          scenario === "changed review head" && !hasNextPage ? merged : head,
                        baseRefName: "main",
                        baseRefOid:
                          scenario === "changed review base" && !hasNextPage ? merged : base,
                        latestReviews: {
                          totalCount: scenario === "incomplete latest reviews" ? 1 : reviews.length,
                          nodes: reviews,
                        },
                        reviewThreads:
                          scenario === "missing threads"
                            ? null
                            : {
                                totalCount:
                                  scenario === "missing middle page" ||
                                  (scenario === "changing thread count" && hasNextPage)
                                    ? 3
                                    : scenario === "deleted thread during pagination" &&
                                        !hasNextPage
                                      ? 1
                                      : 2,
                                nodes: [
                                  {
                                    id:
                                      hasNextPage || scenario === "repeated thread"
                                        ? "thread-1"
                                        : "thread-2",
                                    isResolved:
                                      hasNextPage ||
                                      (!scenario.startsWith("unresolved") &&
                                        !scenario.endsWith("unresolved conversation")) ||
                                      (scenario === "unresolved during authorization" &&
                                        !authorized),
                                  },
                                ],
                                pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null },
                              },
                      },
                    },
                  },
                }));
                return {
                  stdout: JSON.stringify(
                    scenario === "incomplete threads" ? pages.slice(0, 1) : pages,
                  ),
                  stderr: "",
                };
              }
              if (args[1] === "merge") {
                assert.strictEqual(args[args.indexOf("--match-head-commit") + 1], head);
                merges++;
                return { stdout: "", stderr: "" };
              }
              const row = {
                number: merges && scenario === "renumber" ? 99 : 42,
                url:
                  scenario === "redirect"
                    ? "https://other.test/org/app/pull/42"
                    : scenario === "confirmed" && scannedThreads
                      ? "https://github.com/Org/App/pull/42"
                      : "https://github.com/org/app/pull/42",
                body: merges && scenario === "marker" ? "" : marker,
                state:
                  scannedThreads && scenario.endsWith("closed after scan")
                    ? "CLOSED"
                    : scannedThreads && scenario === "merged after scan"
                      ? "MERGED"
                      : !merges
                        ? "OPEN"
                        : scenario === "bad state"
                          ? 1
                          : "MERGED",
                isDraft: scenario === "draft",
                isCrossRepository: false,
                headRefName: "factory/work",
                headRefOid:
                  (scannedThreads && scenario.endsWith("force push after scan")) ||
                  (authorized && scenario === "force push during authorization")
                    ? merged
                    : head,
                baseRefName:
                  (scannedThreads && scenario === "retarget after scan") ||
                  (authorized && scenario === "retarget during authorization")
                    ? "release"
                    : "main",
                baseRefOid:
                  scannedThreads && scenario === "base advanced and CI failed after scan"
                    ? merged
                    : base,
                reviewDecision:
                  scenario === "change request without a verdict during review"
                    ? null
                    : scenario.endsWith("approval pending") ||
                        scenario === "summary-only change request during review"
                      ? "REVIEW_REQUIRED"
                      : scenario.startsWith("changes requested") ||
                          (scannedThreads && scenario === "approval withdrawn during review")
                        ? "CHANGES_REQUESTED"
                        : "APPROVED",
                reviews: [
                  {
                    state: "APPROVED",
                    author:
                      scenario === "anonymous approval dismissed during authorization"
                        ? null
                        : { login: "alex" },
                    commit: { oid: head },
                  },
                  ...(withdrawn
                    ? [{ state: "APPROVED", author: { login: "sam" }, commit: { oid: base } }]
                    : []),
                ],
                statusCheckRollup: scenario.endsWith("before CI starts")
                  ? []
                  : [
                      {
                        __typename: "StatusContext",
                        state: scenario.endsWith("CI pending")
                          ? "PENDING"
                          : (scannedThreads &&
                                scenario.includes("CI failed") &&
                                !scenario.endsWith("during authorization")) ||
                              scenario === "CI failed before scan" ||
                              (authorized && scenario === "CI failed during authorization")
                            ? "FAILURE"
                            : "SUCCESS",
                      },
                      ...(scannedThreads && scenario === "CI timed out during review"
                        ? [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "TIMED_OUT" }]
                        : []),
                      ...(scenario === "cancelled check" || scenario === "action required"
                        ? [
                            {
                              __typename: "CheckRun",
                              status: "COMPLETED",
                              conclusion:
                                scenario === "cancelled check" ? "CANCELLED" : "ACTION_REQUIRED",
                            },
                          ]
                        : []),
                    ],
                mergeStateStatus:
                  scenario === "pr_conflict"
                    ? "DIRTY"
                    : scenario === "branch protection" ||
                        (authorized && scenario === "branch protection during authorization")
                      ? "BLOCKED"
                      : scenario === "behind base"
                        ? "BEHIND"
                        : "CLEAN",
                mergeCommit: merges
                  ? {
                      oid: scenario === "short oid" ? "abc" : merged,
                      tree: scenario === "missing tree" ? null : { oid: tree },
                      parents: {
                        nodes: [
                          { oid: scenario === "wrong base parent" ? merged : base },
                          ...(scenario === "squash with two parents" ||
                          (isMerge && scenario !== "merge with one parent")
                            ? [{ oid: scenario === "wrong merge parent" ? merged : head }]
                            : []),
                        ],
                      },
                    }
                  : authorized && scenario === "merge commit on open PR during authorization"
                    ? { oid: merged }
                    : null,
              };
              if (args[0] === "api") {
                assert.include(args.join(" "), "parents(");
                return {
                  stdout: JSON.stringify({ data: { repository: { pullRequest: row } } }),
                  stderr: "",
                };
              }
              const fields = args[args.indexOf("--json") + 1]!.split(",");
              const stdout = JSON.stringify(
                Object.fromEntries(Object.entries(row).filter(([key]) => fields.includes(key))),
              );
              return { stdout, stderr: "" };
            }),
      );
      if (verifiedBase !== base) {
        // "Check pull request" must not clear a hold while the base still lacks the verified commit.
        const checked = yield* transport.checkPullRequest!({
          repo: "github.com/org/app",
          prNumber: 42,
          expectedHeadSha: head,
          expectedHeadBranch: "factory/work",
          expectedBaseBranch: "main",
          requestMarker: marker,
          verifiedBaseSha: verifiedBase,
        }).pipe(Effect.result);
        assert.deepStrictEqual(comparisons.splice(0), [
          `api repos/org/app/compare/${verifiedBase}...${base} --hostname github.com --jq .status`,
        ]);
        // "ahead" or "identical" means the base still contains the verified commit.
        const contained = scenario === "advanced base" || scenario === "identical base";
        if (contained) assert.strictEqual(checked._tag, "Success");
        else {
          assert.strictEqual(checked._tag, "Failure");
          if (checked._tag === "Failure") {
            assert.strictEqual(
              checked.failure.reason,
              rewound ? "merge_blocked" : "readback_failed",
            );
            if (scenario === "unknown comparison")
              assert.include(
                checked.failure.message,
                "GitHub returned an unknown comparison for main",
              );
            if (rewound)
              assert.include(
                checked.failure.message,
                "main was rewritten since this build was verified on eeeeeee",
              );
          }
        }
      }
      const result = yield* transport
        .mergePullRequest({
          repo: "github.com/org/app",
          prNumber: 42,
          expectedHeadSha: head,
          expectedHeadBranch: "factory/work",
          expectedBaseBranch: "main",
          requestMarker: marker,
          mergeMethod: isMerge ? "merge" : "squash",
          verifiedBaseSha: verifiedBase,
          beforeMerge: (reviewedBase, confirmReady = Effect.void) =>
            Effect.gen(function* () {
              authorized = true;
              assert.strictEqual(reviewedBase, base);
              yield* confirmReady;
              mergeClaims++;
            }),
        })
        .pipe(Effect.result);
      const blocked =
        (scenario.startsWith("unresolved") && !scenario.endsWith("after scan")) ||
        (scenario.endsWith("during review") && !unboundRequest) ||
        scenario === "CI failed during authorization" ||
        scenario === "CI failed before scan" ||
        scenario === "CI failed with approval pending";
      const mergeBlocked =
        [
          "branch protection",
          "branch protection during authorization",
          "draft",
          "cancelled check",
          "action required",
          "behind base",
          "changed review base",
          "changing thread count",
          "deleted thread during pagination",
          "base advanced and CI failed after scan",
        ].includes(scenario) || rewound;
      const held =
        unboundRequest ||
        mergeBlocked ||
        blocked ||
        scenario.endsWith("after scan") ||
        scenario.endsWith("during authorization") ||
        [
          "redirect",
          "approval pending",
          "CI pending",
          "before CI starts",
          "pr_conflict",
          "changed review head",
          "missing threads",
          "incomplete threads",
          "incomplete latest reviews",
          "missing middle page",
          "repeated thread",
          "unreadable base history",
          "unknown comparison",
        ].includes(scenario);
      assert.strictEqual(merges, held ? 0 : 1);
      assert.deepStrictEqual(
        comparisons,
        verifiedBase === base
          ? []
          : [
              `api repos/org/app/compare/${verifiedBase}...${base} --hostname github.com --jq .status`,
            ],
      );
      assert.strictEqual(mergeClaims, held ? 0 : 1);
      if (
        scenario === "confirmed" ||
        scenario === "confirmed merge" ||
        scenario === "advanced base" ||
        scenario === "identical base"
      ) {
        assert.strictEqual(result._tag, "Success");
        if (result._tag === "Success") {
          assert.strictEqual(result.success.mergeCommitSha, merged);
          assert.strictEqual(result.success.landedBaseSha, base);
          assert.strictEqual(result.success.landedTreeSha, tree);
        }
      } else {
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          if (result.failure._tag !== "GitHubPrTransportError") assert.fail(result.failure.message);
          if (rewound) {
            assert.include(
              result.failure.message,
              "main was rewritten since this build was verified on eeeeeee",
            );
            // Verifying the same head again cannot help: the build stays cut from the old base.
            assert.include(
              result.failure.message,
              "Restore main on GitHub and retry delivery, or start a new request to build this change on the current main.",
            );
            assert.notInclude(result.failure.message, "Verify the change again");
          }
          assert.strictEqual(
            result.failure.reason,
            scenario === "approval pending" || dismissal || missingCommit || unboundRequest
              ? "pr_pending_review"
              : scenario === "CI pending" || scenario === "before CI starts"
                ? "pr_pending_checks"
                : scenario === "pr_conflict"
                  ? "pr_conflict"
                  : scenario.endsWith("closed after scan")
                    ? "pr_closed"
                    : scenario === "unreadable base history" || scenario === "unknown comparison"
                      ? "readback_failed"
                      : mergeBlocked
                        ? "merge_blocked"
                        : blocked
                          ? "merge_failed"
                          : "ambiguous_readback",
          );
          assert.strictEqual(
            result.failure.feedback,
            rewound
              ? undefined
              : scenario === "CI failed during review" ||
                  scenario === "CI timed out during review" ||
                  scenario === "CI failed during authorization" ||
                  scenario === "CI failed before scan" ||
                  scenario === "CI failed with approval pending"
                ? "ci_failed"
                : blocked
                  ? "changes_requested"
                  : undefined,
          );
        }
      }
    }),
  );

  const RUN_GATE = "gate:run-1:approve_pr:gate.approve_pr";
  const PM_SIGNOFF = "gate:run-1:pm_signoff:gate.pm_signoff";
  const SIGNOFF_THEN_APPROVE = {
    [PM_SIGNOFF]: { requiredRole: "pm", openedAtMs: 1_000 },
    [RUN_GATE]: { requiredRole: "gate_approver", openedAtMs: 3_000 },
  } as const;
  it.effect.each([
    [
      "a self-approved waiver",
      'waiver-v2:["run-1","c-1"]:cmd-w',
      { owner: "pm-1", requiredRole: null },
    ],
    [
      "another member's waiver",
      'waiver-v2:["run-1","c-1"]:cmd-x',
      { owner: "dev-2", requiredRole: null },
    ],
    ["a gate from another run", "gate:run-9:approve_pr:gate.approve_pr", {}],
    ["a gate card for another step", RUN_GATE, { stepId: "step:verify" }],
    ["a card with no gate role", RUN_GATE, { requiredRole: null }],
    ["the run's own gate", RUN_GATE, {}],
    ["the pm_signoff card before approve_pr", PM_SIGNOFF, {}, SIGNOFF_THEN_APPROVE],
    ["the approve_pr card after pm_signoff", RUN_GATE, {}, SIGNOFF_THEN_APPROVE],
    [
      "an approve_pr card from another run of the same request",
      "gate:run-2:approve_pr:gate.approve_pr",
      {},
      {
        ...SIGNOFF_THEN_APPROVE,
        "gate:run-2:approve_pr:gate.approve_pr": {
          requiredRole: "gate_approver",
          openedAtMs: 4_000,
        },
      },
    ],
    [
      "the only post-build gate, which needs pm",
      "gate:run-1:review:gate.review",
      {},
      { "gate:run-1:review:gate.review": { requiredRole: "pm", openedAtMs: 3_000 } },
    ],
    [
      "an earlier gate_approver gate of the same build",
      "gate:run-1:risk:gate.risk",
      {},
      {
        "gate:run-1:risk:gate.risk": { requiredRole: "gate_approver", openedAtMs: 1_000 },
        [RUN_GATE]: { requiredRole: "gate_approver", openedAtMs: 3_000 },
      },
    ],
  ] as const)(
    "takes only the run's own gate as the approval to open or merge a PR (%s)",
    ([label, decisionId, card, runGates]) => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
        decisionCard: card,
        ...(runGates ? { runGates } : {}),
      };
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        // An intake request: no PM chat, so no named release gate.
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make(decisionId),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        if (label === "the run's own gate" || label === "the approve_pr card after pm_signoff") {
          yield* delivery.deliverMergedPr(request);
          assert.deepStrictEqual([state.createCalls, state.mergeCalls], [1, 1]);
          return;
        }
        for (const attempt of [
          Effect.asVoid(delivery.openPr(request)),
          Effect.asVoid(delivery.deliverMergedPr(request)),
        ]) {
          const refused = yield* Effect.flip(attempt);
          assert.strictEqual(refused.reason, "eligibility_failed");
          assert.include(refused.message, "approval_not_release_gate");
          if (label === "a card with no gate role") {
            assert.include(refused.message, "Rebuild the change and approve the new build.");
          }
        }
        assert.deepStrictEqual(
          [state.pushCalls ?? 0, state.createCalls, state.mergeCalls],
          [0, 0, 0],
        );
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect.each([
    {
      label: "refuses web-only proof for a change to an iOS app whose folder is not set",
      config: { platform: "ios" },
      changedPath: "src/auth.ts",
      refusal: {
        reasons: ["candidate_report_mismatch", "mobile_not_checked:ios"],
        detail:
          "iOS was not checked: the iOS app's folder is not set for this project, so every change counts as touching it, and the request has no iOS checks. Set the build path in iOS verification settings, or add an iOS acceptance criterion, then verify again.",
      },
    },
    {
      label: "refuses while the iOS verifier awaits owner review, even with an iOS check",
      config: { platform: "ios" },
      changedPath: "src/auth.ts",
      binding: "review",
      criterionPlatform: "ios",
      refusal: {
        reasons: ["mobile_not_checked:ios"],
        detail: "iOS verification needs review by a project owner before this can be verified.",
      },
    },
    {
      label: "opens with a check on the iOS app the change touches",
      config: { platform: "ios" },
      changedPath: "src/auth.ts",
      criterionPlatform: "ios",
    },
    {
      label: "opens when the change leaves the bound iOS app alone",
      config: { platform: "ios", appPath: "apps/mobile/ios/build/App.app" },
      changedPath: "apps/web/index.html",
    },
    {
      label: "refuses when the bound iOS app's folder is not in the commit with that case",
      config: { platform: "ios", appPath: "Apps/Mobile/ios/build/App.app" },
      changedPath: "apps/web/index.html",
      refusal: {
        reasons: ["candidate_report_mismatch", "mobile_not_checked:ios"],
        detail:
          "iOS was not checked: the iOS app's folder Apps/Mobile/ was not found at this build's commit, so every change counts as touching it, and the request has no iOS checks. Fix the build path in iOS verification settings, or add an iOS acceptance criterion, then verify again.",
      },
    },
    {
      label: "opens when the owner turned the iOS verifier off",
      config: { platform: "ios" },
      changedPath: "src/auth.ts",
      binding: "off",
    },
  ] as const)("at the PR gate, mobile coverage $label", (testCase) => {
    const state: MockEnvState = {
      decisionApproved: true,
      verdictAccepted: true,
      executedCount: 1,
      artifactValid: true,
      remotePrs: [],
      createCalls: 0,
      mergeCalls: 0,
      failReadbackAmbiguous: false,
      ...("criterionPlatform" in testCase ? { criterionPlatform: testCase.criterionPlatform } : {}),
    };
    const binding = "binding" in testCase ? testCase.binding : "on";
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      yield* runFactoryPluginMigrations();
      // The gate reads the app's folder at the candidate head, so the build needs a real checkout.
      const workspacePath = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pr-gate-mobile-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: workspacePath, encoding: "utf8" });
      NodeFS.mkdirSync(NodePath.join(workspacePath, "apps/mobile/ios"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(workspacePath, "apps/mobile/ios/a"), "a\n");
      git("init", "-q");
      git("add", ".");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "head");
      git("tag", "head-sha-1");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_plugins (name, version, kind, capabilities_json,
        secret_names_json, config_schema_json, registered_at_ms)
        VALUES ('ios-simulator', '1.0.0', 'verifier', '[]', '[]', '{}', 1)`;
      yield* sql`INSERT INTO factory_plugin_project_bindings (project_id, plugin_name, enabled,
        requires_review, config_json, secret_bindings_json, updated_at_ms)
        VALUES ('proj-1', 'ios-simulator', ${binding === "on" ? 1 : 0},
          ${binding === "review" ? 1 : 0},
          ${JSON.stringify(testCase.config)}, '{}', 1)`;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      yield* ledger.createCorrelation({
        correlationId: "corr-pr-1",
        projectId: "proj-1",
        requestId: "req-pr-1",
        interpretedRunId: "run-1",
        intentRevision: 1,
        yoloEnabled: true,
        yoloBuilt: true,
        yeetBuilt: true,
      });
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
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
        workspacePath,
        buildId: "build-1",
        buildDigest: "d".repeat(64),
        changedPaths: [testCase.changedPath],
        sensitiveClearedBy: "yolo",
        sensitivePaths: [],
      });
      const request = {
        correlationId: "corr-pr-1",
        repo: "org/app",
        baseBranch: "main",
        title: "Update banner",
        summary: "Update banner",
        decisionId: SteeringDecisionId.make(RUN_GATE),
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: "head-sha-1",
        expectedBuildId: "build-1",
        expectedIntentRevision: FactoryIntentRevision.make(1),
        mergeMethod: "squash" as const,
      };
      if (!("refusal" in testCase)) {
        yield* delivery.openPr(request);
        assert.strictEqual(state.createCalls, 1);
        return;
      }
      for (const attempt of [
        Effect.asVoid(delivery.openPr(request)),
        Effect.asVoid(delivery.deliverMergedPr(request)),
      ]) {
        const refused = yield* Effect.flip(attempt);
        assert.strictEqual(refused.reason, "eligibility_failed");
        assert.deepStrictEqual(refused.blockingReasons, [...testCase.refusal.reasons]);
        assert.include(refused.message, testCase.refusal.detail);
      }
      assert.deepStrictEqual(
        [state.pushCalls ?? 0, state.createCalls, state.mergeCalls],
        [0, 0, 0],
      );
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect.each(["merge", "create", "unopened", "nothing"] as const)(
    "on a settled request, a parked %s is read back and recorded, with no new write",
    (parked) => {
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
        yield* collaborationMigration;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`ALTER TABLE factory_collab_shared ADD COLUMN settled_through INTEGER`;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make(RUN_GATE),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        if (parked === "create" || parked === "unopened") state.loseReply = "create";
        const opened = yield* Effect.exit(delivery.openPr(request));
        // The create never reached GitHub after all.
        if (parked === "unopened") state.remotePrs = [];
        if (parked === "merge") {
          state.loseReply = "merge";
          yield* Effect.exit(delivery.deliverMergedPr(request));
        }
        const before = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        if (parked === "nothing") assert.isTrue(opened._tag === "Success");
        else {
          assert.strictEqual(before.status, "remote_unknown_parked");
          assert.strictEqual(before.pendingDelivery, parked === "merge" ? "merge" : "create");
        }
        yield* sql`INSERT INTO factory_collab_shared(project,request,settled_through)
          VALUES ('proj-1','req-pr-1',5)`;
        // GitHub now shows what it did.
        delete state.staleRead;
        const writes = [state.pushCalls ?? 0, state.createCalls, state.mergeCalls];
        const attempt = Effect.exit(
          delivery.checkPr({ ...request, expectedPrNumber: before.prNumber }),
        );
        const check = yield* parked === "unopened" ? checkAfterEmptyList(state, attempt) : attempt;
        const after = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.deepStrictEqual([state.pushCalls ?? 0, state.createCalls, state.mergeCalls], writes);
        if (parked === "merge") {
          // Recorded with its merge commit, so it can still be rolled back.
          assert.strictEqual(after.status, "merged");
          assert.strictEqual(after.mergeCommitSha, "merge-sha-101");
        } else if (parked === "create") {
          assert.strictEqual(after.prNumber, 101);
          assert.isNull(after.pendingDelivery);
        } else if (parked === "unopened") {
          // A settled request refuses "open it again", so the reply must not say it.
          assert.isNull(after.pendingDelivery);
          assert.isTrue(check._tag === "Failure");
          assert.notInclude(String(check), "Open it again");
          assert.include(String(check), "reopen the request");
        } else {
          assert.isTrue(check._tag === "Failure");
          assert.include(String(check), GitHubPrDeliveryService.SETTLED_DELIVERY);
        }
        for (const write of [
          Effect.asVoid(delivery.openPr(request)),
          Effect.asVoid(delivery.deliverMergedPr(request)),
        ]) {
          yield* Effect.exit(write);
        }
        assert.deepStrictEqual([state.pushCalls ?? 0, state.createCalls, state.mergeCalls], writes);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  const DEPLOY_GATE = "gate:run-1:deploy:gate.deploy";
  it.effect.each([
    ["open", RUN_GATE, "waiting"],
    ["rejected", RUN_GATE, "waiting"],
    ["approved", RUN_GATE, "merges"],
    ["approved", DEPLOY_GATE, "merges"],
    ["superseded", RUN_GATE, "merges"],
    ["invalidated", RUN_GATE, "merges"],
    // Opened in the same millisecond as approve_pr, whichever way the ids sort.
    ["open", RUN_GATE, "waiting", 3_000],
    ["open", RUN_GATE, "waiting", 3_000, "gate:run-1:aaa:gate.aaa"],
  ] as const)(
    "a later release gate on the PR's head that is %s decides the merge (merging with %s)",
    ([later, mergeWith, outcome, openedAtMs = 5_000, laterId = DEPLOY_GATE]) => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
        runGates: { [RUN_GATE]: { requiredRole: "gate_approver", openedAtMs: 3_000 } },
      };
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
        const request = (decisionId: string) => ({
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make(decisionId),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        });
        // The PR opens under approve_pr; a later deploy gate then opens on the same head.
        assert.strictEqual((yield* delivery.openPr(request(RUN_GATE))).status, "pr_opened");
        state.runGates![laterId] = {
          requiredRole: "owner",
          openedAtMs,
          decided: later === "open" ? "open" : later === "rejected" ? "reject" : "approve",
          ...(later === "superseded" ? { decided: "open" as const, superseded: true } : {}),
          ...(later === "invalidated" ? { invalid: true } : {}),
        };
        if (outcome === "merges") {
          yield* delivery.deliverMergedPr(request(mergeWith));
          assert.deepStrictEqual([state.createCalls, state.mergeCalls], [1, 1]);
          return;
        }
        const refused = yield* Effect.flip(delivery.deliverMergedPr(request(mergeWith)));
        assert.include(
          refused.message,
          `Merging waits for the release decision ${laterId}, which is ${later === "open" ? "still open" : "not approved"}.`,
        );
        assert.deepStrictEqual([state.createCalls, state.mergeCalls], [1, 0]);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect.each(["open", "deliver"] as const)(
    "two concurrent %s attempts on one request open exactly one PR",
    (action) => {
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
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        const attempt =
          action === "open"
            ? Effect.asVoid(delivery.openPr(request))
            : Effect.asVoid(delivery.deliverMergedPr(request));
        // Both attempts read "no PR" before either creates one.
        const stages: string[] = [];
        state.atBoundary = (stage) =>
          Effect.suspend(() => {
            stages.push(stage);
            return stage === "lookup" ? Effect.yieldNow : Effect.void;
          });
        const results = yield* Effect.all([Effect.result(attempt), Effect.result(attempt)], {
          concurrency: 2,
        });
        assert.deepStrictEqual(stages.slice(0, 2), ["lookup", "lookup"], stages.join());
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.remotePrs.length, 1);
        assert.isAtMost(state.mergeCalls, 1);
        assert.isAtLeast(results.filter((r) => r._tag === "Success").length, 1);
        const saved = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(saved.prNumber, 101);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect(
    "a settled request keeps its PR: no review, merge refused in plain words, review on reopen",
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
        chatGate: true,
      };
      const roles = Layer.succeed(ProjectRolePort, {
        ...makeFakeProjectRoleStore().service,
        canAccessProject: () => Effect.succeed(true),
        canAccessRequest: () => Effect.succeed(true),
      });
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        yield* collaborationMigration;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`ALTER TABLE factory_collab_shared ADD COLUMN settled_through INTEGER`;
        const settle = (through: number | null) =>
          sql`INSERT INTO factory_collab_shared(project,request,settled_through)
            VALUES ('proj-1','req-pr-1',${through})
            ON CONFLICT(project,request) DO UPDATE SET settled_through=excluded.settled_through`;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          pmThreadId: "req-pr-1",
          pmActorId: "pm-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          repo: "org/app",
          baseBranch: "main",
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make("gate:run-1:review:release"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        assert.strictEqual((yield* delivery.openPr(request)).status, "pr_opened");
        yield* settle(5);
        // GitHub shows the PR closed, but the review of a settled request reads nothing.
        state.remotePrs[0] = { ...state.remotePrs[0]!, state: "closed" };
        const scan = yield* makePrReviewScan(() =>
          Effect.succeed({ repo: "org/app", baseBranch: "main" }),
        );
        yield* scan;
        const held = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(held.status, "pr_opened");
        assert.strictEqual(held.prNumber, 101);
        state.remotePrs[0] = { ...state.remotePrs[0]!, state: "open" };
        const refused = yield* Effect.flip(delivery.deliverMergedPr(request));
        assert.strictEqual(refused.message, GitHubPrDeliveryService.SETTLED_DELIVERY);
        assert.strictEqual(state.mergeCalls, 0);
        assert.strictEqual(state.createCalls, 1);
        // Reopen: the review picks the PR up again where it was.
        yield* settle(null);
        state.remotePrs[0] = { ...state.remotePrs[0]!, state: "closed" };
        yield* scan;
        const reviewed = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(reviewed.status, "pr_closed");
        assert.strictEqual(state.createCalls, 1);
      }).pipe(Effect.provide(Layer.mergeAll(makeTestLayer(state), roles)));
    },
  );

  it.effect(
    "a feature build's PR is opened and merged only while the feature gate allows it",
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
        chatGate: true,
      };
      const roles = Layer.succeed(ProjectRolePort, {
        ...makeFakeProjectRoleStore().service,
        canAccessProject: () => Effect.succeed(true),
        canAccessRequest: () => Effect.succeed(true),
      });
      let approval: FeatureApproval = {
        inFeature: true,
        approvable: false,
        reason: "prerequisite_changed",
        ticketId: "A",
        detail: "",
      };
      const asked: Array<{ requestId: string; runId: string; headSha: string }> = [];
      const gate = Layer.succeed(
        FeatureApprovalGate,
        FeatureApprovalGate.of({
          approvalBlocker: (build) => Effect.sync(() => (asked.push(build), approval)),
        }),
      );
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          pmThreadId: "req-pr-1",
          pmActorId: "pm-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          repo: "org/app",
          baseBranch: "main",
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make("gate:run-1:review:release"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        const refused = yield* Effect.flip(delivery.openPr(request));
        assert.include(refused.blockingReasons ?? [], "feature_prerequisite_changed:A");
        assert.include(
          refused.message,
          "Ticket A, which this build depends on, changed after it was built, so its pull request cannot be opened or merged. Deliver the rebuilt version instead.",
        );
        assert.strictEqual(state.createCalls, 0);
        assert.deepInclude(asked, { requestId: "req-pr-1", runId: "run-1", headSha: "head-sha-1" });

        approval = { inFeature: true, approvable: true };
        assert.strictEqual((yield* delivery.openPr(request)).status, "pr_opened");

        // The combined build went stale after the PR opened: nothing merges.
        approval = {
          inFeature: true,
          approvable: false,
          reason: "integration_unverified",
          ticketId: null,
          detail: "",
        };
        const held = yield* Effect.flip(delivery.deliverMergedPr(request));
        assert.include(held.blockingReasons ?? [], "feature_integration_unverified");
        assert.include(
          held.message,
          "The feature's combined build has not passed its checks, so its pull request cannot be opened or merged yet.",
        );
        assert.strictEqual(state.mergeCalls, 0);
      }).pipe(Effect.provide(Layer.mergeAll(makeTestLayer(state), roles, gate)));
    },
  );

  it.effect.each(["the feature gate turns it down", "an iOS check becomes required"] as const)(
    "a merge GitHub already took is recorded even after %s",
    (refusal) => {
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
      let approval: FeatureApproval = { inFeature: true, approvable: true };
      const gate = Layer.succeed(
        FeatureApprovalGate,
        FeatureApprovalGate.of({ approvalBlocker: () => Effect.sync(() => approval) }),
      );
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        yield* runFactoryPluginMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make(RUN_GATE),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        yield* delivery.openPr(request);
        state.loseReply = "merge";
        yield* Effect.exit(delivery.deliverMergedPr(request));
        const before = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(before.status, "remote_unknown_parked");
        if (refusal === "an iOS check becomes required") {
          // The project binds an iOS verifier after GitHub merged, before Factory read the merge back.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO factory_plugins (name, version, kind, capabilities_json,
            secret_names_json, config_schema_json, registered_at_ms)
            VALUES ('ios-simulator', '1.0.0', 'verifier', '[]', '[]', '{}', 1)`;
          yield* sql`INSERT INTO factory_plugin_project_bindings (project_id, plugin_name, enabled,
            config_json, secret_bindings_json, updated_at_ms)
            VALUES ('proj-1', 'ios-simulator', 1, '{"platform":"ios"}', '{}', 1)`;
        } else {
          // A prerequisite is rebuilt after GitHub merged, before Factory read the merge back.
          approval = {
            inFeature: true,
            approvable: false,
            reason: "prerequisite_changed",
            ticketId: "A",
            detail: "",
          };
        }
        delete state.staleRead;
        const writes = [state.pushCalls ?? 0, state.createCalls, state.mergeCalls];
        yield* Effect.exit(delivery.checkPr({ ...request, expectedPrNumber: before.prNumber }));
        const after = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        // Recorded with its merge commit, so it can still be rolled back.
        assert.strictEqual(after.status, "merged");
        assert.strictEqual(after.mergeCommitSha, "merge-sha-101");
        // No new write goes past the refusal.
        for (const write of [
          Effect.asVoid(delivery.openPr(request)),
          Effect.asVoid(delivery.deliverMergedPr(request)),
        ]) {
          yield* Effect.exit(write);
        }
        assert.deepStrictEqual([state.pushCalls ?? 0, state.createCalls, state.mergeCalls], writes);
      }).pipe(Effect.provide(Layer.mergeAll(makeTestLayer(state), gate)));
    },
  );

  it.effect.each([
    ["loosens a baseline", "`src/banner.test.ts` adds a skipped test"],
    [
      "was recorded before baselines were checked",
      "Factory recorded this candidate before it checked baselines.",
    ],
  ] as const)("opens a PR that %s but leaves its merge to a person", ([, expectedLine]) => {
    const legacy = expectedLine.startsWith("Factory recorded");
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
      yield* runFactoryPluginMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      yield* ledger.createCorrelation({
        correlationId: "corr-pr-1",
        projectId: "proj-1",
        requestId: "req-pr-1",
        interpretedRunId: "run-1",
        intentRevision: 1,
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
        changedPaths: ["src/banner.test.ts"],
        baselineFindings: legacy
          ? []
          : [{ kind: "skip_added", path: "src/banner.test.ts", detail: "adds a skipped test" }],
      });
      if (legacy) {
        const sql = yield* SqlClient.SqlClient;
        // Stands in for a row recorded before migration 29 added the column.
        yield* sql`DROP TRIGGER factory_candidate_manifests_no_update`;
        yield* sql`UPDATE factory_candidate_manifests SET baseline_findings_json = NULL`;
      }
      const request = {
        correlationId: "corr-pr-1",
        repo: "org/app",
        baseBranch: "main",
        title: "Update banner",
        summary: "Update banner",
        decisionId: SteeringDecisionId.make(RUN_GATE),
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: "head-sha-1",
        expectedBuildId: "build-1",
        expectedIntentRevision: FactoryIntentRevision.make(1),
        mergeMethod: "squash" as const,
      };
      const eligibility = yield* delivery.verifyDeliveryEligibility(request);
      assert.isFalse(eligibility.eligible);
      assert.deepStrictEqual(eligibility.blockingReasons, ["needs_person_to_merge"]);

      yield* delivery.openPr(request);
      assert.strictEqual(state.createCalls, 1);
      assert.include(state.remotePrs[0]!.body, "## Needs a person to merge");
      assert.include(state.remotePrs[0]!.body, expectedLine);

      const refused = yield* Effect.flip(delivery.deliverMergedPr(request));
      assert.strictEqual(refused.reason, "eligibility_failed");
      assert.include(refused.message, "A person must review and merge it on GitHub");
      assert.strictEqual(state.mergeCalls, 0);
      const after = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
      assert.strictEqual(after.status, "pr_blocked");
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect.each([
    ["live", "dispatched", false],
    ["retired", "superseded", true],
  ] as const)(
    "without the feature gate, a PM request whose feature is %s gets a PR only when ordinary",
    ([, status, opens]) => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
        chatGate: true,
      };
      const roles = Layer.succeed(ProjectRolePort, {
        ...makeFakeProjectRoleStore().service,
        canAccessProject: () => Effect.succeed(true),
        canAccessRequest: () => Effect.succeed(true),
      });
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        yield* runFactoryFeatureMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO factory_feature_children (
            child_key, feature_id, project_id, ticket_id, revision, ordinal, request_id,
            workflow_name, ticket_digest, depends_on_json, content_json, status, run_id,
            created_at_ms, updated_at_ms, parent_request_id
          ) VALUES (
            'child-a', 'feat-1', 'proj-1', 'A', 1, 0, 'freq:child-a', 'intake',
            ${"0".repeat(64)}, '[]', '{}', ${status}, 'frun:a', 0, 0, 'req-pr-1'
          )
        `;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          pmThreadId: "req-pr-1",
          pmActorId: "pm-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          repo: "org/app",
          baseBranch: "main",
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make("gate:run-1:review:release"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        if (opens) {
          assert.strictEqual((yield* delivery.openPr(request)).status, "pr_opened");
          return;
        }
        const refused = yield* Effect.flip(delivery.openPr(request));
        assert.include(refused.blockingReasons ?? [], "feature_check_unavailable");
        assert.include(
          refused.message,
          "This build is part of a feature whose checks are not available here, so its pull request cannot be opened or merged yet.",
        );
        assert.strictEqual(state.createCalls, 0);
      }).pipe(Effect.provide(Layer.mergeAll(makeTestLayer(state), roles)));
    },
  );

  it.effect.each(["force-pushed", "closed"] as const)(
    "the background review records a PR GitHub %s after it opened, and nothing merges",
    (change) => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
        chatGate: true,
      };
      const roles = Layer.succeed(ProjectRolePort, {
        ...makeFakeProjectRoleStore().service,
        canAccessProject: () => Effect.succeed(true),
        canAccessRequest: () => Effect.succeed(true),
      });
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          pmThreadId: "req-pr-1",
          pmActorId: "pm-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          repo: "org/app",
          baseBranch: "main",
          yoloEnabled: true,
          yoloBuilt: true,
          yeetBuilt: true,
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Update banner",
          decisionId: SteeringDecisionId.make("gate:run-1:review:release"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        assert.strictEqual((yield* delivery.openPr(request)).status, "pr_opened");
        // Someone outside Factory acts on the PR between scans.
        state.remotePrs[0] =
          change === "closed"
            ? { ...state.remotePrs[0]!, state: "closed" }
            : { ...state.remotePrs[0]!, headSha: "pushed-on-github" };
        const scan = yield* makePrReviewScan(() =>
          Effect.succeed({ repo: "org/app", baseBranch: "main" }),
        );
        yield* scan;
        const seen = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        // A new head carries neither this build's proof nor its approval, so nothing can merge it.
        assert.strictEqual(
          seen.status,
          change === "closed" ? "pr_closed" : "remote_unknown_parked",
        );
        assert.strictEqual(seen.prHeadSha, "head-sha-1");
        const refused = yield* Effect.flip(delivery.deliverMergedPr(request));
        assert.include(
          refused.message,
          change === "closed"
            ? "PR #101 for this build is closed on GitHub. Reopen it before retrying delivery"
            : "PR identity, branch or head changed",
        );
        assert.strictEqual(state.mergeCalls, 0);
      }).pipe(Effect.provide(Layer.mergeAll(makeTestLayer(state), roles)));
    },
  );

  it.effect.each([
    "confirmed",
    "one parent",
    "changed head",
    "changed base",
    "wrong PR",
    "different repository",
    "changed commit",
  ] as const)("recovers a lost merge reply only with both reviewed parents (%s)", (scenario) =>
    Effect.gen(function* () {
      const base = "a".repeat(40);
      const head = "b".repeat(40);
      const oid = "c".repeat(40);
      const tree = "d".repeat(40);
      const pr = {
        number: 42,
        url: "https://github.com/org/app/pull/42",
        body: "<!--request-->",
        state: "MERGED",
        baseRefName: "main",
        headRefName: "factory/work",
        headRefOid: head,
        isCrossRepository: false,
        mergeCommit: { oid },
      };
      const transport = makeLiveGitHubPrTransport((binary, args) =>
        Effect.sync(() => {
          assert.strictEqual(binary, "gh");
          if (args[1] === "list") return { stdout: JSON.stringify([pr]), stderr: "" };
          assert.includeMembers(
            [...args],
            ["api", "graphql", "number=42", "owner=org", "name=app"],
          );
          const nodes = [{ oid: scenario === "changed base" ? head : base }];
          if (scenario !== "one parent")
            nodes.push({ oid: scenario === "changed head" ? base : head });
          const pullRequest = {
            ...pr,
            number: scenario === "wrong PR" ? 777 : pr.number,
            url:
              scenario === "different repository"
                ? "https://github.com/other/app/pull/42"
                : scenario === "confirmed"
                  ? "https://github.com/Org/App/pull/42"
                  : pr.url,
            mergeCommit: {
              oid: scenario === "changed commit" ? head : oid,
              tree: { oid: tree },
              parents: { nodes },
            },
          };
          return { stdout: JSON.stringify({ data: { repository: { pullRequest } } }), stderr: "" };
        }),
      );
      const read = transport.findPullRequests({
        repo: "github.com/org/app",
        baseBranch: pr.baseRefName,
        headBranch: pr.headRefName,
        requestMarker: pr.body,
        expectedMergeBaseSha: base,
      });
      if (scenario !== "confirmed") {
        assert.strictEqual((yield* Effect.flip(read)).reason, "ambiguous_readback");
        return;
      }
      const [landed] = yield* read;
      assert.strictEqual(landed?.mergeMethod, "merge");
      assert.strictEqual(landed?.landedBaseSha, base);
      assert.strictEqual(landed?.landedTreeSha, tree);
    }),
  );

  it.effect.each([
    "lost reply",
    "base moved",
    "unrelated commit",
    "rebased",
    "rebased after base moved",
    "not on base",
    "no workspace",
  ] as const)("confirms a squash landing from GitHub and the resulting tree (%s)", (scenario) =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-squash-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const git = (cwd: string, ...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "user.name=Factory Test",
            "-c",
            "user.email=test@factory.local",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
            ...args,
          ],
          { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ).trim();
      const write = (root: string, file: string, text: string) =>
        NodeFS.writeFileSync(NodePath.join(root, file), text);
      const origin = NodePath.join(dir, "origin.git");
      const workspace = NodePath.join(dir, "workspace");
      const landing = NodePath.join(dir, "landing");
      git(dir, "init", "--bare", "-b", "main", origin);
      git(dir, "init", "-b", "main", workspace);
      write(workspace, "a.txt", "one\ntwo\nthree\nfour\nfive\n");
      git(workspace, "add", ".");
      git(workspace, "commit", "-m", "base");
      const pendingBase = git(workspace, "rev-parse", "HEAD");
      git(workspace, "remote", "add", "origin", origin);
      git(workspace, "push", "-q", "origin", "main");
      git(workspace, "checkout", "-q", "-b", "factory/work");
      write(workspace, "a.txt", "one\nfeature\nthree\nfour\nfive\n");
      git(workspace, "commit", "-qam", "first PR commit");
      const firstCommit = git(workspace, "rev-parse", "HEAD");
      write(workspace, "a.txt", "one\nfeature\nthree\nfour\nsecond\n");
      git(workspace, "commit", "-qam", "second PR commit");
      const head = git(workspace, "rev-parse", "HEAD");
      git(workspace, "push", "-q", "origin", "factory/work");
      git(dir, "clone", "-q", origin, landing);
      if (scenario === "base moved" || scenario === "rebased after base moved") {
        write(landing, "c.txt", "unrelated\n");
        git(landing, "add", ".");
        git(landing, "commit", "-qm", "unrelated change on main");
      }
      if (scenario === "not on base") git(landing, "checkout", "-q", "-b", "side");
      if (scenario === "unrelated commit") {
        write(landing, "c.txt", "someone else\n");
        git(landing, "add", ".");
        git(landing, "commit", "-qm", "someone else's push");
      } else if (scenario === "rebased" || scenario === "rebased after base moved") {
        git(landing, "cherry-pick", firstCommit, head);
      } else {
        git(landing, "merge", "-q", "--squash", "origin/factory/work");
        git(landing, "commit", "-qm", "Squash PR #42");
      }
      const landed = git(landing, "rev-parse", "HEAD");
      git(landing, "push", "-q", "origin", scenario === "not on base" ? "side" : "main");
      const [tree, ...parents] = git(landing, "show", "-s", "--format=%T %P", landed).split(" ");
      const pr = {
        number: 42,
        url: "https://github.com/org/app/pull/42",
        body: "<!--request-->",
        state: "MERGED",
        baseRefName: "main",
        headRefName: "factory/work",
        headRefOid: head,
        isCrossRepository: false,
        mergeCommit: { oid: landed },
      };
      const transport = makeLiveGitHubPrTransport((binary, args, cwd) =>
        binary === "git"
          ? Effect.try({
              try: () => ({ stdout: git(cwd ?? dir, ...args), stderr: "" }),
              catch: (cause) => ({ message: String(cause), stderr: String(cause) }),
            })
          : Effect.sync(() => {
              if (args[1] === "list") return { stdout: JSON.stringify([pr]), stderr: "" };
              const pullRequest = {
                ...pr,
                mergeCommit: {
                  oid: landed,
                  tree: { oid: tree },
                  parents: { nodes: parents.map((oid) => ({ oid })) },
                },
              };
              return {
                stdout: JSON.stringify({ data: { repository: { pullRequest } } }),
                stderr: "",
              };
            }),
      );
      const read = transport.findPullRequests({
        repo: "github.com/org/app",
        baseBranch: "main",
        headBranch: "factory/work",
        requestMarker: pr.body,
        expectedMergeBaseSha: pendingBase,
        expectedMergeMethod: "squash",
        ...(scenario === "no workspace" ? {} : { workspacePath: workspace }),
      });
      if (scenario !== "lost reply" && scenario !== "base moved") {
        assert.strictEqual((yield* Effect.flip(read)).reason, "ambiguous_readback");
        return;
      }
      const [receipt] = yield* read;
      assert.strictEqual(receipt?.mergeCommitSha, landed);
      assert.strictEqual(receipt?.mergeMethod, "squash");
      assert.strictEqual(receipt?.landedBaseSha, parents[0]);
      assert.strictEqual(receipt?.landedTreeSha, tree);
      assert.strictEqual(receipt?.landedAfterBaseSha, pendingBase);
      if (scenario === "base moved") assert.notStrictEqual(parents[0], pendingBase);
    }),
  );

  it.effect.each([
    "retargeted",
    "unknown",
    "malformed",
    "short merge",
    "merge commit on open PR",
    "merge commit on closed PR",
    "different receipt",
    "missing receipt",
    "open",
    "closed",
    "created",
  ] as const)("rejects ambiguous GitHub PR lookup or creation (%s)", (scenario) =>
    Effect.gen(function* () {
      const target = { repo: "github.com/org/app", baseBranch: "main", headBranch: "factory/work" };
      const url = "https://github.com/org/app/pull/42";
      const requestMarker = "<!--request-->";
      const transport = makeLiveGitHubPrTransport((binary, args) =>
        Effect.sync(() => {
          assert.strictEqual(binary, "gh");
          if (args[1] === "create")
            return { stdout: scenario === "missing receipt" ? "" : url, stderr: "" };
          const row = {
            number: scenario === "different receipt" ? 43 : 42,
            url: scenario === "different receipt" ? "https://github.com/org/app/pull/43" : url,
            isCrossRepository: false,
            headRefOid: "a".repeat(40),
            headRefName: target.headBranch,
            baseRefName: scenario === "retargeted" ? "release" : target.baseBranch,
            body: requestMarker,
            state:
              scenario === "unknown"
                ? "OTHER"
                : scenario === "malformed"
                  ? 1
                  : scenario === "short merge"
                    ? "MERGED"
                    : scenario === "closed" || scenario === "merge commit on closed PR"
                      ? "CLOSED"
                      : "OPEN",
            mergeCommit:
              scenario === "short merge"
                ? { oid: "abc" }
                : scenario.startsWith("merge commit on")
                  ? { oid: "b".repeat(40) }
                  : null,
          };
          const filtered = args.includes("--base") && row.baseRefName !== target.baseBranch;
          return {
            stdout: JSON.stringify(args[1] === "list" ? (filtered ? [] : [row]) : row),
            stderr: "",
          };
        }),
      );
      const creating = scenario.endsWith("receipt") || scenario === "created";
      const effect = creating
        ? transport
            .createPullRequest({ ...target, title: "Delivery", body: requestMarker })
            .pipe(Effect.map((row) => [row]))
        : transport.findPullRequests({ ...target, requestMarker });
      if (scenario === "open" || scenario === "closed" || scenario === "created") {
        const [read] = yield* effect;
        assert.strictEqual(read?.prNumber, 42);
        assert.strictEqual(read?.state, scenario === "closed" ? "closed" : "open");
      } else {
        assert.strictEqual((yield* Effect.flip(effect)).reason, "ambiguous_readback");
      }
    }),
  );

  it("matches the effective push URL including host and rejects multiple targets", () => {
    const matches = GitHubPrDeliveryService.matchesFactoryPushTarget;
    assert.isTrue(matches("Org/App", "git@github.com:org/app.git\n", "github.com"));
    assert.isTrue(
      matches("example.test/org/app", "https://example.test/org/app.git", "github.com"),
    );
    assert.isTrue(matches("org/app", "ssh://git@example.test/org/app.git", "example.test"));
    assert.isFalse(matches("org/app", "https://example.test/org/app.git", "github.com"));
    assert.isFalse(matches("org/app", "https://github.com/other/app.git", "github.com"));
    assert.isFalse(
      matches("org/app", "git@github.com:org/app.git\ngit@github.com:other/app.git", "github.com"),
    );
    assert.isFalse(matches("org/app", "/tmp/local", "github.com"));
  });

  it("requires reviewed green CI for the exact live head and base before merging", () => {
    const expected = {
      expectedBaseBranch: "main",
      expectedHeadBranch: "factory/work",
      expectedHeadSha: "verified",
      requestMarker: "<!--request-->",
    };
    const success = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
    const snapshot = {
      state: "OPEN",
      isDraft: false,
      isCrossRepository: false,
      headRefOid: expected.expectedHeadSha,
      headRefName: expected.expectedHeadBranch,
      baseRefName: expected.expectedBaseBranch,
      body: expected.requestMarker,
      reviewDecision: "APPROVED",
      reviews: [{ state: "APPROVED", commit: { oid: expected.expectedHeadSha } }],
      mergeStateStatus: "CLEAN",
      statusCheckRollup: [success],
    };
    assert.isNull(GitHubPrDeliveryService.gitHubMergeHold(snapshot, expected));
    for (const patch of [
      { isCrossRepository: true },
      { isCrossRepository: undefined },
      { reviewDecision: "CHANGES_REQUESTED" },
      { reviewDecision: null },
      { reviews: undefined },
      { reviews: [{ state: "APPROVED", commit: { oid: "old-head" } }] },
      {
        reviews: [
          { state: "APPROVED", commit: null },
          { state: "COMMENTED", commit: { oid: expected.expectedHeadSha } },
        ],
      },
      { baseRefName: "other" },
      { headRefOid: "unreviewed" },
      { statusCheckRollup: [success, { ...success, conclusion: "FAILURE" }] },
      { statusCheckRollup: [{ ...success, status: "IN_PROGRESS" }] },
      { statusCheckRollup: [] },
      { mergeStateStatus: "BLOCKED" },
    ]) {
      assert.isString(
        GitHubPrDeliveryService.gitHubMergeHold({ ...snapshot, ...patch }, expected)?.message,
      );
    }
  });

  it("holds a merge until the head has every approval required when the PR opened", () => {
    const expected = {
      expectedBaseBranch: "main",
      expectedHeadBranch: "factory/work",
      expectedHeadSha: "verified",
      requestMarker: "<!--request-->",
      requiredApprovals: 2,
    };
    const approval = (login: string, oid = expected.expectedHeadSha) => ({
      state: "APPROVED",
      author: { login },
      commit: { oid },
    });
    const success = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
    const hold = (
      reviews: unknown[],
      withdrawals: Parameters<typeof GitHubPrDeliveryService.gitHubMergeHold>[2] = [],
    ) =>
      GitHubPrDeliveryService.gitHubMergeHold(
        {
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: expected.expectedHeadSha,
          headRefName: expected.expectedHeadBranch,
          baseRefName: expected.expectedBaseBranch,
          body: expected.requestMarker,
          reviewDecision: "APPROVED",
          reviews,
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [success],
        },
        expected,
        withdrawals,
      );
    assert.isNull(hold([approval("ann"), approval("bob")]));
    for (const [reviews, withdrawals] of [
      [[approval("ann")], []],
      [[approval("ann"), approval("ANN")], []],
      [[approval("ann"), approval("bob", "old-head")], []],
      [[approval("ann"), { state: "APPROVED", commit: { oid: expected.expectedHeadSha } }], []],
      [[approval("ann"), approval("bob")], [{ login: "bob", requestsChanges: false }]],
    ] as const) {
      assert.strictEqual(hold([...reviews], [...withdrawals])?.reason, "pr_pending_review");
    }
  });

  it.effect.each([
    [
      "classic and ruleset",
      "2",
      '[{"type":"pull_request","parameters":{"required_approving_review_count":1}}]',
      { status: "known", approvals: 2 },
    ],
    [
      "ruleset only",
      { fail: "Branch not protected (HTTP 404)" },
      '[{"type":"pull_request","parameters":{"required_approving_review_count":3}}]',
      { status: "known", approvals: 3 },
    ],
    ["no rules", { fail: "Branch not protected (HTTP 404)" }, "[]", { status: "unprotected" }],
    [
      "reviews not required",
      { fail: "Required pull request reviews not enabled (HTTP 404)" },
      '[{"type":"deletion"}]',
      { status: "unprotected" },
    ],
    [
      "protection hidden",
      { fail: "Resource not accessible by integration (HTTP 403)" },
      "[]",
      { status: "unreadable" },
    ],
    // GitHub answers a caller without admin access with a bare 404.
    [
      "protection hidden as not found",
      { fail: "Not Found (HTTP 404)" },
      '[{"type":"pull_request","parameters":{"required_approving_review_count":1}}]',
      { status: "unreadable" },
    ],
    ["rulesets hidden", "2", { fail: "Forbidden (HTTP 403)" }, { status: "unreadable" }],
    ["rulesets not found", "2", { fail: "Not Found (HTTP 404)" }, { status: "unreadable" }],
    ["unreadable reply", "two", "[]", { status: "unreadable" }],
  ] as const)(
    "reads the approvals a branch requires from its protection and rulesets (%s)",
    ([, classic, rules, expected]) =>
      Effect.gen(function* () {
        const calls: string[][] = [];
        const reply = (
          answer: string | { readonly fail: string },
          body: (value: string) => string,
        ) =>
          typeof answer === "string"
            ? Effect.succeed({ stdout: body(answer), stderr: "" })
            : Effect.fail({ message: "gh failed", stderr: `gh: ${answer.fail}` });
        const transport = makeLiveGitHubPrTransport((_binary, args) => {
          calls.push([...args]);
          return args.some((arg) => arg.endsWith("/protection/required_pull_request_reviews"))
            ? reply(classic, (count) => `{"required_approving_review_count":${count}}`)
            : reply(rules, (body) => body);
        });
        const read = transport.readReviewRequirement;
        assert.isDefined(read);
        assert.deepStrictEqual(
          yield* read!({ repo: "example.test/org/app", baseBranch: "release/1" }),
          expected,
        );
        assert.deepStrictEqual(
          calls.map((args) => args.slice(0, 4)),
          [
            [
              "api",
              "repos/org/app/branches/release%2F1/protection/required_pull_request_reviews",
              "--hostname",
              "example.test",
            ],
            ["api", "repos/org/app/rules/branches/release%2F1", "--hostname", "example.test"],
          ],
        );
      }),
  );

  it.each([
    ["read", "spawn gh ENOENT", "tool"],
    ["read", "To get started with GitHub CLI, please run: gh auth login", "login"],
    ["push", "remote: Write access to repository not granted.", "push"],
    ["push", "[rejected] main (stale info)", "branch"],
    ["create", "GraphQL: Resource not accessible by integration (createPullRequest)", "create"],
  ] as const)("classifies %s diagnostics for %s", (source, line, kind) => {
    const issue = githubProblem(line + " private suffix", source)?.githubIssue;
    assert.strictEqual(issue?.kind, kind);
    assert.notInclude(issue?.detail ?? "", "private suffix");
  });
  it("limits pending GitHub names and ignores completed checks", () => {
    const names = pendingGitHubNames({
      statusCheckRollup: [
        { __typename: "CheckRun", name: "done", status: "COMPLETED" },
        { __typename: "StatusContext", state: "PENDING", context: "lint" },
        { __typename: "CheckRun", status: "QUEUED", name: "x".repeat(120) },
      ],
      reviewRequests: [
        { slug: "team" },
        ...Array.from({ length: 10 }, (_, i) => ({ login: "user-" + i })),
      ],
    });
    assert.deepStrictEqual(names.checks, ["lint", "x".repeat(80)]);
    assert.strictEqual(names.reviewers.length, 6);
    assert.strictEqual(names.reviewers[0], "team");
  });

  it.effect.each([
    [
      "validation",
      "pull request create failed: GraphQL: Base ref must be a branch (createPullRequest)",
      "create_failed",
    ],
    [
      "forbidden",
      "HTTP 403: Resource not accessible by integration (https://api.github.com/graphql)",
      "create_failed",
    ],
    [
      "server error",
      "HTTP 502: Bad Gateway (https://api.github.com/graphql)",
      "ambiguous_readback",
    ],
    [
      "timeout",
      "GraphQL: Something went wrong while executing your query. This may be the result of a timeout",
      "ambiguous_readback",
    ],
    ["rate limit", "HTTP 429: Too Many Requests", "ambiguous_readback"],
    ["secondary limit", "HTTP 403: secondary rate limit", "ambiguous_readback"],
    [
      "unknown mutation result",
      "GraphQL: internal error (createPullRequest)",
      "ambiguous_readback",
    ],
    ["no connection", "error connecting to api.github.com", "ambiguous_readback"],
  ] as const)("tells a refused PR create from an unanswered one (%s)", ([, stderr, reason]) =>
    Effect.gen(function* () {
      const transport = makeLiveGitHubPrTransport(() =>
        Effect.fail({ message: "gh failed", stderr }),
      );
      const error = yield* Effect.flip(
        transport.createPullRequest({
          repo: "org/app",
          baseBranch: "main",
          headBranch: "factory/work",
          title: "Update banner",
          body: "<!--request-->",
        }),
      );
      assert.strictEqual(error.reason, reason);
      assert.include(error.message, stderr);
    }),
  );

  it.effect.each([
    ["open and idle", {}, "idle"],
    ["queued", { mergeQueueEntry: { state: "QUEUED" } }, "PR #42 is in the merge queue."],
    [
      "auto-merge",
      { autoMergeRequest: { enabledAt: "2026-12-12T00:00:00Z" } },
      "PR #42 is set to merge automatically.",
    ],
    ["merged", { state: "MERGED", mergeCommit: { oid: "b".repeat(40) } }, "PR #42 is merged."],
    ["closed", { state: "CLOSED" }, "PR #42 is closed."],
    [
      "moved head",
      { headRefOid: "b".repeat(40) },
      "PR #42 no longer matches the recorded branch and head.",
    ],
    [
      "retargeted",
      { baseRefName: "release" },
      "PR #42 no longer matches the recorded branch and head.",
    ],
    [
      "other PR",
      { url: "https://github.com/org/other/pull/42" },
      "PR #42 no longer matches the recorded branch and head.",
    ],
    ["errors", { errors: [{ message: "Field 'mergeQueueEntry' doesn't exist" }] }, "error"],
    ["unreadable", "error", "error"],
  ] as const)("reads whether GitHub can still land a PR (%s)", ([, change, expected]) =>
    Effect.gen(function* () {
      const calls: string[][] = [];
      const pr = {
        url: "https://github.com/org/app/pull/42",
        state: "OPEN",
        headRefOid: "a".repeat(40),
        headRefName: "factory/work",
        baseRefName: "main",
        body: "<!--request-->",
        mergeCommit: null,
        mergeQueueEntry: null,
        autoMergeRequest: null,
      };
      const transport = makeLiveGitHubPrTransport((_binary, args) => {
        calls.push([...args]);
        if (change === "error")
          return Effect.fail({ message: "gh failed", stderr: "gh: Server Error (HTTP 502)" });
        const { errors, ...fields } = { errors: undefined, ...change };
        return Effect.succeed({
          stdout: JSON.stringify({
            ...(errors ? { errors } : {}),
            data: { repository: { pullRequest: { ...pr, ...fields } } },
          }),
          stderr: "",
        });
      });
      const read = transport.readMergeActivity;
      assert.isDefined(read);
      const result = yield* read!({
        repo: "org/app",
        prNumber: 42,
        expectedHeadSha: "a".repeat(40),
        expectedBaseBranch: "main",
        expectedHeadBranch: "factory/work",
        requestMarker: "<!--request-->",
      }).pipe(Effect.result);
      if (expected === "error") assert.strictEqual(result._tag, "Failure");
      else
        assert.deepStrictEqual(
          result._tag === "Success" ? result.success : result.failure,
          expected === "idle" ? { status: "idle" } : { status: "active", detail: expected },
        );
      assert.includeMembers(calls[0]!, [
        "api",
        "graphql",
        "--hostname",
        "github.com",
        "owner=org",
        "name=app",
        "number=42",
      ]);
      assert.include(calls[0]!.join(" "), "mergeQueueEntry");
      assert.include(calls[0]!.join(" "), "autoMergeRequest");
    }),
  );

  it.effect.each([
    "unchanged",
    "loosened",
    "unreadable at merge",
    "unreadable at open",
    "unprotected at open",
    "read failure at open",
    "recorded before requirements",
    "protection removed",
    "unrequired rule removed",
    "proof lost during the rule read",
  ] as const)("keeps the review requirement recorded when the PR opened (%s)", (scenario) => {
    const known = (approvals: number) => ({ status: "known" as const, approvals });
    const atOpen =
      scenario === "unreadable at open"
        ? ({ status: "unreadable" } as const)
        : scenario === "unprotected at open"
          ? ({ status: "unprotected" } as const)
          : scenario === "read failure at open"
            ? ("error" as const)
            : scenario === "unrequired rule removed"
              ? known(0)
              : known(2);
    const atMerge =
      scenario === "loosened"
        ? known(1)
        : scenario === "unreadable at merge"
          ? ({ status: "unreadable" } as const)
          : scenario === "protection removed" || scenario === "unrequired rule removed"
            ? ({ status: "unprotected" } as const)
            : known(2);
    const refused =
      scenario === "loosened" ||
      scenario === "unreadable at merge" ||
      scenario === "protection removed";
    const state: MockEnvState = {
      decisionApproved: true,
      verdictAccepted: true,
      executedCount: 1,
      artifactValid: true,
      remotePrs: [],
      createCalls: 0,
      mergeCalls: 0,
      failReadbackAmbiguous: false,
      reviewRequirements: [atOpen, atMerge],
      mergeApprovals: [],
      mergeBases: [],
    };
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      const sql = yield* SqlClient.SqlClient;
      const correlationId = "corr-reviewers";
      yield* ledger.createCorrelation({
        correlationId,
        projectId: "proj-1",
        requestId: "req-pr-1",
        intentRevision: 1,
        pmActorId: "pm-1",
      });
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        candidateId: "candidate-reviewers",
        correlationId,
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
        branchName: "factory/reviewers",
        workspacePath: "/tmp/wt",
        buildId: "build-1",
        buildDigest: "1".repeat(64),
        changedPaths: ["src/banner.ts"],
      });
      const request = {
        correlationId,
        repo: "org/app",
        baseBranch: "main",
        title: "Update banner",
        summary: "Reviewed change",
        decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: "head-sha-1",
        expectedBuildId: "build-1",
        expectedIntentRevision: FactoryIntentRevision.make(1),
      };
      const read = () =>
        ledger.getCorrelationById(correlationId).pipe(Effect.map(Option.getOrThrow));
      assert.strictEqual((yield* service.openPr(request)).status, "pr_opened");
      assert.deepStrictEqual(
        (yield* read()).reviewRequirement,
        atOpen === "error" ? { status: "unreadable" } : atOpen,
      );
      if (scenario === "recorded before requirements") {
        yield* sql`UPDATE factory_execution_correlations
          SET required_approvals = NULL, review_requirement = NULL
          WHERE correlation_id = ${correlationId}`;
        state.reviewRequirements = [known(1)];
        assert.isUndefined((yield* read()).reviewRequirement);
      }
      if (scenario === "proof lost during the rule read") {
        // The final proof check must come after the last slow read before the merge.
        state.onRequirementRead = (reads) => {
          if (reads === 2) state.artifactValid = false;
        };
        const error = yield* Effect.flip(service.deliverMergedPr(request));
        assert.match(error.message, /missing or changed/);
        assert.strictEqual(state.mergeCalls, 0);
        return;
      }
      if (refused) {
        const error = yield* Effect.flip(service.deliverMergedPr(request));
        assert.strictEqual(error.reason, "eligibility_failed");
        assert.deepStrictEqual(error.reviewRequirement, {
          required: 2,
          live: scenario === "loosened" ? 1 : scenario === "protection removed" ? 0 : null,
        });
        assert.strictEqual(state.mergeCalls, 0);
        assert.strictEqual((yield* read()).status, "pr_blocked");
        assert.isNull((yield* read()).pendingDelivery);
        // Polling the PR keeps the block while the rule stays loosened.
        state.reviewRequirements = [atMerge];
        yield* service.checkPr({ ...request, expectedPrNumber: 101 });
        assert.strictEqual((yield* read()).status, "pr_blocked");
        // Restoring the rule on GitHub lets the same PR merge.
        state.reviewRequirements = [known(2)];
        assert.strictEqual((yield* service.deliverMergedPr(request)).prNumber, 101);
        assert.strictEqual(state.mergeCalls, 1);
        assert.strictEqual(state.createCalls, 1);
        return;
      }
      yield* service.deliverMergedPr(request);
      assert.strictEqual(state.mergeCalls, 1);
      assert.deepStrictEqual(state.mergeApprovals, [
        scenario === "unchanged" ? 2 : scenario === "unrequired rule removed" ? 0 : undefined,
      ]);
      assert.deepStrictEqual(state.mergeBases, ["base-sha-0"]);
      assert.strictEqual(
        state.requirementReads,
        scenario === "unchanged" || scenario === "unrequired rule removed" ? 2 : 1,
      );
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect.each(["same head", "different head"] as const)(
    "adopts a merge that landed behind a stale open read instead of merging again (%s)",
    (scenario) => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
        loseReply: "merge",
      };
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        const correlationId = "corr-stale-open";
        yield* ledger.createCorrelation({
          correlationId,
          projectId: "proj-1",
          requestId: "req-pr-1",
          intentRevision: 1,
          pmActorId: "pm-1",
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
          candidateId: "candidate-stale-open",
          correlationId,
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
          branchName: "factory/stale-open",
          workspacePath: "/tmp/wt",
          buildId: "build-1",
          buildDigest: "1".repeat(64),
          changedPaths: ["src/banner.ts"],
        });
        const request = {
          correlationId,
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Reviewed change",
          decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
        };
        const read = () =>
          ledger.getCorrelationById(correlationId).pipe(Effect.map(Option.getOrThrow));
        assert.strictEqual(
          (yield* Effect.flip(service.deliverMergedPr(request))).reason,
          "remote_unknown_parked",
        );
        assert.strictEqual(state.mergeCalls, 1);
        // The next PR list and the activity read both still show the PR open.
        state.mergeActivity = { status: "idle" };
        if (scenario === "different head")
          state.remotePrs[0] = { ...state.remotePrs[0]!, headSha: "head-sha-2" };
        const retried = yield* service.deliverMergedPr(request).pipe(Effect.result);
        assert.strictEqual(state.mergeCalls, 1);
        const saved = yield* read();
        if (scenario === "different head") {
          assert.strictEqual(retried._tag, "Failure");
          assert.isNull(saved.mergeCommitSha);
          assert.notStrictEqual(saved.status, "merged");
          return;
        }
        assert.strictEqual(retried._tag, "Success");
        if (retried._tag === "Success") {
          assert.strictEqual(retried.success.mergeCommitSha, "merge-sha-101");
          assert.isTrue(retried.success.alreadyMerged);
        }
        assert.strictEqual(saved.status, "merged");
        assert.strictEqual(saved.mergeCommitSha, "merge-sha-101");
        assert.isNull(saved.pendingDelivery);
        // Recorded once: a later delivery returns the same receipt without merging.
        assert.strictEqual(
          (yield* service.deliverMergedPr(request)).mergeCommitSha,
          "merge-sha-101",
        );
        assert.strictEqual(state.mergeCalls, 1);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect("clears a PR create GitHub refused so it can be opened again", () => {
    const refusal = "gh pr create failed for org/app: GraphQL: Base ref must be a branch";
    const state: MockEnvState = {
      decisionApproved: true,
      verdictAccepted: true,
      executedCount: 1,
      artifactValid: true,
      remotePrs: [],
      createCalls: 0,
      mergeCalls: 0,
      failReadbackAmbiguous: false,
      createRefusal: refusal,
    };
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      const correlationId = "corr-refused-create";
      yield* ledger.createCorrelation({
        correlationId,
        projectId: "proj-1",
        requestId: "req-pr-1",
        intentRevision: 1,
        pmActorId: "pm-1",
      });
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        candidateId: "candidate-refused-create",
        correlationId,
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
        branchName: "factory/refused-create",
        workspacePath: "/tmp/wt",
        buildId: "build-1",
        buildDigest: "1".repeat(64),
        changedPaths: ["src/banner.ts"],
      });
      const request = {
        correlationId,
        repo: "org/app",
        baseBranch: "main",
        title: "Update banner",
        summary: "Reviewed change",
        decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: "head-sha-1",
        expectedBuildId: "build-1",
        expectedIntentRevision: FactoryIntentRevision.make(1),
      };
      const read = () =>
        ledger.getCorrelationById(correlationId).pipe(Effect.map(Option.getOrThrow));
      const before = (yield* read()).status;
      const refused = yield* Effect.flip(service.openPr(request));
      assert.strictEqual(refused.reason, "transport_error");
      assert.include(refused.message, refusal);
      const cleared = yield* read();
      assert.isNull(cleared.pendingDelivery);
      assert.strictEqual(cleared.status, before);
      assert.isNull(cleared.prNumber);
      assert.strictEqual(state.createCalls, 0);
      assert.strictEqual((yield* service.openPr(request)).status, "pr_opened");
      assert.strictEqual(state.createCalls, 1);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect("opens again after an unconfirmed create once GitHub shows no pull request", () => {
    const state: MockEnvState = {
      decisionApproved: true,
      verdictAccepted: true,
      executedCount: 1,
      artifactValid: true,
      remotePrs: [],
      createCalls: 0,
      mergeCalls: 0,
      failReadbackAmbiguous: false,
      createUnanswered: true,
    };
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      const correlationId = "corr-unanswered-create";
      yield* ledger.createCorrelation({
        correlationId,
        projectId: "proj-1",
        requestId: "req-pr-1",
        intentRevision: 1,
        pmActorId: "pm-1",
      });
      yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        candidateId: "candidate-unanswered-create",
        correlationId,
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
        branchName: "factory/unanswered-create",
        workspacePath: "/tmp/wt",
        buildId: "build-1",
        buildDigest: "1".repeat(64),
        changedPaths: ["src/banner.ts"],
      });
      const request = {
        correlationId,
        repo: "org/app",
        baseBranch: "main",
        title: "Update banner",
        summary: "Reviewed change",
        decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: "head-sha-1",
        expectedBuildId: "build-1",
        expectedIntentRevision: FactoryIntentRevision.make(1),
      };
      const read = () =>
        ledger.getCorrelationById(correlationId).pipe(Effect.map(Option.getOrThrow));
      assert.strictEqual(
        (yield* Effect.flip(service.openPr(request))).reason,
        "remote_unknown_parked",
      );
      assert.strictEqual((yield* read()).pendingDelivery, "create");
      // An automatic retry stays parked; it cannot tell a lost answer from a stale read.
      assert.strictEqual(
        (yield* Effect.flip(service.openPr(request))).reason,
        "remote_unknown_parked",
      );
      assert.strictEqual((yield* read()).pendingDelivery, "create");
      const check = () => Effect.flip(service.checkPr({ ...request, expectedPrNumber: null }));
      yield* checkAfterEmptyList(
        state,
        check(),
        Effect.sync(() => {
          state.lookupUnavailable = true;
        }),
      );
      assert.strictEqual((yield* read()).pendingDelivery, "create");
      delete state.lookupUnavailable;
      // Checking finds no PR twice, so the hold clears and the PR can be opened again.
      const checked = yield* checkAfterEmptyList(
        state,
        check(),
        read().pipe(Effect.map((row) => assert.strictEqual(row.pendingDelivery, "create"))),
      );
      assert.include(checked.message, "GitHub showed no pull request for this branch");
      assert.isNull((yield* read()).pendingDelivery);
      assert.strictEqual(state.createCalls, 0);
      const opened = yield* service.openPr(request);
      assert.strictEqual(opened.status, "pr_opened");
      assert.strictEqual(opened.prNumber, 101);
      assert.strictEqual(state.createCalls, 1);
      assert.strictEqual(state.remotePrs.length, 1);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect.each(["refused", "queued", "unreadable"] as const)(
    "merges again after an unconfirmed merge only once GitHub shows the PR open and idle (%s)",
    (scenario) => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
        mergeRefusal: "gh pr merge #101 failed: GraphQL: Pull request is not mergeable",
      };
      return Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        const correlationId = "corr-unconfirmed-merge";
        yield* ledger.createCorrelation({
          correlationId,
          projectId: "proj-1",
          requestId: "req-pr-1",
          intentRevision: 1,
          pmActorId: "pm-1",
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
          candidateId: "candidate-unconfirmed-merge",
          correlationId,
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
          branchName: "factory/unconfirmed-merge",
          workspacePath: "/tmp/wt",
          buildId: "build-1",
          buildDigest: "1".repeat(64),
          changedPaths: ["src/banner.ts"],
        });
        const request = {
          correlationId,
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Reviewed change",
          decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
        };
        const read = () =>
          ledger.getCorrelationById(correlationId).pipe(Effect.map(Option.getOrThrow));
        const parked = yield* Effect.flip(service.deliverMergedPr(request));
        assert.strictEqual(parked.reason, "remote_unknown_parked");
        assert.strictEqual((yield* read()).pendingDelivery, "merge");
        assert.strictEqual(state.mergeCalls, 0);
        if (scenario !== "refused") {
          state.mergeActivity =
            scenario === "queued"
              ? { status: "active", detail: "PR #101 is in the merge queue." }
              : "error";
          const detail =
            scenario === "queued" ? "PR #101 is in the merge queue." : "GitHub did not answer.";
          const held = yield* Effect.flip(service.deliverMergedPr(request));
          assert.strictEqual(held.reason, "remote_unknown_parked");
          assert.include(held.message, detail);
          const checked = yield* Effect.flip(
            service.checkPr({ ...request, expectedPrNumber: 101 }),
          );
          assert.include(checked.message, detail);
          assert.strictEqual((yield* read()).pendingDelivery, "merge");
          assert.strictEqual(state.mergeCalls, 0);
          // Checking again repeats the read and clears the hold once GitHub shows it idle.
          delete state.mergeActivity;
          const cleared = yield* service.checkPr({ ...request, expectedPrNumber: 101 });
          assert.isNull(cleared.pendingDelivery);
          assert.strictEqual(cleared.status, "pr_opened");
        }
        const merged = yield* service.deliverMergedPr(request);
        assert.strictEqual(merged.mergeCommitSha, "merge-sha-101");
        assert.strictEqual(state.mergeCalls, 1);
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.activityReads, scenario === "refused" ? 1 : 3);
        assert.isNull((yield* read()).pendingDelivery);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect.each([
    ...(["lookup", "push_target", "push", "create", "merge"] as const).flatMap((stage) =>
      (["decision", "verdict", "target", "head", "candidate", "access"] as const).map(
        (change) => `${stage}/${change}` as const,
      ),
    ),
    "push_target/during-access",
    "push_target/retarget-during-access",
    "push_target/repoPath-during-access",
    "push/worktreeRoot-during-access",
    "merge/pmActorId-during-access",
    "merge/workspacePath-during-access",
    "merge/baseSha-during-access",
    "merge/preRunTreeSha-during-access",
    "lookup/cancelled",
    "lookup/failed",
    "lookup/superseded",
    "lookup/timed_out",
    "lookup/budget_exceeded",
    "create/cancelled",
    "create/cancelled-and-retargeted",
    "create/failed",
    "create/budget_exceeded",
    "push_target/cancel-during-access",
    "push/cancel-during-access",
    "push/during-access",
    "merge/during-access",
    "push_target/approval-during-access",
    "push/approval-during-access",
    "merge/approval-during-access",
    "confirm/decision",
    "confirm/verdict",
    "confirm/access",
    "push_target/verdict-during-access",
    "push/verdict-during-access",
    "merge/verdict-during-access",
    "check/revoked-after-lookup",
    "check/retargeted-after-lookup",
    "check/replaced-after-lookup",
    "check/closed-after-lookup",
    "check/revoked-during-review",
    "merge/revoked-during-review",
    "adopt/access",
    "adopt/decision",
    "adopt/verdict",
    "adopt/candidate",
    "adopt/during-access",
    "adopt/landed-during-access",
    "adopt/missing-after-revocation",
    "adopt/missing-after-replacement",
    "adopt/missing-during-access",
    "merged/target",
    "same-branch",
    "superseded",
    "manifest-project",
    "manifest-status",
    "manifest-run",
    "manifest-base",
    "manifest-workspace",
    "approval-project",
  ] as const)("blocks delivery at the first changed trust boundary (%s)", (scenario) => {
    const [boundary = "", change] = scenario.split("/");
    let allowed = true;
    const state: MockEnvState = {
      decisionApproved: true,
      verdictAccepted: true,
      executedCount: 1,
      artifactValid: true,
      remotePrs: [],
      createCalls: 0,
      mergeCalls: 0,
      failReadbackAmbiguous: false,
      superseded: scenario === "superseded",
      ...(scenario === "approval-project" ? { decisionProject: "other" } : {}),
    };
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      const correlationId = "corr-boundary";
      yield* ledger.createCorrelation({
        correlationId,
        projectId: "proj-1",
        requestId: "req-pr-1",
        intentRevision: 1,
        repo: "org/app",
        baseBranch: "main",
        interpretedRunId: scenario === "manifest-run" ? "new-run" : "run-1",
      });
      const original = yield* ledger.recordCandidateManifest({
        baselineFindings: [],
        candidateId: "candidate-boundary",
        correlationId,
        projectId: scenario === "manifest-project" ? "other" : "proj-1",
        requestId: "req-pr-1",
        runId: "run-1",
        stepId: "step-build",
        attemptId: "att-1",
        workerId: "w-1",
        leaseId: "lease-1",
        leaseFence: 1,
        baseSha: "base-0",
        headSha: "head-sha-1",
        branchName: scenario === "same-branch" ? "main" : "factory/boundary",
        workspacePath: "/tmp/wt",
        buildId: "build-1",
        buildDigest: "b".repeat(64),
        changedPaths: ["a.ts"],
        status: scenario === "manifest-status" ? "superseded" : "committed",
      });
      if (scenario === "manifest-base")
        yield* ledger.updateCorrelation(correlationId, { baseSha: "another-base" });
      if (scenario === "manifest-workspace")
        yield* ledger.updateCorrelation(correlationId, { workspacePath: "/tmp/replacement" });
      const replaceCandidate = ledger
        .recordCandidateManifest({
          ...original,
          baselineFindings: [],
          candidateId: "replacement",
          attemptId: "att-2",
          headSha: "unreviewed",
          buildId: "build-2",
          nowMs: original.createdAtMs + 1,
        })
        .pipe(Effect.orDie);
      let reviewReads = 0;
      let duringAccess: Effect.Effect<void> | undefined;
      state.atBoundary = (stage) =>
        Effect.gen(function* () {
          if (stage === "check") reviewReads++;
          if (stage === "lookup" && state.createCalls === 1) {
            if (change === "revoked-after-lookup") allowed = false;
            if (change === "replaced-after-lookup") duringAccess = Effect.asVoid(replaceCandidate);
            if (change === "closed-after-lookup")
              yield* ledger.updateCorrelation(correlationId, { status: "pr_closed" });
            if (change === "retargeted-after-lookup")
              yield* ledger.updateCorrelation(correlationId, { baseBranch: "release" });
          }
          if (
            stage !== boundary &&
            !(boundary === "adopt" && stage === "lookup" && state.createCalls === 1)
          )
            return;
          if (change === "decision") state.decisionApproved = false;
          if (change === "verdict") state.verdictAccepted = false;
          if (change === "access" || change === "missing-after-revocation") allowed = false;
          if (change === "revoked-during-review") {
            state.feedback = "changes_requested";
            allowed = false;
          }
          if (change === "target")
            yield* ledger.updateCorrelation(correlationId, { baseBranch: null });
          if (change === "cancelled-and-retargeted")
            yield* ledger.updateCorrelation(correlationId, {
              status: "cancelled",
              baseBranch: "release",
            });
          if (change === "candidate" || change === "missing-after-replacement")
            yield* replaceCandidate;
          if (
            change &&
            ["cancelled", "failed", "superseded", "timed_out", "budget_exceeded"].includes(change)
          )
            yield* ledger.updateCorrelation(correlationId, { status: change });
          if (change === "cancel-during-access")
            duringAccess = ledger
              .updateCorrelation(correlationId, { status: "cancelled" })
              .pipe(Effect.asVoid, Effect.orDie);
          if (
            change === "during-access" ||
            change === "missing-during-access" ||
            change === "landed-during-access"
          )
            duringAccess = Effect.asVoid(replaceCandidate);
          if (change === "approval-during-access")
            duringAccess = Effect.sync(() => {
              state.decisionApproved = false;
            });
          if (change === "verdict-during-access")
            duringAccess = Effect.sync(() => {
              state.verdictAccepted = false;
            });
          for (const field of [
            "repoPath",
            "worktreeRoot",
            "pmActorId",
            "workspacePath",
            "baseSha",
            "preRunTreeSha",
          ] as const) {
            if (change === `${field}-during-access`)
              duringAccess = ledger
                .updateCorrelation(correlationId, { [field]: "changed" })
                .pipe(Effect.asVoid, Effect.orDie);
          }
          if (change === "retarget-during-access")
            duringAccess = ledger
              .updateCorrelation(correlationId, { baseBranch: "other" })
              .pipe(Effect.asVoid, Effect.orDie);
          if (change === "head")
            yield* ledger.updateCorrelation(correlationId, { prHeadSha: "other" });
        }).pipe(Effect.orDie);
      const deliverRequest = {
        correlationId,
        repo: "org/app",
        baseBranch: "main",
        checkAccess: () =>
          allowed
            ? (duringAccess ?? Effect.void)
            : Effect.fail(
                new GitHubPrDeliveryService.GitHubPrDeliveryError({
                  reason: "eligibility_failed",
                  message: "Revoked",
                }),
              ),
        title: "Boundary",
        summary: "Test",
        decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: "head-sha-1",
        expectedBuildId: "build-1",
        expectedIntentRevision: FactoryIntentRevision.make(1),
      };
      if (boundary === "check" || boundary === "adopt") yield* delivery.openPr(deliverRequest);
      if (change === "landed-during-access") {
        state.remotePrs[0] = {
          ...state.remotePrs[0]!,
          state: "merged",
          mergeCommitSha: "old-build-merge",
          mergeMethod: "squash",
          landedBaseSha: "base-0",
          landedTreeSha: "old-tree",
        };
      }
      if (change?.startsWith("missing-")) state.staleRead = [];
      const result = yield* (
        boundary === "adopt"
          ? delivery.openPr(deliverRequest).pipe(Effect.asVoid)
          : boundary === "check"
            ? delivery.checkPr({ ...deliverRequest, expectedPrNumber: 101 }).pipe(Effect.asVoid)
            : delivery.deliverMergedPr(deliverRequest).pipe(Effect.asVoid)
      ).pipe(Effect.result);
      if (change === "cancelled-and-retargeted") {
        const rebound = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
        assert.strictEqual(rebound.status, "cancelled");
        assert.isNull(rebound.prNumber);
        assert.strictEqual(rebound.baseBranch, "release");
      }
      if (
        boundary === "create" &&
        change &&
        ["cancelled", "failed", "budget_exceeded"].includes(change)
      ) {
        const stopped = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
        assert.strictEqual(stopped.status, change);
        assert.strictEqual(stopped.prNumber, 101);
        assert.strictEqual(stopped.prUrl, "https://github.com/org/app/pull/101");
        assert.isNull(stopped.pendingDelivery);
      }
      if (change?.endsWith("after-lookup")) assert.strictEqual(reviewReads, 0);
      if (change === "landed-during-access") {
        const current = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
        assert.isNull(current.mergeCommitSha);
        assert.notStrictEqual(current.status, "merged");
      }
      if (change?.startsWith("missing-")) {
        const current = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
        assert.strictEqual(current.status, "pr_opened");
      }
      if (change === "revoked-during-review") {
        const current = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
        assert.isNull(current.repairHeadSha);
        assert.isNull(current.repairReason);
      }
      if (boundary === "merged") {
        const current = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
        assert.isNull(current.baseBranch);
        assert.isNull(current.mergeCommitSha);
        assert.notStrictEqual(current.status, "merged");
        assert.strictEqual(result._tag, "Failure");
        return;
      }
      assert.strictEqual(
        state.pushCalls ?? 0,
        ["push", "create", "merge", "confirm", "check", "adopt"].includes(boundary) ? 1 : 0,
      );
      assert.strictEqual(
        state.createCalls,
        ["create", "merge", "confirm", "check", "adopt"].includes(boundary) ? 1 : 0,
      );
      assert.strictEqual(state.mergeCalls, 0);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure")
        assert.strictEqual(result.failure.reason, "eligibility_failed");
    }).pipe(Effect.provide(makeTestLayer(state)));
  });
  it.effect.each([
    "changes_requested",
    "ci_failed",
    "pr_pending_review",
    "pr_pending_checks",
    "branch protection",
    "pr_conflict",
    "closed after scan",
    "closed before correction",
    "retargeted before correction",
    "merged after lost update",
    "check after lost update",
  ] as const)("keeps the same PR and bounded repair state across restart (%s)", (scenario) =>
    Effect.gen(function* () {
      const feedback =
        scenario === "merged after lost update" ||
        scenario === "check after lost update" ||
        scenario === "closed before correction" ||
        scenario === "retargeted before correction"
          ? "changes_requested"
          : scenario;
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-pr-review-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const state: MockEnvState = {
        ...(feedback === "pr_pending_review" || feedback === "pr_pending_checks"
          ? { pending: feedback }
          : feedback === "pr_conflict"
            ? { conflict: true }
            : feedback === "closed after scan"
              ? { closedDuringReview: true }
              : feedback === "branch protection"
                ? { protectedBranch: true }
                : { feedback }),
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
      };
      const layer = () => makeTestLayer(state, NodePath.join(dir, "ledger.sqlite"));
      const correlationId = "corr-review";
      const candidate = (version: number) => ({
        baselineFindings: [],
        candidateId: "candidate-" + version,
        correlationId,
        projectId: "proj-1",
        requestId: "req-pr-1",
        runId: "run-1",
        stepId: "step-build",
        attemptId: "att-1",
        workerId: "w-1",
        leaseId: "lease-1",
        leaseFence: 1,
        baseSha: "base-sha-0",
        headSha: "head-sha-" + version,
        branchName: "factory/review",
        workspacePath: "/tmp/wt",
        buildId: "build-" + version,
        buildDigest: String(version).repeat(64),
        changedPaths: ["src/banner.ts"],
        nowMs: version,
      });
      const request = (version: number) => ({
        correlationId,
        repo: "org/app",
        baseBranch: "main",
        title: "Update banner",
        summary: "Reviewed change",
        decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-" + version),
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: candidate(version).headSha,
        expectedBuildId: candidate(version).buildId,
        expectedIntentRevision: FactoryIntentRevision.make(1),
      });
      const deliver = (version: number) =>
        Effect.gen(function* () {
          const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
          return yield* service.deliverMergedPr(request(version));
        });
      yield* Effect.gen(function* () {
        yield* runFactoryExecutionMigrations();
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        yield* ledger.createCorrelation({
          correlationId,
          projectId: "proj-1",
          requestId: "req-pr-1",
          intentRevision: 1,
          pmActorId: "pm-1",
        });
        yield* ledger.recordCandidateManifest(candidate(1));
        if (feedback === "closed after scan") {
          state.closedDuringReview = false;
          state.feedback = "ci_failed";
          assert.strictEqual((yield* Effect.flip(deliver(1))).reason, "transport_error");
          delete state.feedback;
          state.closedDuringReview = true;
        }
        assert.strictEqual((yield* Effect.flip(deliver(1))).reason, "transport_error");
        if (state.pending) {
          const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
          const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
          const current = () =>
            ledger.getCorrelationById(correlationId).pipe(Effect.map(Option.getOrThrow));
          const held = yield* current();
          const seen = service.observationFor(held);
          assert.deepStrictEqual(seen?.checks, ["lint"]);
          for (const change of [
            { projectId: "another" },
            { requestId: "another" },
            { prNumber: 888 },
            { prHeadSha: "changed" },
          ]) {
            assert.isUndefined(service.observationFor({ ...held, ...change }));
          }
          state.lookupUnavailable = true;
          yield* Effect.flip(deliver(1));
          const failed = yield* current();
          assert.deepStrictEqual(service.observationFor(failed), { ...seen, failed: true });
          delete state.lookupUnavailable;
          // Despite a saved observation, a new delivery must read the live hold.
          state.pending =
            state.pending === "pr_pending_review" ? "pr_pending_checks" : "pr_pending_review";
          yield* Effect.flip(deliver(1));
          assert.strictEqual((yield* current()).status, state.pending);
          assert.strictEqual(state.mergeCalls, 0);
          state.pending =
            feedback === "pr_pending_review" ? "pr_pending_review" : "pr_pending_checks";
          yield* Effect.flip(deliver(1));
        }
      }).pipe(Effect.provide(layer()));
      yield* Effect.gen(function* () {
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const read = () =>
          ledger.getCorrelationById(correlationId).pipe(Effect.map(Option.getOrThrow));
        const held = yield* read();
        if (feedback === "closed after scan") {
          assert.strictEqual(held.status, "pr_closed");
          assert.isNull(held.repairReason);
          assert.strictEqual(held.prNumber, 101);
          assert.strictEqual(state.mergeCalls, 0);
          state.closedDuringReview = false;
          const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
          const check = () => service.checkPr({ ...request(1), expectedPrNumber: 101 });
          const open = state.remotePrs[0]!;
          state.remotePrs[0] = { ...open, state: "closed" };
          assert.strictEqual((yield* Effect.flip(check())).reason, "closed_pr_conflict");
          assert.strictEqual((yield* read()).updatedAtMs, held.updatedAtMs);
          for (const failedCi of [false, true]) {
            state.remotePrs[0] = open;
            state.atBoundary = (stage) =>
              Effect.gen(function* () {
                if (stage !== "check") return;
                delete state.atBoundary;
                state.remotePrs[0] = { ...open, state: "closed" };
                assert.strictEqual((yield* Effect.flip(check())).reason, "closed_pr_conflict");
                if (failedCi) state.feedback = "ci_failed";
              }).pipe(Effect.orDie);
            const delayed = yield* Effect.result(check());
            assert.strictEqual((yield* read()).status, "pr_closed");
            assert.strictEqual((yield* read()).updatedAtMs, held.updatedAtMs);
            assert.strictEqual(delayed._tag, "Failure");
            delete state.feedback;
          }
          state.remotePrs[0] = open;
          assert.strictEqual((yield* service.openPr(request(1))).status, "pr_opened");
          assert.strictEqual((yield* deliver(1)).prNumber, 101);
          assert.strictEqual(state.mergeCalls, 1);
          assert.strictEqual(state.createCalls, 1);
          return;
        }
        if (
          feedback === "branch protection" ||
          feedback === "pr_pending_review" ||
          feedback === "pr_pending_checks"
        ) {
          const expectedStatus = feedback === "branch protection" ? "pr_blocked" : feedback;
          assert.strictEqual(held.status, expectedStatus);
          const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
          assert.isUndefined(service.observationFor(held));
          const reopened = yield* service.openPr(request(1));
          assert.strictEqual(reopened.status, expectedStatus);
          assert.strictEqual((yield* read()).status, expectedStatus);
          assert.isNull(held.repairHeadSha);
          assert.isNull(held.pendingDelivery);
          assert.strictEqual(state.mergeCalls, 0);
          state.protectedBranch = false;
          delete state.pending;
          state.feedback = "changes_requested";
          assert.strictEqual((yield* Effect.flip(deliver(1))).reason, "transport_error");
          const reviewed = yield* read();
          assert.strictEqual(reviewed.status, "pr_opened");
          assert.strictEqual(reviewed.repairReason, "changes_requested");
          delete state.feedback;
          state.protectedBranch = true;
          assert.strictEqual((yield* Effect.flip(deliver(1))).reason, "transport_error");
          const protectedPr = yield* read();
          assert.strictEqual(protectedPr.status, "pr_blocked");
          assert.isNull(protectedPr.repairReason);
          state.protectedBranch = false;
          assert.strictEqual((yield* deliver(1)).prNumber, 101);
          assert.strictEqual((yield* read()).status, "merged");
          assert.strictEqual(state.mergeCalls, 1);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.pushCalls, 1);
          return;
        }
        assert.strictEqual(held.prDecisionId, "gate:run-1:approve:dec-1");
        assert.strictEqual(held.repairHeadSha, "head-sha-1");
        if (feedback === "pr_conflict") assert.strictEqual(held.status, "pr_conflict");
        else assert.strictEqual(held.repairReason, feedback);
        // Review and CI findings count toward the repair limit, once per PR head.
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT head_sha, source, intent_revision FROM factory_repair_findings`,
          feedback === "pr_conflict"
            ? []
            : [{ head_sha: "head-sha-1", source: feedback, intent_revision: 1 }],
        );
        assert.strictEqual(held.pmActorId, "pm-1");
        assert.strictEqual(held.prNumber, 101);
        assert.strictEqual((yield* Effect.flip(deliver(1))).reason, "transport_error");
        const original = state.remotePrs[0]!;
        state.remotePrs[0] = { ...original, headSha: candidate(2).headSha };
        assert.strictEqual((yield* Effect.flip(deliver(1))).reason, "remote_unknown_parked");
        const drift = yield* read();
        assert.strictEqual(drift.prHeadSha, original.headSha);
        assert.strictEqual(drift.repairHeadSha, original.headSha);
        assert.isNull(drift.repairReason);
        if (feedback === "changes_requested") {
          state.remotePrs[0] = original;
          assert.strictEqual((yield* Effect.flip(deliver(1))).reason, "transport_error");
          assert.strictEqual((yield* read()).status, "pr_opened");
        }
        yield* ledger.recordCandidateManifest(candidate(2));
        state.approvedVersion = 2;
        assert.strictEqual((yield* Effect.flip(deliver(2))).reason, "eligibility_failed");
        state.verifiedVersion = 2;
        state.approvedVersion = 1;
        assert.strictEqual((yield* Effect.flip(deliver(2))).reason, "eligibility_failed");
        state.approvedVersion = 2;
        const service = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        const reused = yield* Effect.flip(
          service.deliverMergedPr({ ...request(2), decisionId: request(1).decisionId }),
        );
        assert.strictEqual(reused.reason, "eligibility_failed");
        if (feedback === "changes_requested") {
          const denied = yield* Effect.flip(
            service.deliverMergedPr({
              ...request(2),
              checkAccess: (_, action) =>
                action === "open_pr"
                  ? Effect.fail(
                      new GitHubPrDeliveryService.GitHubPrDeliveryError({
                        reason: "eligibility_failed",
                        message: "Not allowed to push",
                      }),
                    )
                  : Effect.void,
            }),
          );
          assert.strictEqual(denied.reason, "eligibility_failed");
          assert.strictEqual(state.pushCalls, 1);
          if (
            scenario === "closed before correction" ||
            scenario === "retargeted before correction"
          ) {
            state.atBoundary = (stage) =>
              Effect.sync(() => {
                if (stage !== "push_target") return;
                state.remotePrs[0] =
                  scenario === "closed before correction"
                    ? { ...original, state: "closed" }
                    : { ...original, baseBranch: "release" };
              });
            const result = yield* Effect.flip(deliver(2));
            assert.strictEqual(state.pushCalls, 1);
            assert.strictEqual(state.createCalls, 1);
            assert.strictEqual(state.mergeCalls, 0);
            assert.strictEqual(state.remotePrs[0]?.headSha, original.headSha);
            assert.strictEqual(result.reason, "remote_unknown_parked");
            const parked = yield* read();
            assert.strictEqual(parked.status, "remote_unknown_parked");
            assert.strictEqual(parked.prDecisionId, "gate:run-1:approve:dec-1");
            assert.strictEqual(parked.prNumber, original.prNumber);
            return;
          }
          state.loseReply = "push";
          state.atBoundary = (stage) =>
            Effect.gen(function* () {
              if (stage !== "push") return;
              const pending = yield* read();
              assert.strictEqual(pending.status, "remote_unknown_parked");
              assert.strictEqual(pending.prHeadSha, original.headSha);
              assert.strictEqual(pending.prDecisionId, request(1).decisionId);
            }).pipe(Effect.orDie);
          assert.strictEqual((yield* Effect.flip(deliver(2))).reason, "remote_unknown_parked");
          assert.strictEqual(state.pushCalls, 2);
          assert.strictEqual(state.mergeCalls, 0);
        }
        if (scenario === "check after lost update") {
          const check = () => service.checkPr({ ...request(2), expectedPrNumber: 101 });
          const replacement = state.remotePrs[0]!;
          state.remotePrs[0] = original;
          assert.isTrue(yield* Effect.isFailure(check()));
          assert.strictEqual((yield* read()).prDecisionId, "gate:run-1:approve:dec-1");
          state.remotePrs[0] = replacement;
          state.reviewUnavailable = true;
          const outage = yield* Effect.flip(check());
          const confirmed = yield* read();
          assert.strictEqual(confirmed.prHeadSha, replacement.headSha);
          assert.strictEqual(confirmed.prDecisionId, "gate:run-1:approve:dec-2");
          assert.strictEqual(confirmed.status, "pr_blocked");
          assert.isNull(confirmed.repairReason);
          assert.strictEqual(outage.reason, "transport_error");
          state.reviewUnavailable = false;
          state.feedback = "ci_failed";
          assert.strictEqual((yield* Effect.flip(check())).reason, "transport_error");
          const reviewed = yield* read();
          assert.strictEqual(reviewed.prHeadSha, replacement.headSha);
          assert.strictEqual(reviewed.prDecisionId, "gate:run-1:approve:dec-2");
          assert.strictEqual(reviewed.repairReason, "ci_failed");
          delete state.feedback;
          assert.strictEqual((yield* check()).status, "pr_opened");
          assert.strictEqual(state.mergeCalls, 0);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.pushCalls, 2);
          return;
        }
        if (scenario === "merged after lost update") {
          const replacement = state.remotePrs[0]!;
          state.twoParentMerge = {
            base: candidate(1).baseSha,
            head: original.headSha,
            tree: "older-tree",
          };
          state.remotePrs[0] = { ...original, state: "merged", mergeCommitSha: "older-merge" };
          assert.strictEqual((yield* Effect.flip(deliver(2))).reason, "remote_unknown_parked");
          state.twoParentMerge = {
            base: candidate(2).baseSha,
            head: replacement.headSha,
            tree: "corrected-tree",
          };
          state.remotePrs[0] = {
            ...replacement,
            state: "merged",
            mergeCommitSha: "corrected-merge",
          };
          const receipt = yield* deliver(2);
          assert.strictEqual(receipt.mergeCommitSha, "corrected-merge");
          assert.isTrue(receipt.alreadyMerged);
          assert.strictEqual((yield* read()).prDecisionId, "gate:run-1:approve:dec-2");
          assert.strictEqual((yield* read()).landedTreeSha, "corrected-tree");
          assert.strictEqual(state.mergeCalls, 0);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.pushCalls, 2);
          return;
        }
        const updated = yield* service.openPr(request(2));
        assert.strictEqual(updated.prHeadSha, "head-sha-2");
        assert.strictEqual(updated.repairHeadSha, "head-sha-1");
        assert.isNull(
          updated.repairReason,
          "The original feedback should not carry over to the replacement",
        );
        assert.strictEqual(state.mergeCalls, 0);
        assert.strictEqual((yield* Effect.flip(deliver(2))).reason, "transport_error");
        if (feedback !== "pr_conflict") assert.strictEqual((yield* read()).repairReason, feedback);
        assert.strictEqual((yield* read()).prDecisionId, "gate:run-1:approve:dec-2");
        assert.strictEqual((yield* read()).repairHeadSha, "head-sha-1");
        assert.strictEqual((yield* read()).prHeadSha, "head-sha-2");
        assert.strictEqual(state.mergeCalls, 0);
        delete state.feedback;
        delete state.conflict;
        if (feedback === "ci_failed") {
          yield* ledger.recordCandidateManifest(candidate(3));
          state.remotePrs[0] = { ...original, headSha: candidate(3).headSha };
          state.approvedVersion = state.verifiedVersion = 3;
          assert.strictEqual((yield* Effect.flip(deliver(3))).reason, "eligibility_failed");
          assert.strictEqual(state.mergeCalls, 0);
        } else {
          const landed = yield* deliver(2);
          assert.strictEqual(landed.prNumber, 101);
          assert.strictEqual(landed.headSha, "head-sha-2");
          const merged = yield* read();
          assert.isNull(merged.repairReason);
          assert.strictEqual(merged.repairHeadSha, "head-sha-1");
          assert.strictEqual(state.mergeCalls, 1);
        }
        assert.strictEqual(state.pushCalls, feedback === "changes_requested" ? 2 : 1);
        assert.strictEqual(state.createCalls, 1);
      }).pipe(Effect.provide(layer()));
    }),
  );

  it.effect.each(["lost reply", "moved base in reply"] as const)(
    "records one revertible receipt for a squash that landed after the base moved (%s)",
    (reply) => {
      const state: MockEnvState = {
        decisionApproved: true,
        verdictAccepted: true,
        executedCount: 1,
        artifactValid: true,
        remotePrs: [],
        createCalls: 0,
        mergeCalls: 0,
        failReadbackAmbiguous: false,
        lookups: [],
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
        });
        yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
          changedPaths: ["src/banner.ts"],
        });
        const deliver = () =>
          delivery.deliverMergedPr({
            correlationId: "corr-pr-1",
            repo: "org/app",
            baseBranch: "main",
            title: "Update banner",
            summary: "Done",
            decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
            viewerActorId: SteeringAuthorId.make("pm-1"),
            expectedHeadSha: "head-sha-1",
            expectedBuildId: "build-1",
            expectedIntentRevision: FactoryIntentRevision.make(1),
            mergeMethod: "squash",
          });
        if (reply === "lost reply") state.loseReply = "merge";
        else state.mergeBase = "moved-base";
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        // The first read after a lost reply is stale.
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        const pending = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(pending.pendingMergeMethod, "squash");
        assert.strictEqual(pending.pendingMergeBaseSha, "base-at-merge");
        const landed = {
          ...state.remotePrs[0]!,
          landedBaseSha: "moved-base",
          landedTreeSha: "moved-tree",
        };
        for (const unproven of [
          landed,
          { ...landed, landedAfterBaseSha: "other-base" },
          { ...landed, landedAfterBaseSha: "base-at-merge", mergeMethod: "merge" as const },
        ]) {
          state.remotePrs[0] = unproven;
          assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        }
        const lookup = state.lookups!.at(-1)!;
        assert.strictEqual(lookup.expectedMergeBaseSha, "base-at-merge");
        assert.strictEqual(lookup.expectedMergeMethod, "squash");
        assert.strictEqual(lookup.workspacePath, "/tmp/wt");

        state.remotePrs[0] = { ...landed, landedAfterBaseSha: "base-at-merge" };
        const receipt = yield* deliver();
        assert.isTrue(receipt.alreadyMerged);
        assert.strictEqual(receipt.mergeCommitSha, "merge-sha-101");
        assert.strictEqual(receipt.mergeMethod, "squash");
        const merged = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(merged.status, "merged");
        assert.strictEqual(merged.landedBaseSha, "moved-base");
        assert.strictEqual(merged.landedTreeSha, "moved-tree");
        assert.deepStrictEqual(merged.sourceLandedShas, ["merge-sha-101"]);
        assert.isNull(merged.pendingDelivery);
        assert.isNull(merged.pendingMergeBaseSha);

        const replay = yield* deliver();
        assert.strictEqual(replay.mergeCommitSha, "merge-sha-101");
        const after = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.deepStrictEqual(after.sourceLandedShas, ["merge-sha-101"]);
        assert.strictEqual(after.landedBaseSha, "moved-base");
        assert.strictEqual(state.mergeCalls, 1);
        assert.strictEqual(state.createCalls, 1);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect.each([
    "ticked",
    "nobody looked",
    "ticked in another approval",
    "ticked by somebody else",
    "ticked, but the page proof is gone",
  ] as const)("delivers a website a person judges only with their tick (%s)", (tick) => {
    const state: MockEnvState = {
      decisionApproved: true,
      decisionCard: { decidedBy: "pm-1" },
      verdictAccepted: tick !== "ticked, but the page proof is gone",
      executedCount: 1,
      artifactValid: true,
      remotePrs: [],
      createCalls: 0,
      mergeCalls: 0,
      failReadbackAmbiguous: false,
      keepJobStatus: true,
    };
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      yield* runFactoryEvidenceMigrations();
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      yield* ledger.createCorrelation({
        correlationId: "corr-pr-1",
        projectId: "proj-1",
        requestId: "req-pr-1",
        intentRevision: 1,
      });
      const { candidateId } = yield* ledger.recordCandidateManifest({
        baselineFindings: [],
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
        changedPaths: ["src/banner.ts"],
      });
      yield* sql`UPDATE factory_candidate_jobs SET status='project_checks_passed'`;
      yield* sql`INSERT INTO factory_evidence_criteria(criterion_id,request_id,intent_revision,platform,
        title,expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
        VALUES('c-1','req-pr-1',1,'web','Banner',${lookSentence + "The banner is green"},
        ${"0".repeat(64)},'["step:verify"]',1)`;
      const decisionId = SteeringDecisionId.make("gate:run-1:approve:dec-1");
      if (tick !== "nobody looked")
        yield* sql`INSERT INTO factory_project_judgments VALUES
          (${tick === "ticked in another approval" ? "another" : decisionId},${candidateId},
          ${tick === "ticked by somebody else" ? "pm-2" : "pm-1"},1,'["c-1"]')`;
      const request = {
        correlationId: "corr-pr-1",
        repo: "org/app",
        baseBranch: "main",
        title: "Update banner",
        summary: "Done",
        decisionId,
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: "head-sha-1",
        expectedBuildId: "build-1",
        expectedIntentRevision: FactoryIntentRevision.make(1),
      };
      if (tick === "ticked") {
        const { body } = yield* delivery.deliverMergedPr(request);
        assert.include(body, "The computer did not check the change itself.");
        assert.notInclude(body, "Verif");
        assert.strictEqual(state.mergeCalls, 1);
        return;
      }
      for (const attempt of [
        Effect.asVoid(delivery.openPr(request)),
        Effect.asVoid(delivery.deliverMergedPr(request)),
      ])
        assert.strictEqual((yield* Effect.flip(attempt)).reason, "eligibility_failed");
      assert.deepStrictEqual(
        [state.pushCalls ?? 0, state.createCalls, state.mergeCalls],
        [0, 0, 0],
      );
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect.each([
    ["already_true", "approved before a tick was needed"],
    ["already_true", "ticked"],
    ["comparing", "ticked"],
    ["not_already_true", "approved"],
    ["not_compared", "approved"],
  ] as const)(
    "delivers a passed check that was %s (%s) and says what it shows",
    ([comparison, approval]) => {
      const state: MockEnvState = {
        decisionApproved: true,
        decisionCard: { decidedBy: "pm-1" },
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
        yield* runFactoryEvidenceMigrations();
        yield* runFactoryPluginMigrations();
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
        yield* ledger.createCorrelation({
          correlationId: "corr-pr-1",
          projectId: "proj-1",
          requestId: "req-pr-1",
          intentRevision: 1,
        });
        const { candidateId } = yield* ledger.recordCandidateManifest({
          baselineFindings: [],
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
          changedPaths: ["src/banner.ts"],
        });
        yield* sql`UPDATE factory_candidate_jobs SET status='verified'`;
        yield* sql`INSERT INTO factory_evidence_criteria(criterion_id,request_id,intent_revision,platform,
          title,expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
          VALUES('c-1','req-pr-1',1,'web','Banner','Displays "Sale"',${"0".repeat(64)},'["step:verify"]',1)`;
        yield* sql`INSERT INTO factory_evidence_verdicts(verdict_id,criterion_id,request_id,run_id,
          attempt_id,intent_revision,plugin_name,plugin_version,verdict,executed,expected_summary,
          observed_summary,artifact_ids_json,recorded_at_ms,generation,head_revision,build_id)
          VALUES('v-1','c-1','req-pr-1','run-1','att-1',1,'web','1','pass',1,'x','x','["shot"]',
          ${yield* Clock.currentTimeMillis},1,'head-sha-1','build-1')`;
        yield* sql`INSERT INTO factory_candidate_verifier_presets VALUES(${candidateId},'proj-1','web','p')`;
        yield* sql`INSERT INTO factory_check_comparisons(candidate_id,criterion_id,verdict_id,preset,state)
          VALUES(${candidateId},'c-1','v-1','p',${comparison})`;
        const decisionId = SteeringDecisionId.make("gate:run-1:approve:dec-1");
        if (approval === "ticked")
          yield* sql`INSERT INTO factory_project_judgments
            VALUES(${decisionId},${candidateId},'pm-1',1,'["c-1"]')`;
        const { body } = yield* delivery.deliverMergedPr({
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "",
          decisionId,
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
        });
        assert.strictEqual(state.mergeCalls, 1);
        const says = (text: string) => body.includes(text);
        assert.deepStrictEqual(
          [
            says("Already true before the build: 1 of these."),
            says("Not yet known whether it was already true before the build: 1 of these."),
            says("Not compared with the version before the build: 1 of these."),
            says("A person looked at this build"),
            /verif/i.test(body),
          ],
          [
            comparison === "already_true",
            comparison === "comparing",
            comparison === "not_compared",
            approval === "ticked",
            comparison === "not_already_true" || comparison === "not_compared",
          ],
        );
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect.each([
    "pending",
    "running",
    "failed",
    "blocked",
    "project_checks_passed",
    "blocked: no acceptance criteria",
    "superseded",
    "verified for an older candidate",
    "verified for an older revision",
    "verified with a recorded waiver",
  ] as const)("delivers without a PM thread only a verified candidate (%s)", (job) => {
    const state: MockEnvState = {
      decisionApproved: true,
      verdictAccepted: true,
      executedCount: 1,
      artifactValid: true,
      remotePrs: [],
      createCalls: 0,
      mergeCalls: 0,
      failReadbackAmbiguous: false,
      keepJobStatus: true,
      ...(job === "verified with a recorded waiver" ? { waived: true } : {}),
      ...(job === "verified for an older candidate"
        ? { approvedVersion: 2, verifiedVersion: 2 }
        : {}),
    };
    return Effect.gen(function* () {
      yield* runFactoryExecutionMigrations();
      yield* runFactoryEvidenceMigrations();
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      yield* ledger.createCorrelation({
        correlationId: "corr-pr-1",
        projectId: "proj-1",
        requestId: "req-pr-1",
        intentRevision: 1,
      });
      const candidate = (version: number) => ({
        baselineFindings: [],
        candidateId: `cand-pr-${version}`,
        correlationId: "corr-pr-1",
        projectId: "proj-1",
        requestId: "req-pr-1",
        runId: "run-1",
        stepId: "step-build",
        attemptId: `att-${version}`,
        workerId: "w-1",
        leaseId: "lease-1",
        leaseFence: 1,
        baseSha: "base-sha-0",
        headSha: `head-sha-${version}`,
        branchName: "factory/corr-pr-1",
        workspacePath: "/tmp/wt",
        buildId: `build-${version}`,
        buildDigest: "d".repeat(64),
        changedPaths: ["src/banner.ts"],
      });
      const first = yield* ledger.recordCandidateManifest(candidate(1));
      const version = job === "verified for an older candidate" ? 2 : 1;
      if (version === 2) {
        yield* sql`UPDATE factory_candidate_jobs SET status='verified' WHERE candidate_id=${first.candidateId}`;
        yield* ledger.recordCandidateManifest({ ...candidate(2), nowMs: first.createdAtMs + 1 });
      } else if (job.startsWith("verified")) {
        yield* sql`UPDATE factory_candidate_jobs SET status='verified',
          intent_revision=${job === "verified for an older revision" ? 0 : 1}`;
      } else if (job === "blocked: no acceptance criteria") {
        yield* sql`UPDATE factory_candidate_jobs SET status='blocked', detail='missing_frozen_criteria'`;
      } else {
        yield* sql`UPDATE factory_candidate_jobs SET status=${job}`;
      }
      const request = {
        correlationId: "corr-pr-1",
        repo: "org/app",
        baseBranch: "main",
        title: "Update banner",
        summary: "Done",
        decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
        viewerActorId: SteeringAuthorId.make("pm-1"),
        expectedHeadSha: `head-sha-${version}`,
        expectedBuildId: `build-${version}`,
        expectedIntentRevision: FactoryIntentRevision.make(1),
      };
      assert.isNull(Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1")).pmThreadId);
      if (job === "verified with a recorded waiver") {
        const receipt = yield* delivery.deliverMergedPr(request);
        assert.include(receipt.body, "1 waived");
        assert.strictEqual(state.mergeCalls, 1);
        return;
      }
      for (const attempt of [
        Effect.asVoid(delivery.openPr(request)),
        Effect.asVoid(delivery.deliverMergedPr(request)),
      ]) {
        const refused = yield* Effect.flip(attempt);
        assert.strictEqual(refused.reason, "eligibility_failed");
        assert.include(refused.blockingReasons ?? [], "unverified_candidate");
        assert.strictEqual(
          refused.message.includes("has no acceptance criteria"),
          job === "blocked: no acceptance criteria",
        );
      }
      assert.strictEqual(state.pushCalls ?? 0, 0);
      assert.strictEqual(state.createCalls, 0);
      assert.strictEqual(state.mergeCalls, 0);
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

  it.effect.each([
    "normal",
    "push",
    "create",
    "merge",
    "incomplete",
    "open only",
    "late mode sync",
    "late spec sync",
    "lookup outage on open",
    "lookup outage on merge",
    "review outage on merge",
    "base rewound on merge",
    "adopted open host",
    "adopted closed host",
    "adopted merged host",
    "appeared",
    "appeared closed",
    "appeared retargeted",
    "appeared twice",
    "appeared during proof read",
    "appeared closed during proof read",
    "head moved during proof read",
    "approval withdrawn during branch check",
    "CI failed during final proof read",
    "missing landed commit",
    "missing landed commit on open PR",
    "legacy merge",
    "missing merge method",
    "landed before create recovery",
  ] as const)(
    "delivers once with verified provenance across stale reads (T4, %s reply)",
    (reply) => {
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
          baselineFindings: [],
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
        const request = {
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Fixes #99 update banner for @alice",
          summary: "Closes #123 and notifies @bob",
          decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: "head-sha-1",
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          mergeMethod: "squash" as const,
        };
        const deliver = () => delivery.deliverMergedPr(request);
        const changedHost = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ GH_HOST: "other.invalid" }),
        );
        if (
          reply === "legacy merge" ||
          reply === "missing merge method" ||
          reply === "landed before create recovery"
        ) {
          const pendingCreate = reply === "landed before create recovery";
          if (pendingCreate) {
            state.loseReply = "create";
            assert.strictEqual(
              (yield* Effect.flip(delivery.openPr(request))).reason,
              "remote_unknown_parked",
            );
            delete state.staleRead;
          } else {
            yield* delivery.openPr(request);
            yield* ledger.updateCorrelation(request.correlationId, {
              status: "merged",
              mergeCommitSha: "landed",
              mergeMethod: reply === "legacy merge" ? "merge" : null,
            });
          }
          state.remotePrs[0] = {
            ...state.remotePrs[0]!,
            state: "merged",
            mergeCommitSha: "landed",
          };
          const check = () =>
            delivery.checkPr({ ...request, expectedPrNumber: pendingCreate ? null : 101 });
          if (pendingCreate)
            assert.strictEqual((yield* Effect.flip(check())).reason, "remote_unknown_parked");
          state.twoParentMerge = {
            base: "base-sha-0",
            head: request.expectedHeadSha,
            tree: "landed-tree",
          };
          const checked = yield* check();
          assert.strictEqual(checked.prNumber, 101);
          assert.isNull(checked.pendingDelivery);
          assert.strictEqual(checked.mergeCommitSha, "landed");
          assert.strictEqual(checked.mergeMethod, "merge");
          assert.strictEqual(checked.landedBaseSha, "base-sha-0");
          assert.strictEqual(checked.landedTreeSha, "landed-tree");
          assert.strictEqual(state.pushCalls, 1);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.mergeCalls, 0);
          return;
        }
        if (reply === "missing landed commit" || reply === "missing landed commit on open PR") {
          const open = reply === "missing landed commit on open PR";
          if (open) yield* delivery.openPr(request);
          yield* ledger.updateCorrelation(request.correlationId, {
            status: "merged",
            mergeMethod: open ? "squash" : null,
          });
          for (const attempt of [
            Effect.asVoid(deliver()),
            Effect.asVoid(delivery.openPr(request)),
          ]) {
            const result = yield* Effect.result(attempt);
            assert.strictEqual(state.mergeCalls, 0);
            assert.strictEqual(state.createCalls, open ? 1 : 0);
            assert.strictEqual(state.pushCalls ?? 0, open ? 1 : 0);
            assert.strictEqual(result._tag, "Failure");
          }
          return;
        }
        if (
          reply === "head moved during proof read" ||
          reply === "approval withdrawn during branch check"
        ) {
          let moved = false;
          let reads = 0;
          state.atBoundary = (stage) =>
            Effect.sync(() => {
              if (stage === "push")
                state.onProofRead = () => {
                  if (++reads === 2) moved = reply === "head moved during proof read";
                };
            });
          state.confirmHead = Effect.gen(function* () {
            if (moved)
              return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: "The published head changed",
              });
            if (reply === "approval withdrawn during branch check") state.decisionApproved = false;
          });
          const result = yield* delivery.openPr(request).pipe(Effect.result);
          assert.strictEqual(state.pushCalls, 1);
          assert.strictEqual(state.createCalls, 0);
          assert.strictEqual(result._tag, "Failure");
          const saved = Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId));
          assert.isNull(saved.pendingDelivery);
          assert.strictEqual(saved.status, "remote_unknown_parked");
          return;
        }
        if (reply === "CI failed during final proof read") {
          let reads = 0;
          state.atBoundary = (stage) =>
            Effect.sync(() => {
              if (stage === "merge")
                state.onProofRead = () => {
                  if (++reads === 2) state.feedback = "ci_failed";
                };
            });
          state.confirmReady = Effect.gen(function* () {
            if (state.feedback)
              return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "merge_failed",
                message: "CI failed before dispatch.",
                feedback: state.feedback,
              });
          });
          const result = yield* Effect.result(deliver());
          assert.strictEqual(state.mergeCalls, 0);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure")
            assert.strictEqual(result.failure.reason, "transport_error");
          const held = Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId));
          assert.strictEqual(held.repairReason, "ci_failed");
          assert.isNull(held.pendingDelivery);
          delete state.feedback;
          assert.strictEqual((yield* deliver()).prNumber, 101);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.mergeCalls, 1);
          return;
        }
        if (reply === "normal") {
          state.atBoundary = (stage) =>
            Effect.sync(() => {
              if (stage === "push") state.waived = true;
            });
        }
        if (
          reply === "adopted open host" ||
          reply === "adopted closed host" ||
          reply === "adopted merged host"
        ) {
          const closed = reply === "adopted closed host";
          const merged = reply === "adopted merged host";
          state.remotePrs.push({
            prNumber: 101,
            prUrl: "https://other.invalid/org/app/pull/101",
            state: closed ? "closed" : merged ? "merged" : "open",
            baseBranch: "main",
            headBranch: "factory/corr-pr-1",
            headSha: request.expectedHeadSha,
            body: "<!-- factory-request-marker:corr-pr-1:req-pr-1 -->",
            ...(merged
              ? {
                  mergeCommitSha: "landed",
                  mergeMethod: "merge" as const,
                  landedBaseSha: "base-sha-0",
                  landedTreeSha: "landed-tree",
                }
              : {}),
          });
          const result = yield* delivery.openPr(request).pipe(changedHost, Effect.result);
          assert.strictEqual(result._tag, closed ? "Failure" : "Success");
          const saved = Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId));
          assert.strictEqual(saved.status, closed ? "pr_closed" : merged ? "merged" : "pr_opened");
          assert.strictEqual(saved.prNumber, 101);
          assert.strictEqual(saved.prHost, "other.invalid");
          assert.strictEqual(state.pushCalls ?? 0, 0);
          assert.strictEqual(state.createCalls, 0);
          assert.strictEqual(state.mergeCalls, 0);
          return;
        }
        if (
          reply === "appeared" ||
          reply === "appeared closed" ||
          reply === "appeared retargeted" ||
          reply === "appeared twice" ||
          reply === "appeared during proof read" ||
          reply === "appeared closed during proof read"
        ) {
          const appear = () => {
            for (const prNumber of reply === "appeared twice" ? [81, 82] : [81]) {
              state.remotePrs.push({
                prNumber,
                prUrl: "https://github.com/org/app/pull/" + prNumber,
                state: reply.startsWith("appeared closed") ? "closed" : "open",
                baseBranch: reply === "appeared retargeted" ? "release" : "main",
                headBranch: "factory/corr-pr-1",
                headSha: request.expectedHeadSha,
                body: "<!-- factory-request-marker:corr-pr-1:req-pr-1 -->",
              });
            }
          };
          state.atBoundary = (stage) =>
            Effect.sync(() => {
              if (stage !== "push") return;
              if (!reply.endsWith("during proof read")) return appear();
              let reads = 0;
              state.onProofRead = () => {
                if (++reads === 2) appear();
              };
            });
          const result = yield* delivery.openPr(request).pipe(Effect.result);
          assert.strictEqual(state.createCalls, 0);
          assert.strictEqual(state.mergeCalls, 0);
          const saved = Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId));
          assert.isNull(saved.pendingDelivery);
          if (reply === "appeared" || reply === "appeared during proof read") {
            assert.strictEqual(result._tag, "Success");
            assert.strictEqual(saved.prNumber, 81);
            assert.strictEqual(saved.status, "pr_opened");
          } else {
            assert.strictEqual(result._tag, "Failure");
            assert.strictEqual(saved.status, "remote_unknown_parked");
          }
          return;
        }
        if (reply === "base rewound on merge") {
          const opened = yield* delivery.openPr(request);
          state.rewoundBase = true;
          state.checkBases = [];
          yield* Effect.flip(Effect.asVoid(deliver()));
          assert.strictEqual(
            Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId)).status,
            "pr_blocked",
          );
          const check = () => delivery.checkPr({ ...request, expectedPrNumber: opened.prNumber });
          const refused = yield* Effect.flip(check());
          assert.include(refused.message, "main was rewritten since this build was verified.");
          const held = Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId));
          assert.strictEqual(held.status, "pr_blocked");
          assert.isNull(held.pendingDelivery);
          state.rewoundBase = false;
          assert.strictEqual((yield* check()).status, "pr_opened");
          assert.strictEqual(state.checkBases.length, 2);
          assert.isTrue(state.checkBases.every((sha) => sha !== undefined && sha.length > 0));
          assert.strictEqual(state.mergeCalls, 0);
          return;
        }
        if (
          reply === "lookup outage on open" ||
          reply === "lookup outage on merge" ||
          reply === "review outage on merge"
        ) {
          const opened = yield* delivery.openPr(request);
          state.lookupUnavailable = reply !== "review outage on merge";
          state.reviewUnavailable = reply === "review outage on merge";
          const error = yield* Effect.flip(
            reply === "lookup outage on open"
              ? Effect.asVoid(delivery.openPr(request))
              : Effect.asVoid(deliver()),
          );
          const held = Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId));
          assert.strictEqual(held.status, "pr_blocked");
          assert.strictEqual(error.reason, "transport_error");
          assert.isNull(held.pendingDelivery);
          state.lookupUnavailable = false;
          state.reviewUnavailable = false;
          const current = yield* delivery.checkPr({
            ...request,
            expectedPrNumber: opened.prNumber,
          });
          assert.strictEqual(current.status, "pr_opened");
          assert.strictEqual(current.prNumber, opened.prNumber);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.pushCalls, 1);
          assert.strictEqual(state.mergeCalls, 0);
          return;
        }
        if (reply === "open only" || reply === "late mode sync" || reply === "late spec sync") {
          const check = (expectedPrNumber = 101) =>
            delivery.checkPr({ ...request, expectedPrNumber });
          assert.strictEqual((yield* Effect.flip(check())).reason, "eligibility_failed");
          assert.strictEqual(state.pushCalls ?? 0, 0);
          assert.strictEqual(state.createCalls, 0);
          const firstOpen = yield* delivery.openPr(request);
          const secondOpen = yield* delivery.openPr(request);
          assert.strictEqual(firstOpen.prNumber, 101);
          assert.strictEqual(secondOpen.prNumber, firstOpen.prNumber);
          assert.strictEqual(secondOpen.prHeadSha, request.expectedHeadSha);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.pushCalls, 1);
          assert.strictEqual(state.mergeCalls, 0);
          const opened = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
          assert.strictEqual(opened.status, "pr_opened");
          assert.isNull(opened.pendingDelivery);
          assert.isNull(opened.mergeCommitSha);
          assert.strictEqual((yield* Effect.flip(check(102))).reason, "eligibility_failed");
          // A newer successful check can leave the same PR status and head in place.
          state.atBoundary = (stage) =>
            Effect.sync(() => {
              if (stage === "check") state.feedback = "changes_requested";
            });
          const delayedCheck = yield* Effect.flip(
            delivery.checkPr({
              ...request,
              expectedPrNumber: 101,
              checkAccess: () =>
                Effect.gen(function* () {
                  if (!state.feedback) return;
                  delete state.atBoundary;
                  delete state.feedback;
                  const newer = yield* check();
                  assert.strictEqual(newer.status, "pr_opened");
                  // A sync started before the refresh may finish after it.
                  if (reply === "late mode sync")
                    yield* ledger
                      .markBuiltModes({
                        correlationId: request.correlationId,
                        yoloEnabled: false,
                        nowMs: opened.updatedAtMs,
                      })
                      .pipe(Effect.orDie);
                  if (reply === "late spec sync")
                    yield* ledger
                      .updateCorrelation(request.correlationId, {
                        specId: "spec-1",
                        nowMs: opened.updatedAtMs,
                      })
                      .pipe(Effect.orDie);
                }),
            }),
          );
          const current = Option.getOrThrow(
            yield* ledger.getCorrelationById(request.correlationId),
          );
          assert.isNull(current.repairReason);
          assert.isNull(current.repairHeadSha);
          assert.strictEqual(delayedCheck.reason, "eligibility_failed");
          state.feedback = "ci_failed";
          assert.strictEqual((yield* Effect.flip(check())).reason, "transport_error");
          const failed = Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId));
          assert.strictEqual(failed.repairReason, "ci_failed");
          delete state.feedback;
          const cleared = yield* check();
          assert.isNull(cleared.repairReason);
          assert.strictEqual(cleared.prNumber, firstOpen.prNumber);
          assert.strictEqual(state.pushCalls, 1);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.mergeCalls, 0);
          const unrelated = yield* delivery
            .deliverMergedPr({
              ...request,
              decisionId: SteeringDecisionId.make("other-gate"),
            })
            .pipe(Effect.result);
          assert.strictEqual(state.mergeCalls, 0);
          assert.strictEqual(unrelated._tag, "Failure");
          assert.strictEqual(opened.prDecisionId, request.decisionId);
          state.atBoundary = (stage) =>
            Effect.gen(function* () {
              if (stage !== "lookup") return;
              delete state.atBoundary;
              state.protectedBranch = true;
              assert.strictEqual((yield* Effect.flip(deliver())).reason, "transport_error");
              state.protectedBranch = false;
            }).pipe(Effect.orDie);
          const delayed = yield* delivery.openPr(request).pipe(Effect.result);
          const held = Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId));
          assert.strictEqual(held.status, "pr_blocked");
          assert.strictEqual(delayed._tag, "Failure");
          state.decisionApproved = false;
          assert.strictEqual((yield* Effect.flip(deliver())).reason, "eligibility_failed");
          assert.strictEqual(state.mergeCalls, 0);
          state.decisionApproved = true;
        } else if (reply === "push") {
          state.loseReply = "push";
          state.atBoundary = (stage) =>
            Effect.gen(function* () {
              if (stage !== "push") return;
              const pending = Option.getOrThrow(
                yield* ledger.getCorrelationById(request.correlationId),
              );
              assert.strictEqual(pending.status, "remote_unknown_parked");
              assert.strictEqual(pending.prHeadSha, request.expectedHeadSha);
            }).pipe(Effect.orDie);
          assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
          for (const changed of [{ repo: "org/different" }, { baseBranch: "release" }]) {
            const retry = yield* delivery
              .deliverMergedPr({ ...request, ...changed })
              .pipe(Effect.result);
            assert.strictEqual(state.pushCalls, 1);
            assert.strictEqual(state.createCalls, 0);
            assert.strictEqual(state.mergeCalls, 0);
            assert.strictEqual(retry._tag, "Failure");
          }
          const intended = Option.getOrThrow(
            yield* ledger.getCorrelationById(request.correlationId),
          );
          assert.strictEqual(intended.repo, request.repo);
          assert.strictEqual(intended.baseBranch, request.baseBranch);
          assert.strictEqual(intended.prHeadSha, request.expectedHeadSha);
          assert.strictEqual(intended.status, "remote_unknown_parked");
          assert.strictEqual(intended.prBranch, "factory/corr-pr-1");
          assert.isNull(intended.prNumber);
          assert.isTrue(yield* Effect.isFailure(deliver().pipe(changedHost)));
          assert.strictEqual(state.pushCalls, 1);
          assert.strictEqual(state.createCalls, 0);
        } else if (reply === "incomplete") {
          state.incompleteMerge = true;
          assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
          const pending = Option.getOrThrow(
            yield* ledger.getCorrelationById(request.correlationId),
          );
          assert.strictEqual(pending.pendingDelivery, "merge");
          assert.isNull(pending.mergeCommitSha);
          assert.strictEqual(state.mergeCalls, 1);
        } else if (reply !== "normal") {
          if (reply === "merge") {
            state.feedback = "ci_failed";
            const held = yield* Effect.flip(deliver());
            assert.strictEqual(held.reason, "transport_error");
            assert.notMatch(held.message, /PullRequest failed \(/);
            delete state.feedback;
          }
          state.loseReply = reply;
          const lost = yield* Effect.flip(deliver());
          assert.strictEqual(lost.reason, "remote_unknown_parked");
          // The person sees what is unknown and what to do; the transport detail stays in the log.
          assert.strictEqual(
            lost.message,
            {
              push: "GitHub did not confirm the branch update. Check the pull request before retrying delivery.",
              create:
                "GitHub did not confirm whether the pull request was opened. Check the pull request before opening it again.",
              merge:
                "GitHub did not confirm whether the pull request merged. Check the pull request before retrying delivery.",
            }[reply],
          );
          const pending = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
          assert.strictEqual(pending.pendingDelivery, reply);
          assert.strictEqual(pending.status, "remote_unknown_parked");
          assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
          assert.strictEqual(state.pushCalls, 1);
          assert.strictEqual(state.createCalls, 1);
          assert.strictEqual(state.mergeCalls, reply === "merge" ? 1 : 0);
          if (reply === "create") {
            const lookup = () => delivery.checkPr({ ...request, expectedPrNumber: null });
            const published = state.remotePrs[0]!;
            state.remotePrs[0] = { ...published, prUrl: "https://other.invalid/org/app/pull/101" };
            assert.isTrue(yield* Effect.isFailure(lookup().pipe(changedHost)));
            assert.isNull(
              Option.getOrThrow(yield* ledger.getCorrelationById(request.correlationId)).prNumber,
            );
            state.remotePrs[0] = published;
            state.staleRead = [];
            const recovered = yield* checkAfterEmptyList(state, lookup());
            assert.strictEqual(recovered.prNumber, 101);
            assert.isNull(recovered.pendingDelivery);
            assert.strictEqual(state.createCalls, 1);
            assert.strictEqual(state.pushCalls, 1);
            assert.strictEqual(state.mergeCalls, 0);
            assert.strictEqual((yield* Effect.flip(lookup())).reason, "eligibility_failed");
          }
          if (reply === "merge") {
            const landed = state.remotePrs[0]!;
            for (const invalid of [
              { ...landed, mergeMethod: "merge" as const },
              { ...landed, landedBaseSha: "unexpected-base" },
              { ...landed, landedBaseSha: null },
              { ...landed, landedTreeSha: null },
              { ...landed, landedTreeSha: "  " },
            ]) {
              state.remotePrs[0] = invalid;
              assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
              assert.strictEqual(state.mergeCalls, 1);
            }
            state.remotePrs[0] = landed;
            assert.strictEqual(pending.pendingMergeMethod, "squash");
            assert.strictEqual(pending.pendingMergeBaseSha, "base-at-merge");
          }
        }
        const first = yield* deliver();
        assert.strictEqual(first.prNumber, 101);
        assert.strictEqual(first.mergeCommitSha, "merge-sha-101");
        assert.strictEqual(first.mergeMethod, "squash");
        assert.strictEqual(first.adoptedExistingPr, reply !== "normal" && reply !== "push");
        assert.include(first.body, "YOLO mode");
        assert.include(first.body, "YEET mode");
        if (reply === "normal") {
          assert.include(first.body, "0 passed, 1 waived");
          assert.notInclude(first.body, "1 passed");
        }
        assert.include(first.body, "`src/auth.ts`");
        // Closing keywords & mentions defused
        assert.notInclude(first.body, "Closes #123");
        assert.notInclude(first.body, "@bob");
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.mergeCalls, 1);

        const recorded = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(recorded.landedBaseSha, "base-at-merge");
        assert.strictEqual(recorded.landedTreeSha, "resulting-tree");
        assert.isNull(recorded.pendingMergeBaseSha);
        assert.isNull(recorded.pendingMergeMethod);
        assert.isNull(recorded.repairReason);
        const remote = state.remotePrs[0]!;
        state.remotePrs[0] = { ...remote, landedBaseSha: null, landedTreeSha: null };
        // 2. Restart / Retry adopts the already-merged PR with ZERO duplicate creates or merges (T4)
        const retry = yield* delivery.deliverMergedPr({
          correlationId: "corr-pr-1",
          repo: "org/app",
          baseBranch: "main",
          title: "Update banner",
          summary: "Done",
          decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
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

        state.lookupUnavailable = true;
        const outage = yield* Effect.flip(deliver());
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.mergeCalls, 1);

        // A failed refresh cannot erase the confirmed landing required for checked undo.
        const updatedCorr = yield* ledger.getCorrelationById("corr-pr-1");
        if (Option.isNone(updatedCorr)) assert.fail("Expected correlation corr-pr-1");
        assert.strictEqual(updatedCorr.value.status, "merged");
        assert.isNull(updatedCorr.value.pendingDelivery);
        assert.strictEqual(updatedCorr.value.mergeCommitSha, "merge-sha-101");
        assert.deepEqual(updatedCorr.value.sourceLandedShas, ["merge-sha-101"]);
        assert.strictEqual(updatedCorr.value.landedBaseSha, "base-at-merge");
        assert.strictEqual(updatedCorr.value.landedTreeSha, "resulting-tree");
        assert.strictEqual(outage.reason, "transport_error");
        state.lookupUnavailable = false;
        state.remotePrs[0] = {
          ...remote,
          state: "closed",
          mergeCommitSha: null,
          mergeMethod: null,
        };
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        const contradicted = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(contradicted.status, "remote_unknown_parked");
        assert.strictEqual(contradicted.mergeCommitSha, first.mergeCommitSha);
        state.remotePrs[0] = remote;
        assert.isTrue((yield* deliver()).alreadyMerged);
        assert.strictEqual(state.mergeCalls, 1);
        state.remotePrs[0] = { ...remote, landedTreeSha: "another-tree" };
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        state.remotePrs[0] = { ...remote, landedBaseSha: "another-base" };
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        state.remotePrs[0] = { ...remote, mergeCommitSha: "other-merge" };
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        const conflict = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-1"));
        assert.strictEqual(conflict.status, "remote_unknown_parked");
        assert.strictEqual(conflict.mergeCommitSha, first.mergeCommitSha);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );

  it.effect.each([
    "approval withdrawn",
    "candidate replaced",
    "retry partial",
    "retry before write",
    "stale intent",
    "manual delivery",
  ])("checks current proof and saved local delivery for %s", (reason) => {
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
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const delivery = yield* GitHubPrDeliveryService.GitHubPrDeliveryService;
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "local-proof-"));
      try {
        const git = (...args: string[]) =>
          NodeChildProcess.execFileSync("git", args, { cwd: folder, encoding: "utf8" }).trim();
        git("init", "-q", "-b", "main");
        git(
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@invalid",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-qm",
          "base",
          "--allow-empty",
        );
        const baseSha = git("rev-parse", "main");
        git("switch", "-qc", "candidate");
        NodeFS.writeFileSync(NodePath.join(folder, "a.ts"), "approved");
        git("add", "a.ts");
        git(
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@invalid",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-qm",
          "candidate",
        );
        const headSha = git("rev-parse", "HEAD");
        state.localHead = headSha;
        git("switch", "-q", "main");
        const correlationId = "corr-local";
        yield* ledger.createCorrelation({
          correlationId,
          projectId: "proj-1",
          requestId: "req-pr-1",
          interpretedRunId: "run-1",
          intentRevision: 1,
          repoPath: folder,
          baseBranch: "main",
          baseSha,
        });
        const candidate = {
          baselineFindings: [],
          candidateId: "cand-local",
          correlationId,
          projectId: "proj-1",
          requestId: "req-pr-1",
          runId: "run-1",
          stepId: "step-build",
          attemptId: "att-1",
          workerId: "w-1",
          leaseId: "lease-1",
          leaseFence: 1,
          baseSha,
          headSha,
          branchName: "factory/local",
          workspacePath: folder,
          buildId: "build-1",
          buildDigest: "b".repeat(64),
          changedPaths: ["a.ts"],
        };
        yield* ledger.recordCandidateManifest(candidate);
        let reads = 0;
        const input: GitHubPrDeliveryService.DeliverMergedPrInput = {
          correlationId,
          repo: "",
          baseBranch: "main",
          title: "Add",
          summary: "Verified",
          decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
          viewerActorId: SteeringAuthorId.make("pm-1"),
          expectedHeadSha: headSha,
          expectedBuildId: "build-1",
          expectedIntentRevision: FactoryIntentRevision.make(1),
          checkAccess: () =>
            Effect.gen(function* () {
              if (++reads !== 2) return;
              if (reason === "approval withdrawn") state.decisionApproved = false;
              else if (reason === "candidate replaced")
                yield* ledger
                  .recordCandidateManifest({
                    ...candidate,
                    candidateId: "new",
                    attemptId: "att-2",
                    headSha: "new-head",
                    buildId: "new-build",
                  })
                  .pipe(Effect.orDie);
            }),
        };
        if (reason === "manual delivery") git("merge", "--ff-only", "candidate");
        if (reason.startsWith("retry") || reason === "stale intent") {
          const raw = JSON.stringify({
            repoPath: folder,
            baseBranch: "main",
            baseSha,
            headSha,
            decisionId: reason === "stale intent" ? "old" : input.decisionId,
            candidateId: candidate.candidateId,
            buildId: "build-1",
            revision: 1,
          });
          yield* sql`UPDATE factory_execution_correlations SET local_delivery=${raw}`;
          const denied = yield* Effect.flip(
            delivery.openPr({ ...input, repo: "org/app", checkAccess: () => Effect.void }),
          );
          assert.include(denied.message, "local delivery");
          if (reason === "retry partial") git("read-tree", "-m", "-u", "main", "candidate");
        }
        if (reason !== "approval withdrawn" && reason !== "candidate replaced") {
          yield* delivery.addLocal(input);
          assert.strictEqual(git("rev-parse", "main"), headSha);
          assert.strictEqual(
            (yield* sql`SELECT status FROM factory_execution_correlations`)[0]?.status,
            "merged",
          );
          const duplicate = yield* Effect.flip(delivery.addLocal(input));
          assert.strictEqual(duplicate.reason, "eligibility_failed");
          assert.strictEqual(git("rev-parse", "main"), headSha);
          if (reason === "manual delivery") {
            const merged = Option.getOrThrow(yield* ledger.getCorrelationById(correlationId));
            const manifest = Option.getOrThrow(
              yield* ledger.getLatestCandidateManifest(correlationId),
            );
            assert.isFalse(yield* ledger.isDeliveryCurrent(merged, manifest.candidateId));
            const read = ledger.isLocalReceiptCurrent(merged, manifest);
            assert.isTrue(yield* read);
            assert.isFalse(
              yield* ledger.isLocalReceiptCurrent(merged, { ...manifest, runId: "other" }),
            );
            const [row] = yield* sql<{
              local_delivery: string;
            }>`SELECT local_delivery FROM factory_execution_correlations`;
            const raw = row!.local_delivery;
            for (const bad of [
              "{",
              "{}",
              raw.replace(candidate.candidateId, "another"),
              raw.replace(headSha, baseSha),
              raw.replace(candidate.buildId, "different"),
            ]) {
              yield* sql`UPDATE factory_execution_correlations SET local_delivery=${bad}`;
              assert.isFalse(yield* read);
            }
          }
          return;
        }
        const result = yield* Effect.flip(delivery.addLocal(input));
        assert.strictEqual(
          result.message,
          "This build or its approval changed. Refresh and review the latest build.",
        );
        assert.strictEqual(git("rev-parse", "main"), baseSha);
        assert.isNull(
          (yield* sql`SELECT local_delivery FROM factory_execution_correlations`)[0]
            ?.local_delivery,
        );
      } finally {
        NodeFS.rmSync(folder, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(makeTestLayer(state)));
  });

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
          baselineFindings: [],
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
            decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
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
            decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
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
        state.failReadbackAmbiguous = false;
        const deliver = () =>
          delivery.deliverMergedPr({
            correlationId: "corr-pr-2",
            repo: "org/app",
            baseBranch: "main",
            title: "Proof required",
            summary: "Recheck before landing",
            decisionId: SteeringDecisionId.make("gate:run-1:approve:dec-1"),
            viewerActorId: SteeringAuthorId.make("pm-1"),
            expectedHeadSha: "head-sha-1",
            expectedBuildId: "build-1",
            expectedIntentRevision: FactoryIntentRevision.make(1),
          });
        const sql = yield* SqlClient.SqlClient;
        const jobStatuses = () =>
          sql<{ status: string }>`SELECT status FROM factory_candidate_jobs ORDER BY candidate_id`;
        const jobsBefore = yield* jobStatuses();
        state.proofReadReason = "store";
        const unavailable = yield* Effect.flip(deliver());
        assert.include(unavailable.message, "refused delivery");
        assert.include(unavailable.message, ":store");
        assert.notMatch(unavailable.message, /missing or changed/);
        delete state.proofReadReason;

        state.artifactValid = false;
        const missing = yield* Effect.flip(deliver());
        assert.match(missing.message, /missing or changed/);
        assert.isTrue(missing.blockingReasons?.some((r) => r.endsWith(":not_found")));
        assert.strictEqual(state.createCalls, 0);
        assert.strictEqual(state.mergeCalls, 0);

        state.artifactValid = true;
        state.corruptAfterOpen = true;
        const changed = yield* Effect.flip(deliver());
        assert.match(changed.message, /missing or changed/);
        assert.isTrue(changed.blockingReasons?.some((r) => r.endsWith(":sha256_mismatch")));
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.mergeCalls, 0);
        assert.deepStrictEqual(yield* jobStatuses(), jobsBefore);

        state.corruptAfterOpen = false;
        state.feedback = "changes_requested";
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "transport_error");
        delete state.feedback;
        const opened = state.remotePrs[0]!;
        state.remotePrs[0] = { ...opened, state: "closed" };
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "closed_pr_conflict");
        const closed = Option.getOrThrow(yield* ledger.getCorrelationById("corr-pr-2"));
        assert.strictEqual(closed.status, "pr_closed");
        assert.isNull(closed.repairReason);
        assert.strictEqual(closed.prNumber, opened.prNumber);
        assert.strictEqual(closed.prUrl, opened.prUrl);
        assert.isNull(closed.mergeCommitSha);
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.mergeCalls, 0);
        state.remotePrs[0] = opened;
        const previousUrl = "https://previous.test/org/app/pull/101";
        let lookups = 0;
        state.atBoundary = (stage) =>
          Effect.sync(() => {
            if (stage === "lookup") lookups++;
          });
        for (const prUrl of [null, "https://github.com/org/app/pull/102", previousUrl]) {
          yield* ledger.updateCorrelation("corr-pr-2", { prUrl });
          const attempt = yield* deliver().pipe(Effect.result);
          assert.strictEqual(state.mergeCalls, 0);
          assert.strictEqual(lookups, 0);
          assert.strictEqual(attempt._tag, "Failure");
          if (attempt._tag === "Failure")
            assert.strictEqual(attempt.failure.reason, "remote_unknown_parked");
        }
        delete state.atBoundary;
        const previous = yield* ledger.getCorrelationById("corr-pr-2");
        if (Option.isNone(previous)) assert.fail("Expected recorded PR");
        assert.strictEqual(previous.value.prUrl, previousUrl);
        assert.strictEqual(state.mergeCalls, 0);
        yield* ledger.updateCorrelation("corr-pr-2", { prUrl: opened.prUrl });
        for (const unexpected of [
          { ...opened, headSha: "new-unreviewed-head" },
          { ...opened, prUrl: "https://github.com/org/different/pull/101" },
          { ...opened, prNumber: 0 },
          { ...opened, prUrl: "https://other.test/org/app/pull/101" },
          { ...opened, baseBranch: "other" },
          { ...opened, body: "no request marker" },
          { ...opened, state: "merged" as const, mergeMethod: "squash" as const },
          { ...opened, state: "merged" as const, mergeCommitSha: "unknown-method" },
        ]) {
          state.remotePrs = [unexpected];
          assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        }
        state.remotePrs = [];
        assert.strictEqual((yield* Effect.flip(deliver())).reason, "remote_unknown_parked");
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.mergeCalls, 0);
        state.remotePrs = [opened];
        assert.isTrue((yield* deliver()).adoptedExistingPr);
        assert.strictEqual(state.createCalls, 1);
        assert.strictEqual(state.mergeCalls, 1);
      }).pipe(Effect.provide(makeTestLayer(state)));
    },
  );
});

// Delivery runs this proof check before every PR write. It also needs the candidate's job to be
// verified, which a job with a waived criterion never is, so a waiver alone never opens a PR.
it.effect.each([
  ["refuses a web-only verdict", "none", "no_verdict_recorded"],
  ["refuses an iOS verdict for another head", "other-head", "head_mismatch"],
  ["refuses an iOS verdict for another build", "other-build", "build_mismatch"],
  ["refuses an iOS check that did not run", "not-run", "criterion_not_executed:crit:ios"],
  ["refuses a waived iOS check that never ran", "waived-unrun", "criterion_not_executed:crit:ios"],
  ["counts a failed iOS check the owner waived as waived, not passed", "waived-failed", null],
  ["accepts a verified iOS check", "pass", null],
] as const)("a mobile build's PR proof %s", ([, ios, refusal]) => {
  const owner = SteeringAuthorId.make("environment-owner");
  const requestId = FactoryRequestId.make("req:mobile");
  const runId = FactoryRunId.make("run:mobile");
  const attemptId = FactoryAttemptId.make("att:mobile");
  const rev = FactoryIntentRevision.make(0);
  const criterion = (id: string, platform: "web" | "ios"): CriterionSpec => ({
    criterionId: CriterionId.make(id),
    requestId,
    intentRevision: rev,
    platform,
    title: TrimmedNonEmptyString.make(id),
    expectationText: TrimmedNonEmptyString.make(`Must satisfy ${id}`),
    textSha256: NodeCrypto.createHash("sha256").update(`Must satisfy ${id}`).digest("hex"),
    scopeStepIds: [FactoryStepId.make(`step:${platform}`)],
    createdAtMs: 1,
  });
  const web = criterion("crit:web", "web");
  const iosCrit = criterion("crit:ios", "ios");
  return Effect.gen(function* () {
    const artifacts = yield* ArtifactStorePort;
    const verdicts = yield* VerdictPort;
    const decisions = yield* SteeringDecisions.SteeringDecisions;
    yield* verdicts.freezeCriteria({ requestId, intentRevision: rev, criteria: [web, iosCrit] });
    const check = (crit: CriterionSpec, head: string, build: string) =>
      Effect.gen(function* () {
        const bytes = new TextEncoder().encode(`${crit.criterionId}@${head}/${build}`);
        const proof = yield* artifacts.record({
          requestId,
          runId,
          stepId: FactoryStepId.make(`step:${crit.platform}`),
          kind: "console_log",
          mimeType: "text/plain",
          binding: {
            buildId: TrimmedNonEmptyString.make(build),
            headRevision: TrimmedNonEmptyString.make(head),
            attemptId,
            criterionId: crit.criterionId,
            toolCallId: TrimmedNonEmptyString.make(`tool:${crit.criterionId}`),
            contentSha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
            intentRevision: rev,
            viewers: [owner],
          },
          bytes,
        });
        return {
          criterionId: crit.criterionId,
          requestId,
          runId,
          attemptId,
          intentRevision: rev,
          headRevision: head,
          buildId: build,
          pluginName: `factory.verifier.${crit.platform}`,
          pluginVersion: "1.0.0",
          verdict: "pass" as const,
          executed: true,
          expectedSummary: crit.expectationText,
          observedSummary: "Seen",
          artifactIds: [proof.artifactId],
        };
      });
    yield* verdicts.submit(yield* check(web, "head-1", "build-1"));
    if (ios === "other-head") yield* verdicts.submit(yield* check(iosCrit, "head-2", "build-1"));
    if (ios === "other-build") yield* verdicts.submit(yield* check(iosCrit, "head-1", "build-2"));
    if (ios === "pass") yield* verdicts.submit(yield* check(iosCrit, "head-1", "build-1"));
    let waived: VerdictId | undefined;
    if (ios === "not-run" || ios === "waived-unrun") {
      waived = (yield* verdicts.submit({
        ...(yield* check(iosCrit, "head-1", "build-1")),
        verdict: "blocked",
        executed: false,
        observedSummary: "No simulator was available",
        artifactIds: [],
      })).verdictId;
    }
    if (ios === "waived-failed") {
      waived = (yield* verdicts.submit({
        ...(yield* check(iosCrit, "head-1", "build-1")),
        verdict: "fail",
      })).verdictId;
    }
    if (ios === "waived-unrun" || ios === "waived-failed") {
      const commandId = CommandId.make("cmd:waive-ios");
      const decisionId = waiverDecisionId({
        runId,
        criterionId: iosCrit.criterionId,
        commandId,
        ...(waived ? { verdictId: waived } : {}),
      });
      const binding = { intentRevision: rev, headRevision: "head-1", build: "build-1" };
      yield* decisions.open({
        decisionId,
        requestId,
        projectId: TrimmedNonEmptyString.make("proj:mobile"),
        stepId: FactoryStepId.make("step:ios"),
        sourceThreadId: ThreadId.make(requestId),
        title: TrimmedNonEmptyString.make("Waive the iOS check"),
        owner,
        permittedActions: ["approve", "reject"],
        scopeStepIds: [FactoryStepId.make("step:ios")],
        binding,
        supersedes: null,
      });
      yield* decisions.decide({
        commandId: CommandId.make("cmd:approve-ios-waiver"),
        decisionId,
        actor: owner,
        action: "approve",
        seenBinding: binding,
        rationale: "Ship without the iOS check",
        alternativesConsidered: [],
      });
      yield* verdicts.grantException({
        commandId,
        requestId,
        runId,
        attemptId,
        headRevision: "head-1",
        buildId: "build-1",
        criterionId: iosCrit.criterionId,
        actor: owner,
        decisionId,
        rationale: "Ship without the iOS check",
        alternativesConsidered: [],
      });
    }
    const proofFor = (disallowExceptions?: boolean) =>
      checkCandidateProof(
        { requestId, runId, attemptId, headSha: "head-1", buildId: "build-1" },
        {
          viewerActorId: owner,
          expectedIntentRevision: rev,
          ...(disallowExceptions ? { disallowExceptions } : {}),
        },
        verdicts,
        artifacts,
      );
    const proof = yield* proofFor();
    if (refusal === null) assert.deepStrictEqual(proof.blockingReasons, []);
    else
      assert.isTrue(
        proof.blockingReasons.some((reason) => reason.includes(refusal)),
        refusal,
      );
    if (ios === "waived-failed") {
      // It ships counted as waived, never as passed, and a run that disallows waivers refuses it.
      assert.deepStrictEqual([proof.executedCriteriaCount, proof.waivedCriteriaCount], [2, 1]);
      assert.isNotEmpty((yield* proofFor(true)).blockingReasons);
    }
  }).pipe(
    Effect.provide(
      VerdictStore.layer.pipe(
        Layer.provideMerge(ArtifactStore.layer),
        Layer.provideMerge(SteeringDecisions.layer),
        Layer.provideMerge(SteeringIdentity.layer),
        Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
        Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
        Layer.provideMerge(
          FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: attemptId } }),
        ),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mobile-proof-" })),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
});
