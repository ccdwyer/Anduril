import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { FactoryImprovementError, SplitManifestId } from "@t3tools/contracts/factoryImprovement";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { DataSplitPort } from "./DataSplitPort.ts";
import { runFailureMiningMigrations } from "../mining/FailureMiningMigrations.ts";
import {
  computeSplitManifestSha256,
  layer as dataSplitRegistryLayer,
} from "./DataSplitRegistry.ts";

const isImprovementError = Schema.is(FactoryImprovementError);

const PROJECT_ID = ProjectId.make("proj-split-test");
const CANARY_A = ProjectId.make("proj-canary-a");
const CANARY_B = ProjectId.make("proj-canary-b");

const extractFailureError = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
  if (!Exit.isFailure(exit)) return undefined;
  return exit.cause.reasons
    .filter((reason) => reason._tag === "Fail")
    .map((reason) => reason.error)[0];
};

const makeTestLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.mergeAll(sqliteLayer, dataSplitRegistryLayer.pipe(Layer.provide(sqliteLayer)));
};

describe("DataSplitRegistry", () => {
  it.effect(
    "creates an immutable 3-way disjoint split with deterministic SHA-256 and enforces assertEntityInRole",
    () =>
      Effect.gen(function* () {
        yield* runFailureMiningMigrations();
        const splits = yield* DataSplitPort;
        const sql = yield* SqlClient.SqlClient;

        const manifest = yield* splits.createDisjointSplit({
          projectId: PROJECT_ID,
          proposalFormationRunIds: [
            FactoryRunId.make("run-form-1"),
            FactoryRunId.make("run-form-2"),
          ],
          proposalFormationFixtureIds: ["fix-form-1"],
          heldOutEvalRunIds: [FactoryRunId.make("run-eval-1"), FactoryRunId.make("run-eval-2")],
          heldOutEvalFixtureIds: ["fix-eval-1", "fix-eval-2"],
          canaryProjectIds: [CANARY_A],
          nowMs: 10_000,
        });

        assert.strictEqual(manifest.projectId, PROJECT_ID);
        assert.strictEqual(manifest.createdAtMs, 10_000);
        assert.strictEqual(manifest.manifestSha256.length, 64);
        assert.strictEqual(
          manifest.manifestSha256,
          computeSplitManifestSha256(PROJECT_ID, manifest.members),
        );

        // Reload via getSplit matches exactly.
        const loadedOpt = yield* splits.getSplit(manifest.splitManifestId);
        assert.isTrue(Option.isSome(loadedOpt));
        if (Option.isSome(loadedOpt)) {
          assert.deepStrictEqual(loadedOpt.value, manifest);
        }

        // Valid role assertions succeed.
        yield* splits.assertEntityInRole(
          manifest.splitManifestId,
          "run",
          "run-form-1",
          "proposal_formation",
        );
        yield* splits.assertEntityInRole(
          manifest.splitManifestId,
          "fixture",
          "fix-eval-1",
          "held_out_eval",
        );
        yield* splits.assertEntityInRole(
          manifest.splitManifestId,
          "project",
          CANARY_A,
          "canary_project",
        );

        // Wrong role assertion fails with split_role_mismatch.
        const wrongRole = yield* Effect.exit(
          splits.assertEntityInRole(
            manifest.splitManifestId,
            "run",
            "run-eval-1",
            "proposal_formation",
          ),
        );
        const wrongRoleErr = extractFailureError(wrongRole);
        assert.isTrue(
          isImprovementError(wrongRoleErr) && wrongRoleErr.reason === "split_role_mismatch",
        );

        // Missing entity fails with split_role_mismatch.
        const missingEntity = yield* Effect.exit(
          splits.assertEntityInRole(
            manifest.splitManifestId,
            "run",
            "run-unassigned",
            "proposal_formation",
          ),
        );
        const missingEntityErr = extractFailureError(missingEntity);
        assert.isTrue(
          isImprovementError(missingEntityErr) && missingEntityErr.reason === "split_role_mismatch",
        );

        // Missing manifest fails with not_found.
        const missingManifest = yield* Effect.exit(
          splits.assertEntityInRole(
            SplitManifestId.make("split:does-not-exist"),
            "run",
            "run-form-1",
            "proposal_formation",
          ),
        );
        const missingManifestErr = extractFailureError(missingManifest);
        assert.isTrue(
          isImprovementError(missingManifestErr) && missingManifestErr.reason === "not_found",
        );

        // Immutability triggers prevent any post-commit mutation or deletion.
        const updateAttempt = yield* Effect.exit(sql`
          UPDATE factory_eval_split_members
          SET role = 'proposal_formation'
          WHERE manifest_id = ${manifest.splitManifestId} AND entity_id = 'run-eval-1'
        `);
        assert.isTrue(Exit.isFailure(updateAttempt));

        const deleteAttempt = yield* Effect.exit(sql`
          DELETE FROM factory_eval_split_manifests WHERE manifest_id = ${manifest.splitManifestId}
        `);
        assert.isTrue(Exit.isFailure(deleteAttempt));
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "rejects every overlap permutation with split_overlap_rejected and leaves zero partial rows",
    () =>
      Effect.gen(function* () {
        yield* runFailureMiningMigrations();
        const splits = yield* DataSplitPort;
        const sql = yield* SqlClient.SqlClient;

        const overlapCases = [
          {
            name: "ambiguous fixture and run with the same case ID",
            input: {
              projectId: PROJECT_ID,
              proposalFormationRunIds: [FactoryRunId.make("run-form")],
              heldOutEvalRunIds: [FactoryRunId.make("run-eval")],
              heldOutEvalFixtureIds: ["run-eval"],
              canaryProjectIds: [CANARY_A],
            },
          },
          {
            name: "run overlap between proposal_formation and held_out_eval",
            input: {
              projectId: PROJECT_ID,
              proposalFormationRunIds: [FactoryRunId.make("run-shared")],
              heldOutEvalRunIds: [FactoryRunId.make("run-shared")],
              canaryProjectIds: [CANARY_A],
            },
          },
          {
            name: "fixture overlap between proposal_formation and held_out_eval",
            input: {
              projectId: PROJECT_ID,
              proposalFormationRunIds: [FactoryRunId.make("run-form-1")],
              proposalFormationFixtureIds: ["fix-shared"],
              heldOutEvalRunIds: [FactoryRunId.make("run-eval-1")],
              heldOutEvalFixtureIds: ["fix-shared"],
              canaryProjectIds: [CANARY_A],
            },
          },
          {
            name: "duplicate run inside proposal_formation",
            input: {
              projectId: PROJECT_ID,
              proposalFormationRunIds: [FactoryRunId.make("run-dup"), FactoryRunId.make("run-dup")],
              heldOutEvalRunIds: [FactoryRunId.make("run-eval-1")],
              canaryProjectIds: [CANARY_A],
            },
          },
          {
            name: "duplicate fixture inside held_out_eval",
            input: {
              projectId: PROJECT_ID,
              proposalFormationRunIds: [FactoryRunId.make("run-form-1")],
              heldOutEvalRunIds: [FactoryRunId.make("run-eval-1")],
              heldOutEvalFixtureIds: ["fix-dup", "fix-dup"],
              canaryProjectIds: [CANARY_A],
            },
          },
          {
            name: "duplicate project inside canary_project",
            input: {
              projectId: PROJECT_ID,
              proposalFormationRunIds: [FactoryRunId.make("run-form-1")],
              heldOutEvalRunIds: [FactoryRunId.make("run-eval-1")],
              canaryProjectIds: [CANARY_A, CANARY_A],
            },
          },
        ] as const;

        for (const testCase of overlapCases) {
          const exit = yield* Effect.exit(splits.createDisjointSplit(testCase.input));
          const err = extractFailureError(exit);
          assert.isTrue(
            isImprovementError(err) && err.reason === "split_overlap_rejected",
            `Expected split_overlap_rejected for: ${testCase.name}`,
          );
        }

        // Verify zero partial rows were committed to SQLite.
        const manifestCount = yield* sql<{ readonly c: number }>`
          SELECT COUNT(*) AS c FROM factory_eval_split_manifests
        `;
        const memberCount = yield* sql<{ readonly c: number }>`
          SELECT COUNT(*) AS c FROM factory_eval_split_members
        `;
        assert.strictEqual(manifestCount[0]?.c, 0);
        assert.strictEqual(memberCount[0]?.c, 0);

        // Missing required sets fail with invalid_input.
        const missingCanary = yield* Effect.exit(
          splits.createDisjointSplit({
            projectId: PROJECT_ID,
            proposalFormationRunIds: [FactoryRunId.make("run-form-1")],
            heldOutEvalRunIds: [FactoryRunId.make("run-eval-1")],
            canaryProjectIds: [],
          }),
        );
        const missingCanaryErr = extractFailureError(missingCanary);
        assert.isTrue(
          isImprovementError(missingCanaryErr) && missingCanaryErr.reason === "invalid_input",
        );

        // Missing held_out_eval runs fails with invalid_input.
        const missingHeldOut = yield* Effect.exit(
          splits.createDisjointSplit({
            projectId: PROJECT_ID,
            proposalFormationRunIds: [FactoryRunId.make("run-form-1")],
            heldOutEvalRunIds: [],
            canaryProjectIds: [CANARY_B],
          }),
        );
        const missingHeldOutErr = extractFailureError(missingHeldOut);
        assert.isTrue(
          isImprovementError(missingHeldOutErr) && missingHeldOutErr.reason === "invalid_input",
        );

        // S4-19: Cross-manifest disjointness — reusing a held_out_eval run as proposal_formation
        // in a second manifest for the same project MUST be rejected with split_overlap_rejected.
        yield* splits.createDisjointSplit({
          projectId: PROJECT_ID,
          proposalFormationRunIds: [FactoryRunId.make("run-cross-form-1")],
          heldOutEvalRunIds: [FactoryRunId.make("run-cross-eval-1")],
          canaryProjectIds: [CANARY_A],
          nowMs: 1_000,
        });
        const reSplitExit = yield* Effect.exit(
          splits.createDisjointSplit({
            projectId: PROJECT_ID,
            proposalFormationRunIds: [FactoryRunId.make("run-cross-eval-1")],
            heldOutEvalRunIds: [FactoryRunId.make("run-cross-eval-2")],
            canaryProjectIds: [CANARY_A],
            nowMs: 2_000,
          }),
        );
        const reSplitErr = extractFailureError(reSplitExit);
        assert.isTrue(
          isImprovementError(reSplitErr) && reSplitErr.reason === "split_overlap_rejected",
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
