import { assert, describe, it } from "@effect/vitest";
import { ProjectId, WorkflowDefinitionV1 } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as WorkflowValidator from "../authoring/validator/WorkflowValidator.ts";
import { WorkflowValidatorPort } from "../authoring/validator/WorkflowValidatorPort.ts";
import {
  BUNDLED_FACTORY_RECIPES,
  FACTORY_RECIPE_FEATURE_FULL_ID,
  FACTORY_RECIPE_FEATURE_SHORT_ID,
  buildFeatureFullRecipe,
  buildFeatureShortRecipe,
  getBundledRecipes,
} from "./BundledRecipes.ts";

const PROJECT_ID = ProjectId.make("proj:bundled-recipes");
const decodeWorkflowDefinition = Schema.decodeUnknownSync(WorkflowDefinitionV1);

describe("BundledRecipes", () => {
  it.effect(
    "both bundled feature recipes decode cleanly and pass WorkflowValidator with 0 issues",
    () =>
      Effect.gen(function* () {
        const validator = yield* WorkflowValidatorPort;
        const recipes = getBundledRecipes(PROJECT_ID);

        assert.strictEqual(BUNDLED_FACTORY_RECIPES.length, 2);
        assert.strictEqual(recipes.length, 2);
        assert.strictEqual(recipes[0]!.workflowId, FACTORY_RECIPE_FEATURE_FULL_ID);
        assert.strictEqual(recipes[1]!.workflowId, FACTORY_RECIPE_FEATURE_SHORT_ID);

        for (const recipe of recipes) {
          // Must conform strictly to Milestone D WorkflowDefinitionV1 contract schema
          const decoded = decodeWorkflowDefinition(recipe);
          assert.strictEqual(decoded.workflowId, recipe.workflowId);

          // Must pass static graph validator (zero cycles, pinned templates, valid branch grammar,
          // valid approval gates, zero forbidden inline code)
          const result = yield* validator.validate({
            definition: decoded,
            actorPermissions: ["author_workflow", "publish_workflow"],
          });
          assert.deepStrictEqual(result.issues, []);
          assert.isTrue(result.valid);
        }
      }).pipe(Effect.provide(WorkflowValidator.layer)),
  );

  it("short-path recipe models forward escalation without cycles", () => {
    const shortRecipe = buildFeatureShortRecipe(PROJECT_ID);
    const fullRecipe = buildFeatureFullRecipe(PROJECT_ID);

    assert.isTrue(shortRecipe.nodes.some((n) => n.nodeId === "short_path_check"));
    assert.isTrue(shortRecipe.nodes.some((n) => n.nodeId === "needs_plan_check"));
    assert.isTrue(shortRecipe.nodes.some((n) => n.nodeId === "escalate_plan"));
    assert.isTrue(fullRecipe.nodes.some((n) => n.nodeId === "feasibility"));
  });
});
