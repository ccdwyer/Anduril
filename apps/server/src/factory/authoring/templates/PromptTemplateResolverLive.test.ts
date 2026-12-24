import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { PromptTemplateStorePort } from "./PromptTemplateStorePort.ts";
import { PromptTemplateResolverPort } from "../../steering/templates/promptTemplates.ts";
import { runAuthoringMigrations } from "../registry/AuthoringMigrations.ts";
import { sha256Hex } from "../registry/CanonicalSerializer.ts";
import { layer as resolverLiveLayer } from "./PromptTemplateResolverLive.ts";
import { layerWith as templateStoreLayerWith } from "./PromptTemplateStore.ts";

const PROJECT_UNCUSTOMIZED = ProjectId.make("proj-default");
const PROJECT_CUSTOM = ProjectId.make("proj-custom");
const ADMIN = SteeringAuthorId.make("admin-1");

const makeTestLayer = () => {
  let clock = 1_700_000_000_000;
  const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const storeLayer = Layer.provideMerge(
    templateStoreLayerWith({ now: () => (clock += 1_000) }),
    sqlLayer,
  );
  return Layer.provideMerge(resolverLiveLayer, storeLayer);
};

describe("PromptTemplateResolverLive (D-2)", () => {
  it.effect(
    "falls back to built-in immutable B1/B2 v1 templates for uncustomized projects and resolves project-versioned templates when customized",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const store = yield* PromptTemplateStorePort;
        const resolver = yield* PromptTemplateResolverPort;

        // Uncustomized project resolves built-in B1 & B2 v1 templates
        for (const id of [
          "refiner",
          "builder",
          "steering-classifier",
          "reviewer",
          "verifier",
          "planner",
        ] as const) {
          const resolved = yield* resolver.resolveLatest(PROJECT_UNCUSTOMIZED, id);
          assert.strictEqual(resolved.id, id);
          assert.strictEqual(resolved.version, 1);
          assert.strictEqual(resolved.contentSha256.length, 64);
          assert.isTrue(resolved.body.length > 0);
        }

        // S3-16: Record built-in reviewer@1 SHA before any customization
        const builtInReviewerV1 = yield* resolver.resolveVersion(PROJECT_CUSTOM, "reviewer", 1);

        // Customizing a template in PROJECT_CUSTOM starts at v2 & v3, never shadowing built-in @1!
        const customV2 = yield* store.createVersion({
          projectId: PROJECT_CUSTOM,
          templateId: "reviewer",
          body: "Custom reviewer v2 body",
          authorId: ADMIN,
        });
        const customV3 = yield* store.createVersion({
          projectId: PROJECT_CUSTOM,
          templateId: "reviewer",
          body: "Custom reviewer v3 body",
          authorId: ADMIN,
        });
        assert.strictEqual(customV2.version, 2);
        assert.strictEqual(customV3.version, 3);

        const latestCustom = yield* resolver.resolveLatest(PROJECT_CUSTOM, "reviewer");
        assert.strictEqual(latestCustom.version, 3);
        assert.strictEqual(latestCustom.body, "Custom reviewer v3 body");
        assert.strictEqual(latestCustom.contentSha256, customV3.contentSha256);

        // Built-in reviewer@1 still resolves the exact same SHA even after custom edits!
        const stillBuiltInV1 = yield* resolver.resolveVersion(PROJECT_CUSTOM, "reviewer", 1);
        assert.strictEqual(stillBuiltInV1.version, 1);
        assert.strictEqual(stillBuiltInV1.contentSha256, builtInReviewerV1.contentSha256);

        const pinnedCustomV2 = yield* resolver.resolveVersion(PROJECT_CUSTOM, "reviewer", 2);
        assert.strictEqual(pinnedCustomV2.version, 2);
        assert.strictEqual(pinnedCustomV2.body, "Custom reviewer v2 body");
        assert.strictEqual(pinnedCustomV2.contentSha256, customV2.contentSha256);

        // Uncustomized project still resolves built-in reviewer@1
        const untouchedBuiltIn = yield* resolver.resolveLatest(PROJECT_UNCUSTOMIZED, "reviewer");
        assert.strictEqual(untouchedBuiltIn.version, 1);
        assert.notStrictEqual(untouchedBuiltIn.body, "Custom reviewer v3 body");

        // Requesting nonexistent version fails with not_found
        const notFoundErr = yield* Effect.flip(
          resolver.resolveVersion(PROJECT_UNCUSTOMIZED, "reviewer", 99),
        );
        assert.strictEqual(notFoundErr.reason, "not_found");

        const invalidVersion = yield* Effect.flip(
          resolver.resolveVersion(PROJECT_CUSTOM, "reviewer", 1.5),
        );
        assert.strictEqual(invalidVersion.reason, "not_found");
        assert.include(invalidVersion.message, "positive integer");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("rejects malformed legacy placeholders even when the stored hash matches", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const sql = yield* SqlClient.SqlClient;
      const resolver = yield* PromptTemplateResolverPort;
      const body = "Review {{missing value}}";
      yield* sql`
        INSERT INTO factory_prompt_template_versions
          (project_id, template_id, version, body, content_sha256, author_id, created_at_ms)
        VALUES (${PROJECT_CUSTOM}, 'reviewer', 2, ${body}, ${sha256Hex(body)}, ${ADMIN}, 1)
      `;

      for (const lookup of [
        resolver.resolveLatest(PROJECT_CUSTOM, "reviewer"),
        resolver.resolveVersion(PROJECT_CUSTOM, "reviewer", 2),
      ]) {
        const error = yield* Effect.flip(lookup);
        assert.strictEqual(error.reason, "store");
        assert.include(error.message, "reviewer@2");
        assert.isFalse(error.message.includes(body));
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );
});
