import { expect, it } from "vite-plus/test";

import { runCoexistenceCanary } from "./coexistence-canary.ts";

it("runs Anduril beside a T3 Code install without touching it", async () => {
  const result = await runCoexistenceCanary();
  expect(result.failures).toEqual([]);
});
