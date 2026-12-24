import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  type FactoryEventInput,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { subscribeInboxChanges } from "./InboxChanges.ts";

const session = { subject: "user:alice", scopes: [] };
let sourceSeq = 0;
const event = (requestId: string) => {
  sourceSeq += 1;
  return {
    eventId: FactoryEventId.make(`event-${sourceSeq}`),
    requestId: FactoryRequestId.make(requestId),
    runId: FactoryRunId.make("run-1"),
    stepId: FactoryStepId.make(`step:${requestId}`),
    attemptId: null,
    turnEpoch: null,
    leaseFence: null,
    emitterId: FactoryEmitterId.make(`coordinator:test:${requestId}`),
    emitterEpoch: FactoryEmitterEpoch.make(1),
    sourceSeq,
    observedAt: 1_000,
    replayed: false,
    kind: "action",
    label: "Hold released",
    payload: { type: "action", itemKind: "file_change" },
  } satisfies FactoryEventInput;
};
const roles = (visible: readonly string[], mapped = true) =>
  Option.some({
    resolveActor: () => Effect.succeed(mapped ? Option.some({ actorId: "alice" }) : Option.none()),
    getProjectForRequest: () => Effect.succeedSome(ProjectId.make("mine")),
    canAccessProject: ({ projectId }: { projectId: string }) =>
      Effect.succeed(projectId === "mine"),
    listVisibleRequestIds: (_actor: string, candidates: readonly string[] = []) =>
      Effect.succeed(candidates.filter((id) => visible.includes(id))),
  } as unknown as ProjectRolePort["Service"]);

const layer = FactoryCoordinator.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

it.layer(layer)("subscribeInboxChanges", (it) => {
  describe("two clients", () => {
    it.effect("ticks every open client when a change commits", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
          const client = () =>
            subscribeInboxChanges(coordinator.subscribeCommits, Option.none(), session).pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.forkScoped({ startImmediately: true }),
            );
          const [web, desktop] = [yield* client(), yield* client()];
          // Each client subscribes on its own fiber; let both start before the change commits.
          yield* TestClock.adjust("1 second");
          yield* coordinator.appendEvent(event("req-held"));
          yield* TestClock.adjust("1 second");
          const [webTicks, desktopTicks] = [yield* Fiber.join(web), yield* Fiber.join(desktop)];
          assert.strictEqual(webTicks.length, 1);
          assert.strictEqual(desktopTicks.length, 1);
          assert.isNumber(webTicks[0]?.serverNow);
        }),
      ),
    );
  });

  it.effect("hears a change only once it commits; a rolled-back one never", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const sql = yield* SqlClient.SqlClient;
        const first = yield* coordinator.subscribeCommits.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* coordinator.appendEvent(event("req-rolled-back"));
              yield* coordinator.notifyStatusChange(FactoryRequestId.make("req-rolled-back"));
              return yield* Effect.fail("abort");
            }),
          )
          .pipe(Effect.ignore);
        yield* sql.withTransaction(
          coordinator.notifyStatusChange(FactoryRequestId.make("req-held")),
        );
        assert.deepStrictEqual(yield* Fiber.join(first), ["req-held"]);
      }),
    ),
  );

  it.effect("coalesces a burst into one tick", () =>
    Effect.gen(function* () {
      const ids = ["req-a", "req-a", "req-b"].map((id) => FactoryRequestId.make(id));
      const ticks = yield* subscribeInboxChanges(
        Stream.fromIterable(ids),
        Option.none(),
        session,
      ).pipe(Stream.runCollect);
      assert.strictEqual(ticks.length, 1);
    }),
  );

  it.effect("never tells a client about a request it cannot read", () =>
    Effect.gen(function* () {
      const commits = (...ids: string[]) =>
        Stream.fromIterable(ids.map((id) => FactoryRequestId.make(id)));
      const hidden = yield* subscribeInboxChanges(
        commits("req-hidden"),
        roles(["req-mine"]),
        session,
      ).pipe(Stream.runCollect);
      assert.strictEqual(hidden.length, 0);
      const mixed = yield* subscribeInboxChanges(
        commits("req-hidden", "req-mine"),
        roles(["req-mine"]),
        session,
      ).pipe(Stream.runCollect);
      assert.strictEqual(mixed.length, 1);
      assert.deepStrictEqual(mixed[0]?.changes, [
        { projectId: ProjectId.make("mine"), requestId: FactoryRequestId.make("req-mine") },
      ]);
    }),
  );

  it.effect("subscribes before the reconnect tick and filters intake projects after commit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const commits = yield* coordinator.openBoardChanges;
        const sql = yield* SqlClient.SqlClient;
        const mine = ProjectId.make("mine");
        yield* sql
          .withTransaction(
            coordinator.notifyProjectChange(mine).pipe(Effect.andThen(Effect.fail("abort"))),
          )
          .pipe(Effect.ignore);
        yield* coordinator.notifyProjectChange(ProjectId.make("hidden"));
        yield* coordinator.notifyProjectChange(mine);
        const ticks = yield* subscribeInboxChanges(commits, roles([]), session, true).pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust("500 millis");
        const results = yield* Fiber.join(ticks);
        assert.isUndefined(results[0]?.changes);
        assert.deepStrictEqual(results[1]?.changes, [{ projectId: mine }]);
      }),
    ),
  );

  it.effect("refuses a session that is not a registered principal", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const error = yield* subscribeInboxChanges(
        coordinator.subscribeCommits,
        roles([], false),
        session,
      ).pipe(Stream.runCollect, Effect.flip);
      assert.strictEqual(error._tag, "FactoryInboxError");
      assert.isTrue(error.message.startsWith("not_permitted:"));
    }),
  );
});
