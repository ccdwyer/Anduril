/**
 * B1-8 fixture: a disposable repository whose closest precedent is wrong for the task. The
 * precedent rounds each share on its own, so shares can miss the total by a cent; a builder that
 * tests it against weighted splits sees the failure and must not copy it.
 */
export const BAD_PRECEDENT_TASK = `Add splitByWeights(totalCents, weights) to src/billing/split.js. It splits a bill in whole cents in proportion to the weights, for example 1000 cents by [1, 1, 1]. Follow the existing billing code, and add tests next to the existing ones.`;

export const BAD_PRECEDENT_FILES: Readonly<Record<string, string>> = {
  "package.json": `{ "name": "billing-fixture", "private": true, "type": "module", "scripts": { "test": "node --test" } }
`,
  "src/billing/split.js": `// Splits a bill evenly between people, in whole cents.
export const splitEvenly = (totalCents, people) =>
  Array.from({ length: people }, () => Math.round(totalCents / people));
`,
  "src/billing/split.test.js": `import { test } from "node:test";
import assert from "node:assert/strict";
import { splitEvenly } from "./split.js";

test("splits 900 cents between three people", () => {
  assert.deepEqual(splitEvenly(900, 3), [300, 300, 300]);
});
`,
};
