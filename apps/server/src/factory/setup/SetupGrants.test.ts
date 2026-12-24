import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactorySetupAction } from "@t3tools/contracts/factorySetup";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as SetupGrants from "./SetupGrants.ts";
import { generateSetupGrantKeys, signSetupGrantUse } from "./setupGrantProof.ts";

const PROJECT = ProjectId.make("project-grants");
const THREAD = "thread-setup";
const SESSION = "session-agent";

const database = Layer.effectDiscard(SetupGrants.setupGrantsMigration).pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const uses = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql<{
      readonly action: string;
      readonly outcome: string;
    }>`SELECT action, outcome FROM factory_setup_grant_uses ORDER BY use_id`,
);

/** Issues a grant and starts one use of it, as an agent's signed call does. */
const started = (
  options: {
    readonly action?: FactorySetupAction;
    readonly threadRefusal?: Effect.Effect<string | null, SqlError.SqlError, SqlClient.SqlClient>;
  } = {},
) =>
  Effect.gen(function* () {
    const keys = generateSetupGrantKeys();
    const issued = yield* SetupGrants.issue({
      projectId: PROJECT,
      request: {
        publicKey: keys.publicKey,
        minutes: 30,
        scopes: ["verifier"],
      },
      issuedBy: "operator:test",
    });
    const proof = signSetupGrantUse(keys.privateKey, {
      grantId: issued.grantId,
      sessionId: SESSION,
      threadId: THREAD,
      projectId: PROJECT,
    });
    return yield* SetupGrants.begin({
      use: { grantId: issued.grantId, threadId: THREAD, proof: TrimmedNonEmptyString.make(proof) },
      sessionId: SESSION,
      projectId: PROJECT,
      action: options.action ?? "set_verifier",
      threadRefusal: options.threadRefusal ?? Effect.succeed(null),
    });
  });

it.layer(database)("setup grant runtime", (it) => {
  it.effect("a revocation that lands after the checks still stops the claim", () =>
    Effect.gen(function* () {
      const refusal = yield* started({
        threadRefusal: SetupGrants.revokeAll().pipe(Effect.as(null)),
      }).pipe(Effect.flip);
      assert.strictEqual(refusal.message, "This setup grant was revoked.");
      assert.deepStrictEqual((yield* uses).at(-1), {
        action: "set_verifier",
        outcome: "refused",
      });
      assert.isFalse((yield* uses).some((use) => use.outcome === "started"));
    }),
  );

  it.effect("a revocation just before the write stops it, and nothing is saved", () =>
    Effect.gen(function* () {
      const use = yield* started();
      const saved = yield* Ref.make(false);
      const ended = yield* SetupGrants.runWhileInForce(use, (guardWrite) =>
        SetupGrants.revokeAll().pipe(Effect.andThen(guardWrite(Ref.set(saved, true)))),
      ).pipe(Effect.flip);
      assert.deepStrictEqual(
        { tag: ended._tag, message: ended.message },
        {
          tag: "SetupGrantEnded",
          message: "The setup grant was revoked before this change was saved, so nothing changed.",
        },
      );
      assert.isFalse(yield* Ref.get(saved));
      assert.strictEqual((yield* uses).at(-1)?.outcome, "stopped: grant revoked");
    }),
  );

  it.effect("a revocation during the action stops it before its write", () =>
    Effect.gen(function* () {
      const use = yield* started();
      const gate = yield* Deferred.make<void>();
      const saved = yield* Ref.make(false);
      const fiber = yield* SetupGrants.runWhileInForce(use, (guardWrite) =>
        Deferred.await(gate).pipe(Effect.andThen(guardWrite(Ref.set(saved, true)))),
      ).pipe(Effect.flip, Effect.forkChild);
      yield* SetupGrants.revokeAll();
      yield* TestClock.adjust(SetupGrants.REVOCATION_POLL);
      const ended = yield* Fiber.join(fiber);
      assert.strictEqual(
        ended.message,
        "The setup grant was revoked before this change was saved, so nothing changed.",
      );
      yield* Deferred.succeed(gate, undefined);
      assert.isFalse(yield* Ref.get(saved));
      assert.strictEqual((yield* uses).at(-1)?.outcome, "stopped: grant revoked");
    }),
  );

  it.effect("a change saved before the grant ends is recorded as done", () =>
    Effect.gen(function* () {
      const use = yield* started();
      const after = yield* SetupGrants.runWhileInForce(use, (guardWrite) =>
        guardWrite(Effect.succeed("saved")).pipe(Effect.tap(() => SetupGrants.revokeAll())),
      );
      assert.strictEqual(after, "saved");
      // Revocation closed the open use; the record still says the change landed.
      assert.strictEqual((yield* uses).at(-1)?.outcome, "done, then the grant ended");

      const next = yield* started();
      const wrote = yield* Deferred.make<void>();
      const fiber = yield* SetupGrants.runWhileInForce(next, (guardWrite) =>
        guardWrite(Deferred.succeed(wrote, undefined)).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(wrote);
      yield* SetupGrants.revokeAll();
      yield* TestClock.adjust(SetupGrants.REVOCATION_POLL);
      assert.strictEqual(
        (yield* Fiber.join(fiber)).message,
        "This change was saved, then the setup grant was revoked.",
      );
      assert.strictEqual((yield* uses).at(-1)?.outcome, "done, then the grant ended");
    }),
  );

  it.effect("an action still running at expiry is stopped and recorded", () =>
    Effect.gen(function* () {
      const use = yield* started();
      const fiber = yield* SetupGrants.runWhileInForce(use, () => Effect.never).pipe(
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("31 minutes");
      assert.strictEqual(
        (yield* Fiber.join(fiber)).message,
        "The setup grant expired before this change was saved, so nothing changed.",
      );
      assert.strictEqual((yield* uses).at(-1)?.outcome, "stopped: grant expired");
    }),
  );
});
