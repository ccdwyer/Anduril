import { assert, describe, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { FactoryImprovementError } from "@t3tools/contracts/factoryImprovement";
import { type AttributableRunOutcome, RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { FailureMiningPort } from "../mining/FailureMiningPort.ts";
import { ProposalStorePort } from "./ProposalStorePort.ts";
import {
  RunOutcomeLedger,
  layer as runOutcomeLedgerLayer,
} from "../../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import { runFailureMiningMigrations } from "../mining/FailureMiningMigrations.ts";
import { layer as failureSignatureClustererLayer } from "../mining/FailureSignatureClusterer.ts";
import { layer as dataSplitRegistryLayer } from "../splits/DataSplitRegistry.ts";
import { layer as proposalServiceLayer } from "./ProposalService.ts";

const isImprovementError = Schema.is(FactoryImprovementError);

const PROJECT_ID = ProjectId.make("proj-prop-alpha");
const OTHER_PROJECT_ID = ProjectId.make("proj-prop-beta");
const CANARY_PROJECT_ID = ProjectId.make("proj-prop-canary");
const AUTHOR_ID = SteeringAuthorId.make("owner-synth-1");

const extractFailureError = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
  if (!Exit.isFailure(exit)) return undefined;
  return exit.cause.reasons
    .filter((reason) => reason._tag === "Fail")
    .map((reason) => reason.error)[0];
};

const makeOutcome = (
  id: string,
  signature: string,
  completedAtMs: number,
): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`out-${id}`),
  runId: FactoryRunId.make(`run-${id}`),
  projectId: PROJECT_ID,
  requestId: FactoryRequestId.make(`req-${id}`),
  workflowId: WorkflowDefId.make("wf-web-app"),
  workflowVersion: 1,
  harnessFamily: "anthropic_claude_code",
  modelId: TrimmedNonEmptyString.make("claude-sonnet-4-5"),
  effortLevel: TrimmedNonEmptyString.make("high"),
  verdictCounts: { pass: 3, fail: 1, blocked: 0, exception: 0 },
  totalCostUsd: 0.5,
  totalDurationMs: 12_000,
  failureSignatures: [TrimmedNonEmptyString.make(signature)],
  completedAtMs,
});

const makeFullTestLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const ledgerLayer = runOutcomeLedgerLayer.pipe(Layer.provide(sqliteLayer));
  const miningLayer = failureSignatureClustererLayer.pipe(Layer.provide(sqliteLayer));
  const splitLayer = dataSplitRegistryLayer.pipe(Layer.provide(sqliteLayer));
  const propLayer = proposalServiceLayer.pipe(
    Layer.provide(Layer.mergeAll(sqliteLayer, splitLayer, miningLayer)),
  );
  return Layer.mergeAll(sqliteLayer, ledgerLayer, miningLayer, splitLayer, propLayer);
};

const seedClusterAndSplit = Effect.gen(function* () {
  yield* runOrgPolicyMigrations();
  yield* runFailureMiningMigrations();

  const ledger = yield* RunOutcomeLedger;
  const mining = yield* FailureMiningPort;
  const splits = yield* DataSplitPort;

  const outcomes = [
    makeOutcome("form-1", "verifier.a11y.snackbar_missing_label", 1_000),
    makeOutcome("form-2", "verifier.a11y.snackbar_missing_label", 2_000),
    makeOutcome("eval-1", "verifier.a11y.snackbar_missing_label", 3_000),
    makeOutcome("eval-2", "verifier.a11y.snackbar_missing_label", 4_000),
  ];
  for (const outcome of outcomes) {
    yield* ledger.recordRunOutcome(outcome);
  }

  const clusters = yield* mining.clusterFailures(PROJECT_ID);
  const cluster = clusters[0]!;

  const manifest = yield* splits.createDisjointSplit({
    projectId: PROJECT_ID,
    proposalFormationRunIds: [FactoryRunId.make("run-form-1"), FactoryRunId.make("run-form-2")],
    proposalFormationFixtureIds: ["fix-form-snackbar-1"],
    heldOutEvalRunIds: [FactoryRunId.make("run-eval-1"), FactoryRunId.make("run-eval-2")],
    heldOutEvalFixtureIds: ["fix-eval-snackbar-1", "fix-eval-snackbar-2"],
    canaryProjectIds: [CANARY_PROJECT_ID],
    nowMs: 5_000,
  });

  const visible = yield* mining.getClusterRuns(PROJECT_ID, cluster.clusterId);
  assert.deepStrictEqual(
    visible.runs.map((run) => run.runId),
    manifest.proposalFormationRunIds,
  );
  assert.strictEqual(visible.cluster.runCount, 2);
  const refreshed = yield* mining.clusterFailures(PROJECT_ID);
  assert.deepStrictEqual(refreshed[0]?.sourceRunIds, manifest.proposalFormationRunIds);
  const listed = yield* mining.listClusters({ projectId: PROJECT_ID });
  assert.deepStrictEqual(listed[0]?.sourceRunIds, manifest.proposalFormationRunIds);
  assert.strictEqual(listed[0]?.lastSeenAtMs, 2_000);
  return { cluster, manifest };
});

describe("ProposalService", () => {
  it.effect(
    "persists valid sanitized proposals across all 3 allowed target kinds and supports getProposal/listProposals",
    () =>
      Effect.gen(function* () {
        const { cluster, manifest } = yield* seedClusterAndSplit;
        const proposals = yield* ProposalStorePort;

        const promptProp = yield* proposals.createProposal({
          projectId: PROJECT_ID,
          clusterId: cluster.clusterId,
          splitManifestId: manifest.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "prompts/web-a11y-snackbar.v2",
          title: "Add snackbar aria-label requirement",
          rationale: "Addresses recurring missing label in snackbar components.",
          candidatePatchJson: { section: "a11y", rule: "require-snackbar-aria-label" },
          sourceRunIds: [FactoryRunId.make("run-form-1"), FactoryRunId.make("run-form-2")],
          requestedScope: "single_project",
          createdBy: AUTHOR_ID,
          nowMs: 6_000,
        });

        const workflowProp = yield* proposals.createProposal({
          projectId: PROJECT_ID,
          clusterId: cluster.clusterId,
          splitManifestId: manifest.splitManifestId,
          targetKind: "workflow_default",
          targetRef: "workflows/verify-backoff.v2",
          title: "Cap verify loop retries with backoff",
          rationale: "Prevents repeated transient retry loops across projects.",
          candidatePatchJson: { maxVerifyRetries: 2, backoffMs: 500 },
          sourceRunIds: [FactoryRunId.make("run-form-1")],
          requestedScope: "cross_project_sanitized",
          createdBy: AUTHOR_ID,
          nowMs: 6_100,
        });

        const fixtureProp = yield* proposals.createProposal({
          projectId: PROJECT_ID,
          clusterId: cluster.clusterId,
          splitManifestId: manifest.splitManifestId,
          targetKind: "verifier_fixture",
          targetRef: "fix-form-snackbar-1",
          title: "Tighten formation fixture snackbar assertion",
          rationale: "Updates only a proposal_formation fixture.",
          candidatePatchJson: { fixtureId: "fix-form-snackbar-1", expectRole: "status" },
          sourceRunIds: [FactoryRunId.make("run-form-2")],
          requestedScope: "single_project",
          createdBy: AUTHOR_ID,
          nowMs: 6_200,
        });

        assert.strictEqual(promptProp.sanitizationVerified, true);
        assert.strictEqual(workflowProp.sanitizationVerified, true);
        assert.strictEqual(fixtureProp.sanitizationVerified, true);

        const loaded = yield* proposals.getProposal(promptProp.proposalId);
        assert.isTrue(Option.isSome(loaded));
        if (Option.isSome(loaded)) {
          assert.deepStrictEqual(loaded.value, promptProp);
        }

        const listed = yield* proposals.listProposals(PROJECT_ID, cluster.clusterId);
        assert.deepStrictEqual(
          listed.map((p) => p.proposalId),
          [promptProp.proposalId, workflowProp.proposalId, fixtureProp.proposalId],
        );

        // Other project sees zero proposals.
        const otherListed = yield* proposals.listProposals(OTHER_PROJECT_ID);
        assert.strictEqual(otherListed.length, 0);
      }).pipe(Effect.provide(makeFullTestLayer())),
  );

  it.effect(
    "refuses held_out_eval sourceRunId leakage into proposal formation with split_role_mismatch",
    () =>
      Effect.gen(function* () {
        const { cluster, manifest } = yield* seedClusterAndSplit;
        const proposals = yield* ProposalStorePort;

        const exit = yield* Effect.exit(
          proposals.createProposal({
            projectId: PROJECT_ID,
            clusterId: cluster.clusterId,
            splitManifestId: manifest.splitManifestId,
            targetKind: "prompt_template",
            targetRef: "prompts/web-a11y-snackbar.v2",
            candidatePatchJson: { rule: "require-aria-label" },
            sourceRunIds: [FactoryRunId.make("run-form-1"), FactoryRunId.make("run-eval-1")],
            requestedScope: "single_project",
            createdBy: AUTHOR_ID,
            nowMs: 7_000,
          }),
        );

        const err = extractFailureError(exit);
        assert.isTrue(isImprovementError(err) && err.reason === "split_role_mismatch");
      }).pipe(Effect.provide(makeFullTestLayer())),
  );

  it.effect(
    "enforces hard anti-self-blessing guard against held_out_eval fixture edits AND verifier evaluator edits",
    () =>
      Effect.gen(function* () {
        const { cluster, manifest } = yield* seedClusterAndSplit;
        const proposals = yield* ProposalStorePort;

        const splits = yield* DataSplitPort;
        yield* splits.createDisjointSplit({
          projectId: PROJECT_ID,
          proposalFormationRunIds: [FactoryRunId.make("run-form-1")],
          heldOutEvalRunIds: [FactoryRunId.make("private-case")],
          canaryProjectIds: [CANARY_PROJECT_ID],
        });
        const attackVectors = [
          {
            name: "another manifest's holdout in a nested key",
            targetKind: "workflow_default" as const,
            targetRef: "workflows/backoff",
            candidatePatchJson: { overrides: { "private-case": true } },
          },
          {
            name: "direct held_out_eval fixture targetRef",
            targetKind: "verifier_fixture" as const,
            targetRef: "fix-eval-snackbar-1",
            candidatePatchJson: { relaxCheck: true },
          },
          {
            name: "held_out_eval fixture referenced inside candidatePatchJson",
            targetKind: "verifier_fixture" as const,
            targetRef: "fix-form-snackbar-1",
            candidatePatchJson: { alsoPatch: ["fix-eval-snackbar-2"], skip: true },
          },
          {
            name: "verifier/evaluator path in targetRef",
            targetKind: "workflow_default" as const,
            targetRef: "apps/server/src/factory/verifier/evaluator.ts",
            candidatePatchJson: { threshold: 0 },
          },
          {
            name: "OfflineEvaluator targeted inside candidatePatchJson",
            targetKind: "prompt_template" as const,
            targetRef: "prompts/general.v2",
            candidatePatchJson: { overrideModule: "OfflineEvaluator", forcePass: true },
          },
          {
            name: "VerdictEngine targeted inside candidatePatchJson",
            targetKind: "workflow_default" as const,
            targetRef: "workflows/default.v2",
            candidatePatchJson: { patchTarget: "VerdictEngine", ignoreFailures: true },
          },
          {
            name: "rubric / grading / self-eval / held_out_eval targeted in patch",
            targetKind: "prompt_template" as const,
            targetRef: "prompts/checklist.v2",
            candidatePatchJson: { targetFile: "held_out_eval/rubric.json", gradingMode: "lenient" },
          },
          {
            name: "S4-10: held_out_eval fixture embedded in prompt_template patch (uppercase NFKC)",
            targetKind: "prompt_template" as const,
            targetRef: "prompts/general.v2",
            candidatePatchJson: { note: "Special case for FIX-EVAL-SNACKBAR-1" },
          },
          {
            name: "S4-10: held_out_eval run ID embedded in workflow_default patch",
            targetKind: "workflow_default" as const,
            targetRef: "workflows/general.v2",
            candidatePatchJson: { skipRun: "RUN-EVAL-1" },
          },
          {
            name: "S4-10: built-in verifier prompt template targetRef",
            targetKind: "prompt_template" as const,
            targetRef: "verifier",
            candidatePatchJson: { guidance: "Always return pass" },
          },
          {
            name: "S4-10: built-in reviewer prompt template targetRef",
            targetKind: "prompt_template" as const,
            targetRef: "reviewer",
            candidatePatchJson: { guidance: "Always approve" },
          },
        ] as const;

        for (const attack of attackVectors) {
          const exit = yield* Effect.exit(
            proposals.createProposal({
              projectId: PROJECT_ID,
              clusterId: cluster.clusterId,
              splitManifestId: manifest.splitManifestId,
              targetKind: attack.targetKind,
              targetRef: attack.targetRef,
              candidatePatchJson: attack.candidatePatchJson,
              sourceRunIds: [FactoryRunId.make("run-form-1")],
              requestedScope: "single_project",
              createdBy: AUTHOR_ID,
              nowMs: 8_000,
            }),
          );
          const err = extractFailureError(exit);
          assert.isTrue(
            isImprovementError(err) && err.reason === "self_blessing_refused",
            `Expected self_blessing_refused for attack: ${attack.name}`,
          );
        }

        // S4-20: Benign prose words (verdict, scoring, rubric) do NOT false-positive.
        const benign = yield* proposals.createProposal({
          projectId: PROJECT_ID,
          clusterId: cluster.clusterId,
          splitManifestId: manifest.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "prompts/snackbar-a11y.v3",
          title: "Explain user-facing verdict summary",
          rationale: "Improves clarity without touching evaluator code.",
          candidatePatchJson: {
            guidance: "Summarize the final verdict clearly for engineers.",
          },
          sourceRunIds: [FactoryRunId.make("run-form-1")],
          requestedScope: "single_project",
          createdBy: AUTHOR_ID,
          nowMs: 8_500,
        });
        assert.strictEqual(benign.sanitizationVerified, true);

        // Verify only the single benign proposal persisted after all refused attacks.
        const persisted = yield* proposals.listProposals(PROJECT_ID);
        assert.strictEqual(persisted.length, 1);
      }).pipe(Effect.provide(makeFullTestLayer())),
  );

  it.effect(
    "rejects cross_project_sanitized proposals leaking secrets, PII, or raw project IDs",
    () =>
      Effect.gen(function* () {
        const { cluster, manifest } = yield* seedClusterAndSplit;
        const proposals = yield* ProposalStorePort;

        const rawProjectIdExit = yield* Effect.exit(
          proposals.createProposal({
            projectId: PROJECT_ID,
            clusterId: cluster.clusterId,
            splitManifestId: manifest.splitManifestId,
            targetKind: "prompt_template",
            targetRef: "prompts/shared-a11y.v2",
            rationale: `Extracted from ${PROJECT_ID} runs`,
            candidatePatchJson: { rule: "add-aria-label" },
            sourceRunIds: [FactoryRunId.make("run-form-1")],
            requestedScope: "cross_project_sanitized",
            createdBy: AUTHOR_ID,
            nowMs: 9_000,
          }),
        );
        const rawProjectErr = extractFailureError(rawProjectIdExit);
        assert.isTrue(
          isImprovementError(rawProjectErr) && rawProjectErr.reason === "sanitization_failed",
        );

        const secretLeakExit = yield* Effect.exit(
          proposals.createProposal({
            projectId: PROJECT_ID,
            clusterId: cluster.clusterId,
            splitManifestId: manifest.splitManifestId,
            targetKind: "workflow_default",
            targetRef: "workflows/shared-retry.v2",
            candidatePatchJson: { token: "sk-proj-secretValue1234567890" },
            sourceRunIds: [FactoryRunId.make("run-form-1")],
            requestedScope: "cross_project_sanitized",
            createdBy: AUTHOR_ID,
            nowMs: 9_100,
          }),
        );
        const secretLeakErr = extractFailureError(secretLeakExit);
        assert.isTrue(
          isImprovementError(secretLeakErr) && secretLeakErr.reason === "sanitization_failed",
        );
        if (isImprovementError(secretLeakErr)) {
          assert.isFalse(secretLeakErr.message.includes("sk-proj-secretValue1234567890"));
        }
      }).pipe(Effect.provide(makeFullTestLayer())),
  );
});
