import { ProjectId, SteeringAuthorId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PromptTemplateStorePort } from "../../d/ports/PromptTemplateStorePort.ts";
import { PromptTemplateResolverPort } from "../../steering/templates/promptTemplates.ts";
import { runAuthoringMigrations } from "../registry/AuthoringMigrations.ts";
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

        // Customizing a template in PROJECT_CUSTOM overrides only PROJECT_CUSTOM
        const customV1 = yield* store.createVersion({
          projectId: PROJECT_CUSTOM,
          templateId: "reviewer",
          body: "Custom reviewer v1 body",
          authorId: ADMIN,
        });
        const customV2 = yield* store.createVersion({
          projectId: PROJECT_CUSTOM,
          templateId: "reviewer",
          body: "Custom reviewer v2 body",
          authorId: ADMIN,
        });

        const latestCustom = yield* resolver.resolveLatest(PROJECT_CUSTOM, "reviewer");
        assert.strictEqual(latestCustom.version, 2);
        assert.strictEqual(latestCustom.body, "Custom reviewer v2 body");
        assert.strictEqual(latestCustom.contentSha256, customV2.contentSha256);

        const pinnedCustomV1 = yield* resolver.resolveVersion(PROJECT_CUSTOM, "reviewer", 1);
        assert.strictEqual(pinnedCustomV1.version, 1);
        assert.strictEqual(pinnedCustomV1.body, "Custom reviewer v1 body");
        assert.strictEqual(pinnedCustomV1.contentSha256, customV1.contentSha256);

        // Uncustomized project still resolves built-in reviewer@1
        const untouchedBuiltIn = yield* resolver.resolveLatest(PROJECT_UNCUSTOMIZED, "reviewer");
        assert.strictEqual(untouchedBuiltIn.version, 1);
        assert.notStrictEqual(untouchedBuiltIn.body, "Custom reviewer v2 body");

        // Requesting nonexistent version fails with not_found
        const notFoundErr = yield* Effect.flip(
          resolver.resolveVersion(PROJECT_UNCUSTOMIZED, "reviewer", 99),
        );
        assert.strictEqual(notFoundErr.reason, "not_found");
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
