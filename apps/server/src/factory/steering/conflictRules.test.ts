import { assert, it } from "@effect/vitest";

import { holdEscalation } from "./conflictRules.ts";

const minute = 60 * 1000;

it("escalates an unresolved hold to the author, then the owner, and never releases it", () => {
  const at = (minutes: number) => holdEscalation({ receivedAtMs: 0, nowMs: minutes * minute });
  assert.deepStrictEqual(
    [at(0), at(9.99), at(10), at(29.99), at(30), at(24 * 60)],
    ["none", "none", "author", "author", "owner", "owner"],
  );
});
