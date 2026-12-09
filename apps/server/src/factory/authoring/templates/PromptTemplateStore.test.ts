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

        // Every B1 and B2 template role can be versioned independently
        for (const templateId of ALL_MANAGED_TEMPLATES) {
          const v1 = yield* store.createVersion({
            projectId: PROJECT_A,
            templateId,
            body: `Custom v1 for ${templateId}: {{input}}`,
            authorId: ADMIN,
            note: "initial custom version",
          });
          assert.strictEqual(v1.version, 1);
          assert.strictEqual(v1.contentSha256.length, 64);
          assert.strictEqual(v1.note, "initial custom version");
        }

        const builderV1Opt = yield* store.getVersion(PROJECT_A, "builder", 1);
        assert.isTrue(Option.isSome(builderV1Opt));
        const builderV1 = Option.getOrThrow(builderV1Opt);

        // Pin active run at launch to builder@1 & reviewer@1
        const runId = FactoryRunId.make("run-active-1");
        const pins = yield* store.pinForRun({
          runId,
          projectId: PROJECT_A,
          templateVersions: [
            { templateId: "builder", version: 1 },
            { templateId: "reviewer", version: 1 },
          ],
        });
        assert.strictEqual(pins.length, 2);
        assert.strictEqual(pins[0]!.templateId, "builder");
        assert.strictEqual(pins[0]!.version, 1);
        assert.strictEqual(pins[0]!.contentSha256, builderV1.contentSha256);

        // Subsequent edits create immutable v2 & v3 without mutating v1 or active run pins
        const builderV2 = yield* store.createVersion({
          projectId: PROJECT_A,
          templateId: "builder",
          body: "Custom v2 for builder: {{input}}",
          authorId: ADMIN,
        });
        const builderV3 = yield* store.createVersion({
          projectId: PROJECT_A,
          templateId: "builder",
          body: "Custom v3 for builder: {{input}}",
          authorId: ADMIN,
        });
        assert.strictEqual(builderV2.version, 2);
        assert.strictEqual(builderV3.version, 3);
        assert.notStrictEqual(builderV1.contentSha256, builderV2.contentSha256);

        const latestBuilder = yield* store.getLatestVersion(PROJECT_A, "builder");
        assert.isTrue(Option.isSome(latestBuilder));
        if (Option.isSome(latestBuilder)) {
          assert.strictEqual(latestBuilder.value.version, 3);
        }

        // Active run pins remain strictly pinned to builder@1 with v1 digest
        const activePins = yield* store.getRunPins(runId);
        assert.strictEqual(activePins[0]!.version, 1);
        assert.strictEqual(activePins[0]!.contentSha256, builderV1.contentSha256);

        // Re-pinning the same runId is idempotent and never overwrites launch pins
        const repinned = yield* store.pinForRun({
          runId,
          projectId: PROJECT_A,
          templateVersions: [{ templateId: "builder", version: 3 }],
        });
        assert.strictEqual(repinned[0]!.version, 1);
        assert.strictEqual(repinned[0]!.contentSha256, builderV1.contentSha256);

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
          [1, 2, 3],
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
