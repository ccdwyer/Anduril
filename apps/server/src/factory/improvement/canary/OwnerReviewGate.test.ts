import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { FailureClusterId, type ProposalId } from "@t3tools/contracts/factoryImprovement";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeFakeAuditLogPort, makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { makeFakeFPorts } from "../fakes/FakeImprovementPorts.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { runEvaluationMigrations } from "../evaluation/EvaluationMigrations.ts";
import {
  type MatchedCaseOutcome,
  makeLayer as makeOfflineEvaluatorLayer,
} from "../evaluation/OfflineEvaluator.ts";
import {
  OwnerReviewGate,
  layer as ownerReviewGateLayer,
  layerWith as ownerReviewGateLayerWith,
} from "./OwnerReviewGate.ts";
import { makeFakeDatasetCaseEvaluator } from "../fakes/FakeCaseEvaluators.ts";

const PROJECT_A = ProjectId.make("proj-owner-gate");
const PROJECT_CANARY = ProjectId.make("proj-owner-canary");
const OWNER = SteeringAuthorId.make("owner-1");
const PM = SteeringAuthorId.make("pm-1");
const DEV = SteeringAuthorId.make("dev-1");
const GATE_APPROVER = SteeringAuthorId.make("approver-1");

/** Turns a report back into one recorded before replay checks; the returned effect restores it. */
const asPreReplayReport = Effect.fn("asPreReplayReport")(function* (
  evalId: string,
  strip: "case_set_hash" | "trials",
) {
  const sql = yield* SqlClient.SqlClient;
  const [run] = yield* sql<{ readonly case_set_sha256: string }>`
    SELECT case_set_sha256 FROM factory_offline_eval_runs WHERE eval_id = ${evalId}
  `;
  const [pair] = yield* sql<{ readonly case_id: string; readonly case_diff_json: string }>`
    SELECT case_id, case_diff_json FROM factory_offline_eval_case_pairs
    WHERE eval_id = ${evalId} ORDER BY case_id LIMIT 1
  `;
  if (strip === "case_set_hash") {
    yield* sql`UPDATE factory_offline_eval_runs SET case_set_sha256 = NULL WHERE eval_id = ${evalId}`;
  } else {
    yield* sql`
      UPDATE factory_offline_eval_case_pairs
      SET case_diff_json = json_remove(case_diff_json, '$.baselineTrial', '$.candidateTrial')
      WHERE eval_id = ${evalId} AND case_id = ${pair!.case_id}
    `;
  }
  return sql`
    UPDATE factory_offline_eval_runs SET case_set_sha256 = ${run!.case_set_sha256} WHERE eval_id = ${evalId}
  `.pipe(
    Effect.andThen(
      sql`
        UPDATE factory_offline_eval_case_pairs SET case_diff_json = ${pair!.case_diff_json}
        WHERE eval_id = ${evalId} AND case_id = ${pair!.case_id}
      `,
    ),
    Effect.asVoid,
  );
});

describe("OwnerReviewGate (F-8)", () => {
  it.effect(
    "enforces owner-only authority, blocks non-passing offline evals, validates cross-project scope, and records audit entries",
    () => {
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_A, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_A, PM, ["pm"]);
      orgPolicy.setActorRoles(PROJECT_A, DEV, ["developer"]);
      orgPolicy.setActorRoles(PROJECT_A, GATE_APPROVER, ["gate_approver"]);

      const auditLog = makeFakeAuditLogPort();
      const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const baseLayer = Layer.mergeAll(
        sqlLayer,
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
        orgPolicy.layer,
        auditLog.layer,
      );
      const evalLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );
      const fullLayer = Layer.provideMerge(ownerReviewGateLayer, evalLayer);

      return Effect.gen(function* () {
        yield* runEvaluationMigrations();
        const dataSplit = yield* DataSplitPort;
        const proposalStore = yield* ProposalStorePort;
        const evaluator = yield* OfflineEvalPort;
        const gate = yield* OwnerReviewGate;
        const audit = yield* AuditLogPort;

        const split = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_A,
          proposalFormationRunIds: [FactoryRunId.make("run-f1"), FactoryRunId.make("run-f2")],
          heldOutEvalRunIds: [
            FactoryRunId.make("run-e1"),
            FactoryRunId.make("run-e2"),
            FactoryRunId.make("run-e3"),
            FactoryRunId.make("run-e4"),
            FactoryRunId.make("run-e5"),
          ],
          canaryProjectIds: [PROJECT_CANARY],
          nowMs: 1_000,
        });

        const singleScopeProposal = yield* proposalStore.createProposal({
          projectId: PROJECT_A,
          clusterId: FailureClusterId.make("cluster:single"),
          splitManifestId: split.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "verifier",
          candidatePatchJson: { retryDelayMs: 500 },
          sourceRunIds: [FactoryRunId.make("run-f1")],
          requestedScope: "single_project",
          createdBy: PM,
          nowMs: 2_000,
        });

        // Inconclusive eval MUST block approval.
        casesByProposal.set(singleScopeProposal.proposalId, [
          {
            caseId: "run-e1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.8,
          },
        ]);
        const inconclusiveEval = yield* evaluator.evaluateProposal({
          proposalId: singleScopeProposal.proposalId,
          minRequiredCases: 5,
          nowMs: 3_000,
        });
        assert.strictEqual(inconclusiveEval.verdict, "inconclusive");

        const inconclusiveApproveErr = yield* Effect.flip(
          gate.recordOwnerDecision({
            projectId: PROJECT_A,
            proposalId: singleScopeProposal.proposalId,
            evalId: inconclusiveEval.evalId,
            ownerId: OWNER,
            decision: "approve",
            allowedScope: "single_project",
            rationale: "Try approving sparse data",
            nowMs: 3_100,
          }),
        );
        assert.strictEqual(inconclusiveApproveErr.reason, "eval_not_passed");

        // False-pass increase eval MUST block approval.
        casesByProposal.set(singleScopeProposal.proposalId, [
          {
            caseId: "run-e1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: false, // false pass!
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
          {
            caseId: "run-e2",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
          {
            caseId: "run-e3",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
          {
            caseId: "run-e4",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
          {
            caseId: "run-e5",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.5,
          },
        ]);
        const falsePassEval = yield* evaluator.evaluateProposal({
          proposalId: singleScopeProposal.proposalId,
          minRequiredCases: 5,
          nowMs: 4_000,
        });
        assert.strictEqual(falsePassEval.verdict, "fail_false_pass_increase");

        const falsePassApproveErr = yield* Effect.flip(
          gate.recordOwnerDecision({
            projectId: PROJECT_A,
            proposalId: singleScopeProposal.proposalId,
            evalId: falsePassEval.evalId,
            ownerId: OWNER,
            decision: "approve",
            allowedScope: "single_project",
            rationale: "Try approving false pass regression",
            nowMs: 4_100,
          }),
        );
        assert.strictEqual(falsePassApproveErr.reason, "eval_not_passed");

        // Now run a passing 5-case evaluation.
        casesByProposal.set(singleScopeProposal.proposalId, [
          {
            caseId: "run-e1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-e2",
            baselinePassed: false,
            candidatePassed: false,
            groundTruthPassed: false,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-e3",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-e4",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-e5",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
        ]);
        const passEval = yield* evaluator.evaluateProposal({
          proposalId: singleScopeProposal.proposalId,
          minRequiredCases: 5,
          nowMs: 5_000,
        });
        assert.strictEqual(passEval.verdict, "pass");

        // A pass recorded before replay checks, with no case-set hash or trial records, is refused.
        for (const strip of ["case_set_hash", "trials"] as const) {
          const restore = yield* asPreReplayReport(passEval.evalId, strip);
          const preReplayErr = yield* Effect.flip(
            gate.recordOwnerDecision({
              projectId: PROJECT_A,
              proposalId: singleScopeProposal.proposalId,
              evalId: passEval.evalId,
              ownerId: OWNER,
              decision: "approve",
              allowedScope: "single_project",
              rationale: "Approve an evaluation from before replay checks",
              nowMs: 5_050,
            }),
          );
          assert.strictEqual(preReplayErr.reason, "eval_not_passed");
          yield* restore;
        }

        // Non-owner roles (pm, developer, gate_approver) MUST be refused.
        for (const nonOwner of [PM, DEV, GATE_APPROVER]) {
          const authErr = yield* Effect.flip(
            gate.recordOwnerDecision({
              projectId: PROJECT_A,
              proposalId: singleScopeProposal.proposalId,
              evalId: passEval.evalId,
              ownerId: nonOwner,
              decision: "approve",
              allowedScope: "single_project",
              rationale: "Unauthorized attempt",
              nowMs: 5_100,
            }),
          );
          assert.strictEqual(authErr.reason, "not_permitted");
        }

        // Cannot widen single_project proposal to cross_project_sanitized.
        const widenErr = yield* Effect.flip(
          gate.recordOwnerDecision({
            projectId: PROJECT_A,
            proposalId: singleScopeProposal.proposalId,
            evalId: passEval.evalId,
            ownerId: OWNER,
            decision: "approve",
            allowedScope: "cross_project_sanitized",
            rationale: "Attempt scope escalation",
            nowMs: 5_200,
          }),
        );
        assert.strictEqual(widenErr.reason, "invalid_input");

        // Owner approving single_project on passing eval succeeds & records audit log.
        const approved = yield* gate.recordOwnerDecision({
          projectId: PROJECT_A,
          proposalId: singleScopeProposal.proposalId,
          evalId: passEval.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "single_project",
          rationale: "Verified 0 false passes across 5 held-out cases.",
          nowMs: 6_000,
        });
        assert.strictEqual(approved.decision, "approve");
        assert.strictEqual(approved.allowedScope, "single_project");

        const loaded = yield* gate.getOwnerDecision(singleScopeProposal.proposalId);
        assert.isTrue(Option.isSome(loaded));
        assert.deepStrictEqual(Option.getOrThrow(loaded), approved);

        const auditEvents = yield* audit.query({ category: "approval", projectId: PROJECT_A });
        assert.strictEqual(auditEvents.length, 1);
        assert.strictEqual(auditEvents[0]?.entityId, singleScopeProposal.proposalId);

        casesByProposal.set(singleScopeProposal.proposalId, []);
        yield* evaluator.evaluateProposal({
          proposalId: singleScopeProposal.proposalId,
          nowMs: 6200,
        });
        for (const decision of ["approve", "reject"] as const) {
          const stale = yield* Effect.flip(
            gate.recordOwnerDecision({
              ...approved,
              projectId: PROJECT_A,
              decision,
              nowMs: 6300,
            }),
          );
          assert.strictEqual(stale.reason, "eval_not_passed");
        }
        assert.deepStrictEqual(
          Option.getOrThrow(yield* gate.getOwnerDecision(singleScopeProposal.proposalId)),
          approved,
        );

        // R2-S4-26: Owner cannot self-approve a proposal they authored themselves.
        const selfAuthoredProposal = yield* proposalStore.createProposal({
          projectId: PROJECT_A,
          clusterId: FailureClusterId.make("cluster:self"),
          splitManifestId: split.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "verifier",
          candidatePatchJson: { retryDelayMs: 750 },
          sourceRunIds: [FactoryRunId.make("run-f1")],
          requestedScope: "single_project",
          createdBy: OWNER,
          nowMs: 6_500,
        });
        casesByProposal.set(selfAuthoredProposal.proposalId, [
          {
            caseId: "run-e1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-e2",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-e3",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-e4",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          {
            caseId: "run-e5",
            baselinePassed: true,
            candidatePassed: true,
            groundTruthPassed: true,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
        ]);
        const selfEval = yield* evaluator.evaluateProposal({
          proposalId: selfAuthoredProposal.proposalId,
          minRequiredCases: 5,
          nowMs: 6_600,
        });
        const selfApproveErr = yield* Effect.flip(
          gate.recordOwnerDecision({
            projectId: PROJECT_A,
            proposalId: selfAuthoredProposal.proposalId,
            evalId: selfEval.evalId,
            ownerId: OWNER,
            decision: "approve",
            allowedScope: "single_project",
            rationale: "Attempt self-approval",
            nowMs: 6_700,
          }),
        );
        assert.strictEqual(selfApproveErr.reason, "not_permitted");

        assert.isDefined(ownerReviewGateLayerWith);
      }).pipe(Effect.provide(fullLayer));
    },
  );
});
