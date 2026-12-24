import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { CanaryRolloutId, ProposalId } from "@t3tools/contracts/factoryImprovement";
import type { ManagedPromptTemplateId } from "@t3tools/contracts/factoryPromptTemplates";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { PromptTemplateStorePort } from "./PromptTemplateStorePort.ts";
import { makeFakeFPorts } from "../../improvement/fakes/FakeImprovementPorts.ts";
import { CanaryVersionOverridePort } from "../../improvement/canary/CanaryVersionOverridePort.ts";
import { runAuthoringMigrations } from "../registry/AuthoringMigrations.ts";
import {
  layer as promptTemplateStoreLayer,
  layerWith as promptTemplateStoreLayerWith,
} from "./PromptTemplateStore.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const PROJECT_B = ProjectId.make("proj-beta");
const ADMIN = SteeringAuthorId.make("admin-1");

const ALL_MANAGED_TEMPLATES: ReadonlyArray<ManagedPromptTemplateId> = [
  "refiner",
  "builder",
  "steering-classifier",
  "reviewer",
  "verifier",
  "planner",
];

describe("PromptTemplateStore (D-2)", () => {
  it.effect(
    "creates immutable version+1 for all B1/B2 managed templates and pins runs so active runs never observe later edits",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const store = yield* PromptTemplateStorePort;

        // Every B1 and B2 template role starts custom versions at max(builtInVersion) + 1 = 2 (S3-16: never shadowing built-in @1)
        for (const templateId of ALL_MANAGED_TEMPLATES) {
          const v2 = yield* store.createVersion({
            projectId: PROJECT_A,
            templateId,
            body: `Custom v2 for ${templateId}: {{input}}`,
            authorId: ADMIN,
            note: "initial custom version",
          });
          assert.strictEqual(v2.version, 2);
          assert.strictEqual(v2.contentSha256.length, 64);
          assert.strictEqual(v2.note, "initial custom version");
        }

        const builderV2Opt = yield* store.getVersion(PROJECT_A, "builder", 2);
        assert.isTrue(Option.isSome(builderV2Opt));
        const builderV2Initial = Option.getOrThrow(builderV2Opt);

        // Pin active run at launch to builder@2 & reviewer@2
        const runId = FactoryRunId.make("run-active-1");
        const pins = yield* store.pinForRun({
          runId,
          projectId: PROJECT_A,
          templateVersions: [
            { templateId: "builder", version: 2 },
            { templateId: "reviewer", version: 2 },
          ],
        });
        assert.strictEqual(pins.length, 2);
        assert.strictEqual(pins[0]!.templateId, "builder");
        assert.strictEqual(pins[0]!.version, 2);
        assert.strictEqual(pins[0]!.contentSha256, builderV2Initial.contentSha256);

        // Subsequent edits create immutable v3 & v4 without mutating v2 or active run pins
        const builderV3 = yield* store.createVersion({
          projectId: PROJECT_A,
          templateId: "builder",
          body: "Custom v3 for builder: {{input}}",
          authorId: ADMIN,
        });
        const builderV4 = yield* store.createVersion({
          projectId: PROJECT_A,
          templateId: "builder",
          body: "Custom v4 for builder: {{input}}",
          authorId: ADMIN,
        });
        assert.strictEqual(builderV3.version, 3);
        assert.strictEqual(builderV4.version, 4);
        assert.notStrictEqual(builderV2Initial.contentSha256, builderV3.contentSha256);

        const latestBuilder = yield* store.getLatestVersion(PROJECT_A, "builder");
        assert.isTrue(Option.isSome(latestBuilder));
        if (Option.isSome(latestBuilder)) {
          assert.strictEqual(latestBuilder.value.version, 4);
        }

        // Active run pins remain strictly pinned to builder@2 with v2 digest
        const activePins = yield* store.getRunPins(runId);
        assert.strictEqual(activePins[0]!.version, 2);
        assert.strictEqual(activePins[0]!.contentSha256, builderV2Initial.contentSha256);

        const templateVersions = pins.map(({ templateId, version }) => ({ templateId, version }));
        assert.deepStrictEqual(
          yield* store.pinForRun({ runId, projectId: PROJECT_A, templateVersions }),
          pins,
        );
        for (const input of [
          { projectId: PROJECT_B, templateVersions },
          { projectId: PROJECT_A, templateVersions: templateVersions.slice(1) },
          {
            projectId: PROJECT_A,
            templateVersions: templateVersions.map((spec) => ({ ...spec, version: 1 })),
          },
        ]) {
          const error = yield* Effect.flip(store.pinForRun({ runId, ...input }));
          assert.strictEqual(error.reason, "version_conflict");
        }
        assert.deepStrictEqual(yield* store.getRunPins(runId), pins);

        // Uncustomized project can pin built-in immutable v1 templates cleanly
        const builtInRunId = FactoryRunId.make("run-builtin-b");
        const builtInPins = yield* store.pinForRun({
          runId: builtInRunId,
          projectId: PROJECT_B,
          templateVersions: [
            { templateId: "refiner", version: 1 },
            { templateId: "verifier", version: 1 },
          ],
        });
        assert.strictEqual(builtInPins.length, 2);
        assert.strictEqual(builtInPins[0]!.contentSha256.length, 64);

        // Missing version fails with not_found; empty body fails with invalid_input
        const missingPinErr = yield* Effect.flip(
          store.pinForRun({
            runId: FactoryRunId.make("run-missing"),
            projectId: PROJECT_B,
            templateVersions: [{ templateId: "builder", version: 99 }],
          }),
        );
        assert.strictEqual(missingPinErr.reason, "not_found");

        const emptyBodyErr = yield* Effect.flip(
          store.createVersion({
            projectId: PROJECT_A,
            templateId: "builder",
            body: "   ",
            authorId: ADMIN,
          }),
        );
        assert.strictEqual(emptyBodyErr.reason, "invalid_input");

        // List versions returns ordered immutable history
        const builderHistory = yield* store.listVersions(PROJECT_A, "builder");
        assert.deepStrictEqual(
          builderHistory.map((r) => r.version),
          [2, 3, 4],
        );
      }).pipe(
        Effect.provide(
          (() => {
            let clock = 1_700_000_000_000;
            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            return Layer.provideMerge(
              promptTemplateStoreLayerWith({ now: () => (clock += 1_000) }),
              sqlLayer,
            );
          })(),
        ),
      ),
  );

  it.effect(
    "rejects malformed variables without echoing text and rolls back all pins on digest drift",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const store = yield* PromptTemplateStorePort;
        const sql = yield* SqlClient.SqlClient;
        const input = { projectId: PROJECT_A, templateId: "reviewer", authorId: ADMIN } as const;
        for (const body of [
          "{{private text}}",
          "{{unclosed",
          "{{}}",
          "{{constructor}}",
          "{{{name}}}",
        ]) {
          const error = yield* Effect.flip(store.createVersion({ ...input, body }));
          assert.strictEqual(error.reason, "invalid_input");
          assert.notInclude(error.message, body);
        }
        const record = yield* store.createVersion({
          ...input,
          body: 'Review {{custom_field}} and {"nested":{"x":1}}',
        });
        assert.strictEqual(record.version, 2);
        const request = {
          runId: FactoryRunId.make("run-corrupt"),
          projectId: PROJECT_A,
          templateVersions: [
            { templateId: "builder", version: 1 },
            { templateId: "reviewer", version: 2 },
          ],
        } as const;
        yield* sql`INSERT INTO factory_prompt_template_versions
        (project_id, template_id, version, body, content_sha256, author_id, created_at_ms)
        VALUES (${PROJECT_A}, 'reviewer', 3, 'changed', ${record.contentSha256}, ${ADMIN}, 1)`;
        const exact = yield* Effect.flip(store.getVersion(PROJECT_A, "reviewer", 3));
        assert.strictEqual(exact.reason, "version_conflict");
        assert.notInclude(exact.message, "changed");
        const latest = yield* Effect.flip(store.getLatestVersion(PROJECT_A, "reviewer"));
        assert.strictEqual(latest.reason, "version_conflict");
        const history = yield* Effect.flip(store.listVersions(PROJECT_A));
        assert.strictEqual(history.reason, "version_conflict");
        assert.deepStrictEqual(
          yield* store.getVersion(PROJECT_A, "reviewer", 2),
          Option.some(record),
        );
        const error = yield* Effect.flip(
          store.pinForRun({
            ...request,
            templateVersions: [request.templateVersions[0], { templateId: "reviewer", version: 3 }],
          }),
        );
        assert.strictEqual(error.reason, "version_conflict");
        assert.deepStrictEqual(yield* store.getRunPins(request.runId), []);
        for (const spec of request.templateVersions) {
          yield* sql`INSERT INTO factory_prompt_run_pins
          (run_id, project_id, template_id, version, content_sha256, pinned_at_ms)
          VALUES (${request.runId}, ${PROJECT_A}, ${spec.templateId}, ${spec.version}, ${"0".repeat(64)}, 1)`;
        }
        assert.strictEqual(
          (yield* Effect.flip(store.pinForRun(request))).reason,
          "version_conflict",
        );
      }).pipe(
        Effect.provide(
          Layer.provideMerge(
            promptTemplateStoreLayer,
            NodeSqliteClient.layer({ filename: ":memory:" }),
          ),
        ),
      ),
  );

  it.effect("does not substitute latest for a missing or mismatched canary version", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const store = yield* PromptTemplateStorePort;
      const saved = yield* store.createVersion({
        projectId: PROJECT_A,
        templateId: "builder",
        body: "Review {{task}}",
        authorId: ADMIN,
      });
      const fake = makeFakeFPorts().canaryOverride;
      for (const version of [saved.version, 99]) {
        const result = yield* Effect.flip(
          store.getLatestVersion(PROJECT_A, "builder").pipe(
            Effect.provideService(CanaryVersionOverridePort, {
              ...fake,
              resolveOverride: () =>
                Effect.succeedSome({
                  rolloutId: CanaryRolloutId.make("rollout-test"),
                  proposalId: ProposalId.make("proposal-test"),
                  canaryProjectId: PROJECT_A,
                  targetKind: "prompt_template" as const,
                  targetRef: "builder",
                  status: "active" as const,
                  version,
                  contentSha256: Sha256Hex.make("0".repeat(64)),
                }),
            }),
          ),
        );
        assert.strictEqual(result.reason, "version_conflict");
      }
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          promptTemplateStoreLayer,
          NodeSqliteClient.layer({ filename: ":memory:" }),
        ),
      ),
    ),
  );

  it.effect("provides default PromptTemplateStore.layer", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const store = yield* PromptTemplateStorePort;
      const list = yield* store.listVersions(PROJECT_A);
      assert.deepStrictEqual(list, []);
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          promptTemplateStoreLayer,
          NodeSqliteClient.layer({ filename: ":memory:" }),
        ),
      ),
    ),
  );
});
