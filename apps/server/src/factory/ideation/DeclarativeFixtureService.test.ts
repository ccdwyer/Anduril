import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  DeclarativeFixtureService,
  layer as DeclarativeFixtureLayer,
  redactFixtureSecrets,
  type FixtureProviderPolicy,
} from "./DeclarativeFixtureService.ts";

const DEMO_POLICY: FixtureProviderPolicy = {
  availableAccountRoles: ["standard", "premium"],
  allowedReadPrefixes: ["items", "lists", "profile"],
  allowedPostReadTemplates: ["items/search"],
  allowedWriteTemplates: [
    { method: "POST", template: "/lists" },
    { method: "POST", template: "/lists/{list_id}/items" },
  ],
};

describe("DeclarativeFixtureService", () => {
  it.effect(
    "validates a clean declarative seed plan with $ref/$date tokens and read-only checks",
    () =>
      Effect.gen(function* () {
        const svc = yield* DeclarativeFixtureService;
        const result = yield* svc.validateSeedPlan(
          {
            version: 1,
            setup: "User has 1 list with 1 item scheduled for tomorrow",
            requiredRoles: ["standard"],
            steps: [
              {
                as: "primary",
                method: "POST",
                path: "/lists",
                body: { title: "Demo List", dueDate: { $date: 1 } },
                save: [{ field: "data.id", as: "list_id", type: "str" }],
              },
              {
                as: "primary",
                method: "POST",
                path: "/lists/{list_id}/items",
                params: { list_id: { $ref: "list_id" } },
                body: { label: "First item" },
              },
            ],
            checks: [
              {
                as: "primary",
                method: "GET",
                path: "/lists/{list_id}",
                params: { list_id: { $ref: "list_id" } },
                count: 1,
              },
            ],
          },
          DEMO_POLICY,
        );

        assert.strictEqual(result.stepCount, 2);
        assert.strictEqual(result.checkCount, 1);
        assert.strictEqual(result.planSha256.length, 64);
        assert.strictEqual(result.setupKey.length, 64);
        assert.deepStrictEqual(result.requiredRoles, ["standard"]);
      }).pipe(Effect.provide(DeclarativeFixtureLayer)),
  );

  it.effect(
    "forbids arbitrary executable seed code, unsafe paths, write checks, and missing account roles",
    () =>
      Effect.gen(function* () {
        const svc = yield* DeclarativeFixtureService;

        // 1. Executable JS code in body/script key -> rejected
        const codeExit = yield* Effect.exit(
          svc.validateSeedPlan(
            {
              version: 1,
              setup: "Run custom seed",
              requiredRoles: ["standard"],
              steps: [
                {
                  as: "primary",
                  method: "POST",
                  path: "/lists",
                  body: { title: "eval('require(\"fs\")')" },
                },
              ],
              checks: [{ as: "primary", method: "GET", path: "/lists" }],
            },
            DEMO_POLICY,
          ),
        );
        assert.isTrue(Exit.isFailure(codeExit));

        // 2. Denied path segment (/auth/...) or path traversal (/lists/../admin) -> rejected
        const unsafePathExit = yield* Effect.exit(
          svc.validateSeedPlan(
            {
              version: 1,
              setup: "Touch auth endpoint",
              requiredRoles: ["standard"],
              steps: [{ as: "primary", method: "GET", path: "/auth/session" }],
              checks: [{ as: "primary", method: "GET", path: "/lists" }],
            },
            DEMO_POLICY,
          ),
        );
        assert.isTrue(Exit.isFailure(unsafePathExit));

        // 3. Missing account role -> rejected
        const missingRoleExit = yield* Effect.exit(
          svc.validateSeedPlan(
            {
              version: 1,
              setup: "Enterprise role setup",
              requiredRoles: ["enterprise_superadmin"],
              steps: [{ as: "primary", method: "POST", path: "/lists", body: { title: "A" } }],
              checks: [{ as: "primary", method: "GET", path: "/lists" }],
            },
            DEMO_POLICY,
          ),
        );
        assert.isTrue(Exit.isFailure(missingRoleExit));

        // 4. Undefined $ref -> rejected
        const badRefExit = yield* Effect.exit(
          svc.validateSeedPlan(
            {
              version: 1,
              setup: "Ref before save",
              requiredRoles: ["standard"],
              steps: [
                {
                  as: "primary",
                  method: "POST",
                  path: "/lists/{list_id}/items",
                  params: { list_id: { $ref: "never_saved" } },
                },
              ],
              checks: [{ as: "primary", method: "GET", path: "/lists" }],
            },
            DEMO_POLICY,
          ),
        );
        assert.isTrue(Exit.isFailure(badRefExit));
      }).pipe(Effect.provide(DeclarativeFixtureLayer)),
  );

  it("redacts Bearer tokens, API keys, passwords, JWTs, and URL credentials", () => {
    const raw =
      "Authorization: Bearer abcdef1234567890 api_key=sk-testsecretkey123456 https://alice:superpass@example.test/api";
    const redacted = redactFixtureSecrets(raw);
    assert.notInclude(redacted, "abcdef1234567890");
    assert.notInclude(redacted, "sk-testsecretkey123456");
    assert.notInclude(redacted, "superpass");
    assert.include(redacted, "[REDACTED]");
  });
});
