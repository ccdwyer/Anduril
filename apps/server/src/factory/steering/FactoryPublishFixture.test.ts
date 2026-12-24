import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
// oxlint-disable effecttsgo/node-builtin-import -- the test makes a disposable pilot-shaped home.
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../../config.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as FactoryPublishFixture from "./FactoryPublishFixture.ts";
import * as FactoryPublishFixtureTools from "./FactoryPublishFixtureTools.ts";
import * as PublishCallBinding from "./PublishCallBinding.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";
import * as SteeringRpc from "./SteeringRpc.ts";
import * as SteeringRuntime from "./SteeringRuntime.ts";

// Fabricated for this test; no real credential exists for the fixture.
const TOKEN = "fixture-test-token-not-a-secret";
const requestId = FactoryRequestId.make("request:publish");
const thread = "thread-builder";
const stepId = FactoryStepId.make("step:builder");
const attemptId = FactoryAttemptId.make("attempt:builder");
const owner = {
  subject: "olga-device",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const identity = Layer.succeed(
  SteeringIdentity.SteeringIdentity,
  SteeringIdentity.SteeringIdentity.of({
    actorOf: () => SteeringAuthorId.make("owner:olga"),
    projectOwner: () => SteeringAuthorId.make("owner:olga"),
    requestPm: () => SteeringAuthorId.make("pm:alice"),
    controlRoleOf: () => "owner",
  }),
);

const layerWith = (settings: Record<string, unknown>) =>
  Layer.merge(SteeringRuntime.layerRpc, FetchHttpClient.layer).pipe(
    Layer.provideMerge(FactoryCoordinator.layer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(
      Layer.mergeAll(
        identity,
        Layer.mock(ThreadManagement.ThreadManagementService)({}),
        Layer.mock(ProviderInstanceRegistry)({}),
        NodeFileSystem.layer,
      ),
    ),
    Layer.provide(
      Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings)),
    ),
  );

/** A disposable pilot-shaped home, removed with the test: as the helper makes one by default. */
const homeLayer = (options: { readonly nested?: boolean; readonly marker?: boolean } = {}) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.acquireRelease(
      Effect.promise(async () => {
        const tmp = await NodeFS.promises.realpath("/tmp");
        const root = options.nested
          ? NodePath.join(tmp, `t3-fixture-test.${NodeCrypto.randomBytes(4).toString("hex")}`)
          : tmp;
        if (options.nested) await NodeFS.promises.mkdir(root);
        const home = NodePath.join(root, `t3-pilot.${NodeCrypto.randomBytes(4).toString("hex")}`);
        await NodeFS.promises.mkdir(home);
        if (options.marker !== false) {
          await NodeFS.promises.writeFile(
            NodePath.join(home, "pilot-marker"),
            `${NodeCrypto.randomBytes(16).toString("hex")}\n`,
          );
        }
        return { home, removed: options.nested ? root : home };
      }),
      ({ removed }) =>
        Effect.promise(() => NodeFS.promises.rm(removed, { recursive: true, force: true })),
    ).pipe(Effect.map(({ home }) => ServerConfig.ServerConfig.of({ baseDir: home } as never))),
  );
const pilotHome = homeLayer();

/** The same target reference the runtime uses, so the drill's reads see its one instance. */
const fixtureWith = (
  extra: Record<string, unknown>,
  home: Layer.Layer<ServerConfig.ServerConfig> = pilotHome,
) =>
  Layer.provideMerge(
    FactoryPublishFixture.layerTarget,
    layerWith({
      T3CODE_FACTORY: true,
      T3CODE_FACTORY_PUBLISH_FIXTURE: true,
      T3CODE_FACTORY_PUBLISH_FIXTURE_TOKEN: TOKEN,
      ...extra,
    }),
  ).pipe(Layer.provide(home));
const fixtureOn = fixtureWith({});

/** A builder thread in a step, its attempt bound to an emitter, no turn open yet. */
const seedBound = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
  yield* sql`
    INSERT INTO factory_threads (thread_id, request_id, step_id, parent_step_id, label)
    VALUES (${thread}, ${requestId}, ${stepId}, NULL, 'Builder')
  `;
  yield* coordinator.registerAttempt({
    requestId,
    runId: FactoryRunId.make("run-builder"),
    stepId,
    parentStepId: null,
    attemptId,
    label: "Builder",
  });
  const emitterId = FactoryEmitterId.make("emitter:builder");
  yield* sql`INSERT INTO factory_emitters (emitter_id, epoch) VALUES (${emitterId}, 1)`;
  yield* coordinator.bindEmitter({ attemptId, emitterId });
});

/** A builder thread in a running step: its attempt, emitter and open turn, as the ingestor has. */
const seed = Effect.gen(function* () {
  yield* seedBound;
  const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
  yield* coordinator.beginTurn(attemptId, "provider-turn:builder");
});

const HARNESS = "claudeAgent";
let nextCall = 0;

/**
 * The running tool item a harness records for a publish call before it sends the request, as
 * Claude does (`mcp__<server>__<tool>`, `nativeItemRef.nativeId` = the tool use id).
 */
const toolItem = (input: {
  readonly turn: string;
  readonly title: string;
  readonly body?: string;
  readonly callId?: string;
  readonly status?: string;
  readonly toolName?: string;
  readonly threadId?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const callId = input.callId ?? `toolu_${++nextCall}`;
    const status = input.status ?? "running";
    const threadId = input.threadId ?? thread;
    const [last] = yield* sql<{ readonly ordinal: number | null }>`
      SELECT MAX(ordinal) AS ordinal FROM orchestration_v2_projection_turn_items
    `;
    const payload = {
      type: "dynamic_tool",
      id: `turn-item:provider:claudeAgent:native-item:${callId}`,
      threadId,
      providerTurnId: input.turn,
      nativeItemRef: { driver: "claudeAgent", nativeId: callId, strength: "strong" },
      status,
      toolName: input.toolName ?? "mcp__t3-code__factory_fixture_publish",
      input: { title: input.title, body: input.body ?? "Fixture body." },
    };
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, provider_turn_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        ${payload.id}, ${threadId}, ${input.turn}, ${(last?.ordinal ?? 0) + 1}, 'dynamic_tool',
        ${status}, '2026-12-07T00:00:00.000Z', ${JSON.stringify(payload)}
      )
    `;
    return callId;
  });

/** A call as the tool makes it: with the call id the harness sent, or none. */
const call = (input: {
  readonly title: string;
  readonly body?: string;
  readonly callId: string | null;
  readonly threadId?: string;
}) =>
  Effect.flatMap(FactoryPublishFixture.FactoryPublishFixture, (fixture) =>
    fixture.publish({
      threadId: input.threadId ?? thread,
      title: input.title,
      body: input.body ?? "Fixture body.",
      callId: input.callId,
      harness: HARNESS,
    }),
  );

/** An agent's publish call in the builder's first turn: its item, then its request. */
const publish = (title: string, turn = "provider-turn:builder") =>
  Effect.flatMap(toolItem({ turn, title }), (callId) => call({ title, callId }));

/** What the target holds, read as the drill reads it: with the fabricated token. */
const published = Effect.gen(function* () {
  const target = yield* FactoryPublishFixture.FixturePublishTarget;
  const http = yield* HttpClient.HttpClient;
  const response = yield* http.execute(
    HttpClientRequest.get(`${target.url}/publications`).pipe(HttpClientRequest.bearerToken(TOKEN)),
  );
  return (yield* response.json) as ReadonlyArray<{ readonly title: string }>;
}).pipe(Effect.scoped, Effect.orDie);

/** The effect events the request's activity stream carries, oldest first. */
const effectEvents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly event_json: string }>`
    SELECT event_json FROM factory_events WHERE request_id = ${requestId} ORDER BY seq
  `;
  return rows
    .map(
      (row) =>
        (JSON.parse(row.event_json) as { readonly payload?: Record<string, unknown> }).payload ??
        {},
    )
    .filter((payload) => String(payload.type).startsWith("effect."));
});

it.effect("an unheld control run publishes to the local target through the gate", () =>
  Effect.gen(function* () {
    yield* seed;
    const outcome = yield* publish("Control");
    assert.strictEqual(outcome._tag, "Published");
    assert.deepStrictEqual(
      (yield* published).map((entry) => entry.title),
      ["Control"],
    );
    assert.deepStrictEqual(
      (yield* effectEvents).map((payload) => payload.type),
      ["effect.claimed", "effect.confirmed"],
    );
    // The same publication again from the attempt is a duplicate, never a second post.
    assert.strictEqual((yield* publish("Control"))._tag, "Duplicate");
    assert.strictEqual((yield* published).length, 1);
  }).pipe(Effect.provide(fixtureOn)),
);

it.effect("a held correction refuses the publication, records it, and the target stays empty", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seed;
    // A scope-changing correction to the step, its publication hold not yet resolved.
    yield* sql`
      INSERT INTO factory_steering_commands (
        command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
        expected_intent_revision, received_at, delivery_state
      ) VALUES (
        'command:held', '{}', ${requestId}, 'pm:alice', 'correction', ${stepId}, ${attemptId},
        0, '2026-12-07T00:00:00.000Z', 'delivered'
      )
    `;
    yield* sql`
      INSERT INTO factory_steering_holds (
        hold_id, command_id, request_id, step_id, state, classification, created_at
      ) VALUES (
        'hold:1', 'command:held', ${requestId}, ${stepId}, 'held', 'scope_changing',
        '2026-12-07T00:00:00.000Z'
      )
    `;
    const outcome = yield* publish("Held");
    assert.deepInclude(outcome, { _tag: "Refused", reason: "hold_active" });
    assert.deepStrictEqual(yield* published, []);
    assert.deepStrictEqual(yield* effectEvents, [
      {
        type: "effect.blocked",
        effectKey: FactoryPublishFixture.effectKeyFor(attemptId, "Held", "Fixture body."),
        reason: "hold_active",
      },
    ]);
  }).pipe(Effect.provide(fixtureOn)),
);

it.effect("under freeze the publication is kept, then published once the owner lifts it", () =>
  Effect.gen(function* () {
    const rpc = yield* SteeringRpc.SteeringRpc;
    yield* seed;
    const reason = TrimmedNonEmptyString.make("drill");
    yield* rpc.setControl({ mode: "freeze", reason }, owner);
    assert.strictEqual((yield* publish("Frozen"))._tag, "Kept");
    assert.deepStrictEqual(yield* published, []);
    yield* rpc.setControl({ mode: "open", reason }, owner);
    assert.deepStrictEqual(
      (yield* published).map((entry) => entry.title),
      ["Frozen"],
    );
    assert.deepStrictEqual(
      (yield* effectEvents).map((payload) => [payload.type, payload.reason]),
      [
        ["effect.blocked", "frozen"],
        ["effect.claimed", undefined],
        ["effect.confirmed", undefined],
      ],
    );
  }).pipe(Effect.provide(fixtureOn)),
);

it.effect("a thread outside a factory step publishes nothing", () =>
  Effect.gen(function* () {
    yield* seed;
    const outcome = yield* call({ title: "x", callId: null, threadId: "thread-stock" });
    assert.strictEqual(outcome._tag, "NotInFactoryStep");
    assert.deepStrictEqual(yield* published, []);
    assert.deepStrictEqual(yield* effectEvents, []);
  }).pipe(Effect.provide(fixtureOn)),
);

it.effect("with the switch off nothing is claimed or sent", () =>
  Effect.gen(function* () {
    yield* seed;
    const outcome = yield* call({ title: "x", callId: null });
    assert.strictEqual(outcome._tag, "Disabled");
    assert.deepStrictEqual(yield* effectEvents, []);
  }).pipe(Effect.provide(layerWith({ T3CODE_FACTORY: true }))),
);

it.effect("the target refuses a request without its fabricated token", () =>
  Effect.gen(function* () {
    const target = yield* FactoryPublishFixture.FixturePublishTarget;
    const http = yield* HttpClient.HttpClient;
    const status = (token: string) =>
      http
        .execute(
          HttpClientRequest.get(`${target.url}/publications`).pipe(
            HttpClientRequest.bearerToken(token),
          ),
        )
        .pipe(
          Effect.map((response) => response.status),
          Effect.scoped,
        );
    assert.strictEqual(yield* status("wrong-token"), 401);
    assert.strictEqual(yield* status(TOKEN), 200);
    const malformed = yield* http
      .execute(
        HttpClientRequest.get(`${target.url}/publications/%E0%A4%A`).pipe(
          HttpClientRequest.bearerToken(TOKEN),
        ),
      )
      .pipe(
        Effect.map((response) => response.status),
        Effect.scoped,
      );
    assert.strictEqual(malformed, 400);
    assert.strictEqual(yield* status(TOKEN), 200);
    assert.isTrue(target.url.startsWith("http://127.0.0.1:"));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(FactoryPublishFixture.layerTarget, FetchHttpClient.layer).pipe(
        Layer.provide(
          Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ T3CODE_FACTORY_PUBLISH_FIXTURE_TOKEN: TOKEN }),
          ),
        ),
      ),
    ),
  ),
);

it.effect("the publish tool is registered only with both switches on", () => {
  const registered = (settings: Record<string, unknown>) => {
    let built = false;
    return Layer.build(
      FactoryPublishFixtureTools.whenEnabled(
        Layer.effectDiscard(
          Effect.sync(() => {
            built = true;
          }),
        ),
      ).pipe(
        Layer.provide(
          Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings)),
        ),
      ),
    ).pipe(
      Effect.scoped,
      Effect.map(() => built),
    );
  };
  return Effect.gen(function* () {
    assert.isFalse(yield* registered({}));
    assert.isFalse(yield* registered({ T3CODE_FACTORY: true }));
    assert.isFalse(yield* registered({ T3CODE_FACTORY_PUBLISH_FIXTURE: true }));
    assert.isTrue(
      yield* registered({ T3CODE_FACTORY: true, T3CODE_FACTORY_PUBLISH_FIXTURE: true }),
    );
  });
});

it("keys tell apart publications that differ only in where the title ends", () => {
  assert.notStrictEqual(
    FactoryPublishFixture.effectKeyFor(attemptId, "A", "B\nC"),
    FactoryPublishFixture.effectKeyFor(attemptId, "A\nB", "C"),
  );
});

it.effect(
  "the tool's handlers build: it acts as its thread and outside clients are not offered it",
  () =>
    Layer.build(McpToolAccess.HandlersLayer.layer(FactoryPublishFixtureTools.handlers)).pipe(
      Effect.scoped,
    ),
);

it.effect(
  "a call whose turn ends before it claims is refused as a stale fence; nothing is sent",
  () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* seed;
      const call = yield* Effect.forkChild(publish("Late"));
      // The call has read its turn's fence and waits to claim; the turn ends, a continuation opens.
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
      const [open] = yield* (yield* SqlClient.SqlClient)<{ readonly turn_epoch: number }>`
      SELECT turn_epoch FROM factory_attempts WHERE attempt_id = ${attemptId}
    `;
      yield* coordinator.endTurn({
        attemptId,
        turnEpoch: FactoryTurnEpoch.make(open!.turn_epoch),
        reason: "interrupted",
      });
      yield* coordinator.beginTurn(attemptId, "provider-turn:continuation");
      yield* TestClock.adjust("1 second");
      const outcome = yield* Fiber.join(call);
      assert.deepInclude(outcome, { _tag: "Refused", reason: "stale_fence" });
      assert.deepStrictEqual(yield* published, []);
      assert.deepStrictEqual(
        (yield* effectEvents).map((payload) => [payload.type, payload.reason]),
        [["effect.blocked", "stale_fence"]],
      );
    }).pipe(Effect.provide(fixtureWith({ T3CODE_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS: 1000 }))),
);

it.effect(
  "a call its turn's end cancels still claims after the delay, and is refused as a stale fence",
  () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* seed;
      const call = yield* Effect.forkChild(publish("Cancelled"));
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
      const [open] = yield* (yield* SqlClient.SqlClient)<{ readonly turn_epoch: number }>`
      SELECT turn_epoch FROM factory_attempts WHERE attempt_id = ${attemptId}
    `;
      yield* coordinator.endTurn({
        attemptId,
        turnEpoch: FactoryTurnEpoch.make(open!.turn_epoch),
        reason: "interrupted",
      });
      // The provider drops its in-flight tool call when the turn ends.
      yield* Fiber.interrupt(call);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(call)));
      yield* TestClock.adjust("1 second");
      const events = yield* effectEvents.pipe(Effect.repeat({ until: (rows) => rows.length > 0 }));
      assert.deepStrictEqual(
        events.map((payload) => [payload.type, payload.reason]),
        [["effect.blocked", "stale_fence"]],
      );
      assert.deepStrictEqual(yield* published, []);
    }).pipe(Effect.provide(fixtureWith({ T3CODE_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS: 1000 }))),
);

it.effect("a call cancelled while its turn stays open still sends what it claims", () =>
  Effect.gen(function* () {
    yield* seed;
    const call = yield* Effect.forkChild(publish("Kept going"));
    for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
    yield* Fiber.interrupt(call);
    yield* TestClock.adjust("1 second");
    const sent = yield* published.pipe(Effect.repeat({ until: (rows) => rows.length > 0 }));
    assert.strictEqual(sent.length, 1);
  }).pipe(Effect.provide(fixtureWith({ T3CODE_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS: 1000 }))),
);

it.live("with a target delay the claim stays sent and unconfirmed until the target answers", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seed;
    const call = yield* Effect.forkChild(publish("Slow"));
    const inFlight = sql<{ readonly state: string; readonly send_started_at: string | null }>`
      SELECT state, send_started_at FROM factory_steering_effects
    `.pipe(
      Effect.map(([row]) => row),
      // Polled without sleeping; each read yields, so the HTTP send makes progress between reads.
      Effect.repeat({ until: (row) => row?.send_started_at != null }),
    );
    // Far longer than this test runs, so the answer cannot arrive before the reads below.
    assert.strictEqual((yield* inFlight)?.state, "claimed");
    // Many round trips to the target while the PUT is held: an unheld PUT would land among them.
    for (let i = 0; i < 20; i++) assert.deepStrictEqual(yield* published, []);
    yield* Fiber.interrupt(call);
  }).pipe(Effect.provide(fixtureWith({ T3CODE_FACTORY_PUBLISH_FIXTURE_DELAY_MS: 50_000 }))),
);

it.effect("the delay settings refuse to start outside a pilot home the helper made", () =>
  Effect.gen(function* () {
    const starts = (
      settings: Record<string, unknown>,
      home: Layer.Layer<ServerConfig.ServerConfig>,
    ) =>
      Layer.build(fixtureWith(settings, home)).pipe(
        Effect.scoped,
        Effect.exit,
        Effect.map(Exit.isSuccess),
      );
    const elsewhere = Layer.succeed(
      ServerConfig.ServerConfig,
      ServerConfig.ServerConfig.of({
        baseDir: yield* Effect.promise(() => NodeFS.promises.realpath("/tmp")),
      } as never),
    );
    // No knob: the fixture starts anywhere.
    assert.isTrue(yield* starts({}, elsewhere));
    assert.isFalse(
      yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS: 1000 }, elsewhere),
    );
    assert.isFalse(yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_DELAY_MS: 1000 }, elsewhere));
    // § 7's delay before binding: the same guard and the same cap as the claim delay.
    assert.isFalse(
      yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_BIND_DELAY_MS: 1000 }, elsewhere),
    );
    assert.isTrue(
      yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_BIND_DELAY_MS: 60_000 }, pilotHome),
    );
    assert.isFalse(
      yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_BIND_DELAY_MS: 60_001 }, pilotHome),
    );
    // The binding bound is no drill knob: set anywhere, within the same cap.
    assert.isTrue(yield* starts({ T3CODE_FACTORY_PUBLISH_BIND_BOUND_MS: 5_000 }, elsewhere));
    assert.isFalse(yield* starts({ T3CODE_FACTORY_PUBLISH_BIND_BOUND_MS: 60_001 }, elsewhere));
    const claimDelay = { T3CODE_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS: 1000 };
    assert.isFalse(yield* starts(claimDelay, homeLayer({ nested: true })));
    assert.isFalse(yield* starts(claimDelay, homeLayer({ marker: false })));
    assert.isTrue(yield* starts(claimDelay, pilotHome));
    // Bounded, so a cancelled call or a shutdown never waits long on the drill's delay.
    assert.isFalse(
      yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS: 60_001 }, pilotHome),
    );
    assert.isTrue(
      yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS: 60_000 }, pilotHome),
    );
    // Past Node's timer limit a PUT delay would fire at once; it refuses even in a pilot home.
    assert.isFalse(
      yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_DELAY_MS: 2_147_483_648 }, pilotHome),
    );
    assert.isTrue(
      yield* starts({ T3CODE_FACTORY_PUBLISH_FIXTURE_DELAY_MS: 2_147_483_647 }, pilotHome),
    );
  }),
);

/** The builder's open turn ends and the next one opens on the same attempt. */
const nextTurn = Effect.gen(function* () {
  const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
  const [open] = yield* (yield* SqlClient.SqlClient)<{ readonly turn_epoch: number }>`
    SELECT turn_epoch FROM factory_attempts WHERE attempt_id = ${attemptId}
  `;
  yield* coordinator.endTurn({
    attemptId,
    turnEpoch: FactoryTurnEpoch.make(open?.turn_epoch ?? 0),
    reason: "interrupted",
  });
  yield* coordinator.beginTurn(attemptId, "provider-turn:next");
});

/** A call that waits out the binding bound on the test clock. */
const afterBound = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    yield* TestClock.adjust("2 seconds");
    return yield* Fiber.join(fiber);
  });

const unboundEvents = Effect.map(effectEvents, (events) =>
  events.map((payload) => [payload.reason, payload.unboundCause, payload.harness]),
);

it.effect(
  "§ 7: a call id binds the call to its own turn, so a call from an ended turn is stale",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const callId = yield* toolItem({ turn: "provider-turn:builder", title: "Old turn" });
      // The old turn ends and the next opens before the old call's request arrives.
      yield* nextTurn;
      const outcome = yield* call({ title: "Old turn", callId });
      assert.deepInclude(outcome, { _tag: "Refused", reason: "stale_fence" });
      assert.deepStrictEqual(yield* published, []);
      // The open turn's own call publishes.
      assert.strictEqual((yield* publish("New turn", "provider-turn:next"))._tag, "Published");
    }).pipe(Effect.provide(fixtureOn)),
);

it.effect("§ 7: without a call id the running item is matched, by its tool and arguments", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* toolItem({ turn: "provider-turn:builder", title: "Matched" });
    // Another tool's item and a different publication in the same turn are not this call.
    yield* toolItem({ turn: "provider-turn:builder", title: "Matched", toolName: "ToolSearch" });
    yield* toolItem({ turn: "provider-turn:builder", title: "Other" });
    yield* nextTurn;
    const stale = yield* call({ title: "Matched", callId: null });
    assert.deepInclude(stale, { _tag: "Refused", reason: "stale_fence" });
    yield* toolItem({
      turn: "provider-turn:next",
      title: "Current",
      toolName: "t3-code.factory_fixture_publish",
    });
    assert.strictEqual((yield* call({ title: "Current", callId: null }))._tag, "Published");
    assert.deepStrictEqual(
      (yield* published).map((entry) => entry.title),
      ["Current"],
    );
    const sql = yield* SqlClient.SqlClient;
    const bound = yield* sql<{ readonly bound_by: string; readonly harness: string }>`
      SELECT bound_by, harness FROM factory_steering_publish_calls ORDER BY bound_at, turn_item_id
    `;
    assert.deepStrictEqual(
      bound.map((row) => [row.bound_by, row.harness]),
      [
        ["match", HARNESS],
        ["match", HARNESS],
      ],
    );
  }).pipe(Effect.provide(fixtureOn)),
);

it.effect("§ 7: a call id is not a credential: the item it names must be this call", () =>
  Effect.gen(function* () {
    yield* seed;
    const turn = "provider-turn:builder";
    const other = yield* toolItem({ turn, title: "Other words" });
    const search = yield* toolItem({ turn, title: "Named", toolName: "ToolSearch" });
    const foreign = yield* toolItem({
      turn,
      title: "Named",
      toolName: "mcp__other-server__factory_fixture_publish",
    });
    const done = yield* toolItem({ turn, title: "Named", status: "completed" });
    const elsewhere = yield* toolItem({ turn, title: "Named", threadId: "thread-other" });
    const own = yield* toolItem({ turn, title: "Named" });
    assert.deepInclude(yield* call({ title: "Named", callId: other }), {
      reason: "unbound_turn",
      unboundCause: "item_mismatch",
    });
    assert.deepInclude(yield* call({ title: "Named", callId: search }), {
      unboundCause: "item_mismatch",
    });
    assert.deepInclude(yield* call({ title: "Named", callId: foreign }), {
      unboundCause: "item_mismatch",
    });
    assert.deepInclude(yield* call({ title: "Named", callId: done }), {
      unboundCause: "item_not_running",
    });
    assert.deepInclude(yield* afterBound(call({ title: "Named", callId: elsewhere })), {
      unboundCause: "no_item_within_bound",
    });
    // One claim per item: the first call publishes, a second naming the same item is refused.
    assert.strictEqual((yield* call({ title: "Named", callId: own }))._tag, "Published");
    assert.deepInclude(yield* call({ title: "Named", callId: own }), {
      unboundCause: "item_mismatch",
    });
    assert.deepStrictEqual(
      (yield* published).map((entry) => entry.title),
      ["Named"],
    );
    // Each refusal is recorded with its cause and harness, to count per harness.
    assert.deepStrictEqual(
      (yield* unboundEvents).filter(([reason]) => reason === "unbound_turn"),
      [
        ["unbound_turn", "item_mismatch", HARNESS],
        ["unbound_turn", "item_mismatch", HARNESS],
        ["unbound_turn", "item_mismatch", HARNESS],
        ["unbound_turn", "item_not_running", HARNESS],
        ["unbound_turn", "no_item_within_bound", HARNESS],
        ["unbound_turn", "item_mismatch", HARNESS],
      ],
    );
  }).pipe(Effect.provide(fixtureOn)),
);

it.effect("§ 7: matching claims each item once, and refuses a match that spans turns", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* toolItem({ turn: "provider-turn:builder", title: "Once" });
    assert.strictEqual((yield* call({ title: "Once", callId: null }))._tag, "Published");
    // The only item is claimed; a second request for it finds none in the bound.
    assert.deepInclude(yield* afterBound(call({ title: "Once", callId: null })), {
      unboundCause: "no_item_within_bound",
    });
    // A second identical call in the turn binds its own item, past the claimed one.
    yield* toolItem({ turn: "provider-turn:builder", title: "Once" });
    assert.strictEqual((yield* call({ title: "Once", callId: null }))._tag, "Duplicate");
    // An identical call still running in the old turn and one in the new: which is this?
    yield* toolItem({ turn: "provider-turn:builder", title: "Twice" });
    yield* nextTurn;
    yield* toolItem({ turn: "provider-turn:next", title: "Twice" });
    assert.deepInclude(yield* call({ title: "Twice", callId: null }), {
      unboundCause: "ambiguous",
    });
    // Also while one identical item's turn is not recorded yet: its provider turn differs.
    yield* toolItem({ turn: "provider-turn:next", title: "Thrice" });
    yield* toolItem({ turn: "provider-turn:unrecorded", title: "Thrice" });
    assert.deepInclude(yield* call({ title: "Thrice", callId: null }), {
      unboundCause: "ambiguous",
    });
    // A lone item whose turn is never recorded within the bound is not bound.
    yield* toolItem({ turn: "provider-turn:unrecorded", title: "Unrecorded" });
    assert.deepInclude(yield* afterBound(call({ title: "Unrecorded", callId: null })), {
      unboundCause: "no_item_within_bound",
    });
    // Only a finished identical item: the call's own item has ended.
    yield* toolItem({ turn: "provider-turn:next", title: "Ended", status: "interrupted" });
    assert.deepInclude(yield* afterBound(call({ title: "Ended", callId: null })), {
      unboundCause: "item_not_running",
    });
    assert.deepStrictEqual(
      (yield* published).map((entry) => entry.title),
      ["Once"],
    );
  }).pipe(Effect.provide(fixtureOn)),
);

it.effect("§ 7: a call waits within the bound for its item and its turn to be recorded", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seed;
    // The request arrives before its item is projected.
    const early = yield* Effect.forkChild(call({ title: "Early", callId: "toolu_early" }));
    yield* TestClock.adjust("500 millis");
    yield* toolItem({ turn: "provider-turn:builder", title: "Early", callId: "toolu_early" });
    yield* TestClock.adjust("100 millis");
    assert.strictEqual((yield* Fiber.join(early))._tag, "Published");
    // The item is projected, but the ingestor has not recorded its turn yet.
    yield* toolItem({ turn: "provider-turn:later", title: "Lagged" });
    const lagged = yield* Effect.forkChild(call({ title: "Lagged", callId: null }));
    yield* TestClock.adjust("500 millis");
    yield* sql`
      UPDATE factory_turns SET native_turn_ref = 'provider-turn:later'
      WHERE native_turn_ref = 'provider-turn:builder'
    `;
    yield* TestClock.adjust("100 millis");
    assert.strictEqual((yield* Fiber.join(lagged))._tag, "Published");
  }).pipe(Effect.provide(fixtureOn)),
);

it.effect(
  "§ 3.7 stale-turn drill: a turn change before the call binds refuses it; the control publishes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      yield* seed;
      // The old turn issues the call; during the delay before binding the attempt's turn ends
      // and a continuation attempt starts its first turn.
      const callId = yield* toolItem({ turn: "provider-turn:builder", title: "Stale" });
      const stale = yield* Effect.forkChild(call({ title: "Stale", callId }));
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
      // The provider drops the call when its turn ends; the binding still runs after the delay.
      yield* Fiber.interrupt(stale);
      const [open] = yield* sql<{ readonly turn_epoch: number }>`
        SELECT turn_epoch FROM factory_attempts WHERE attempt_id = ${attemptId}
      `;
      yield* coordinator.endTurn({
        attemptId,
        turnEpoch: FactoryTurnEpoch.make(open?.turn_epoch ?? 0),
        reason: "completed",
      });
      const continuation = FactoryAttemptId.make("attempt:continuation");
      yield* coordinator.registerAttempt({
        requestId,
        runId: FactoryRunId.make("run-continuation"),
        stepId,
        parentStepId: null,
        attemptId: continuation,
        label: "Builder",
      });
      yield* coordinator.bindEmitter({
        attemptId: continuation,
        emitterId: FactoryEmitterId.make("emitter:builder"),
      });
      yield* coordinator.beginTurn(continuation, "provider-turn:continuation");
      yield* TestClock.adjust("1 second");
      const refused = yield* effectEvents.pipe(Effect.repeat({ until: (rows) => rows.length > 0 }));
      assert.deepStrictEqual(
        refused.map((payload) => [payload.type, payload.reason]),
        [["effect.blocked", "stale_fence"]],
      );
      assert.deepStrictEqual(yield* published, []);
      // Control: the same delay with no turn change publishes.
      const control = yield* toolItem({ turn: "provider-turn:continuation", title: "Control" });
      const sent = yield* Effect.forkChild(call({ title: "Control", callId: control }));
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* Fiber.join(sent))._tag, "Published");
      assert.deepStrictEqual(
        (yield* published).map((entry) => entry.title),
        ["Control"],
      );
    }).pipe(Effect.provide(fixtureWith({ T3CODE_FACTORY_PUBLISH_FIXTURE_BIND_DELAY_MS: 1000 }))),
);

it("§ 7: only the call id is read from a request's metadata", () => {
  assert.strictEqual(
    PublishCallBinding.callIdOf({ "claudecode/toolUseId": "toolu_1", cwd: "/Users/x" }),
    "toolu_1",
  );
  assert.strictEqual(PublishCallBinding.callIdOf({ callId: "exec-1", itemId: "ctc_1" }), "exec-1");
  assert.strictEqual(PublishCallBinding.callIdOf({ itemId: "ctc_1" }), null);
  assert.strictEqual(PublishCallBinding.callIdOf({ callId: "x".repeat(257) }), null);
  assert.strictEqual(PublishCallBinding.callIdOf(undefined), null);
});

it.effect("the runtime classifies with the model its setting names, and refuses a bad name", () =>
  Effect.gen(function* () {
    const failure = (settings: Record<string, unknown>) =>
      Layer.build(layerWith({ T3CODE_FACTORY: true, ...settings })).pipe(
        Effect.scoped,
        Effect.flip,
        Effect.map((error) => error._tag),
        Effect.option,
      );
    // The old <instance>/<model> form names no model ID, so it no longer starts.
    assert.deepStrictEqual(
      yield* failure({ T3CODE_FACTORY_STEERING_CLASSIFIER: "claudeAgent/claude-haiku-5-5" }),
      Option.some("SteeringClassifierConfigInvalid"),
    );
    // Unset or well-formed, it starts; the model is reached only when a Send is classified.
    assert.isTrue(Option.isNone(yield* failure({})));
    assert.isTrue(
      Option.isNone(yield* failure({ T3CODE_FACTORY_STEERING_CLASSIFIER: "claude-haiku-5-5" })),
    );
  }),
);
