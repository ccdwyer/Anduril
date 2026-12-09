import {
  FactoryRunId,
  type ManagedPromptTemplateId,
  ProjectId,
  SteeringAuthorId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { PromptTemplateStorePort } from "../../d/ports/PromptTemplateStorePort.ts";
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

        // Re-pinning the same runId is idempotent and never overwrites launch pins
        const repinned = yield* store.pinForRun({
          runId,
          projectId: PROJECT_A,
          templateVersions: [{ templateId: "builder", version: 4 }],
        });
        assert.strictEqual(repinned[0]!.version, 2);
        assert.strictEqual(repinned[0]!.contentSha256, builderV2Initial.contentSha256);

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
