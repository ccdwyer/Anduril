import { assert, describe, it } from "@effect/vitest";

import { evaluateBranchExpression, validateBranchExpressionSyntax } from "./BranchRouting.ts";

describe("branch expression short-circuiting", () => {
  const scope = { input: { status: "ready || pending" }, outputs: {} };

  it("skips unavailable step outputs only when the left side decides the result", () => {
    const match = 'input.status == "ready || pending"';
    const missing = "steps.review.approved";
    assert.strictEqual(evaluateBranchExpression(`${match} || ${missing}`, scope), true);
    assert.strictEqual(evaluateBranchExpression(`false && ${missing}`, scope), false);
    assert.isUndefined(evaluateBranchExpression(`${match} && ${missing}`, scope));
  });

  it("rejects malformed comparisons even in an unreachable clause", () => {
    const expression = "true || steps.review.score >=";
    assert.isString(validateBranchExpressionSyntax(expression));
    assert.isUndefined(evaluateBranchExpression(expression, scope));
  });
});
