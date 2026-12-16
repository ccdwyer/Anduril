import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { GITHUB_ISSUES_PLUGIN_NAME, SLACK_PLUGIN_NAME } from "./SourceEvents.ts";
import { SourceIdentity, layer as identityLayer } from "./SourceIdentity.ts";
import { layerVerifiedDeliveryObservers } from "../intake/IntakeRuntime.ts";
import {
  VerifiedDeliveryObservers,
  type VerifiedDelivery,
} from "../intake/webhooks/VerifiedDeliveryObservers.ts";
import { SourceIntake, layer as intakeLayer } from "./SourceIntake.ts";
import { SourceIntakeStore, layer as storeLayer, sourceRequestIdFor } from "./SourceIntakeStore.ts";
import { layer as closuresLayer } from "./SourceClosures.ts";
import { layer as syncLayer } from "./SourceRequestSync.ts";
import { runFactorySourceMigrations } from "./SourcesMigrations.ts";
import {
  bytes,
  githubIssueEvent,
  githubUsers,
  slackEvent,
  slackUrlVerification,
} from "./fixtures/sourceFixtures.ts";
import { makeSourceRequests } from "./fixtures/fakeSourceRequests.ts";
import { ALICE, OWNER, PROJECT, makeRoles } from "./fixtures/sourceRoles.ts";

const BINDING = {
  githubBotLogins: ["anduril-factory[bot]"],
  slackBotUserIds: ["U0FACTORY"],
  githubRepositories: ["acme/storefront"],
  githubOpenLabel: "factory",
  githubBugLabel: "bug",
  slackTeamId: "T0ACME",
  slackChannels: ["C0STORE"],
};
const GITHUB_THREAD = "github:7001:42";

const delivery = (
  pluginName: string,
  payload: unknown,
  config: Readonly<Record<string, unknown>> = BINDING,
): VerifiedDelivery => ({
  projectId: PROJECT,
  pluginName,
  rawBody: bytes(payload),
  payloadSha256: "unused-by-sources",
  receivedAtMs: 1_765_530_000_000,
  events: [],
  config,
});

const setup = (
  roles: ReturnType<typeof makeRoles>,
  requests?: ReturnType<typeof makeSourceRequests>,
) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const base = Layer.mergeAll(storeLayer, identityLayer.pipe(Layer.provide(roles.layer))).pipe(
    Layer.provide(sqlite),
  );
  const services =
    requests === undefined
      ? base
      : Layer.merge(
          base,
          syncLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                sqlite,
                base,
                requests.layer,
                closuresLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, roles.layer))),
              ),
            ),
          ),
        );
  return Layer.mergeAll(sqlite, services, intakeLayer.pipe(Layer.provide(services)));
};

const linkAlice = Effect.gen(function* () {
  yield* runFactorySourceMigrations();
  const identity = yield* SourceIdentity;
  yield* identity.linkAccount({
    projectId: PROJECT,
    provider: "github",
    externalId: String(githubUsers.alice.id),
    actorId: ALICE,
    by: OWNER,
    nowMs: 1,
  });
});

describe("SourceIntake observer", () => {
  it.effect(
    "opens a request for a linked member's labelled issue, once, however often it is redelivered",
    () => {
      const roles = makeRoles();
      return Effect.gen(function* () {
        yield* linkAlice;
        const intake = yield* SourceIntake;
        const store = yield* SourceIntakeStore;
        const signed = delivery(GITHUB_ISSUES_PLUGIN_NAME, githubIssueEvent());
        assert.isUndefined(yield* intake.observe(signed));
        assert.isUndefined(yield* intake.observe(signed));
        const thread = yield* store.getThread(PROJECT, GITHUB_THREAD);
        assert.strictEqual(thread?.sourceRequestId, sourceRequestIdFor(PROJECT, GITHUB_THREAD));
        const events = yield* store.listEvents(PROJECT, GITHUB_THREAD);
        assert.deepStrictEqual(
          events.map((e) => e.outcome),
          ["opened_thread"],
        );
      }).pipe(Effect.provide(setup(roles)));
    },
  );

  it.effect("records an unlinked sender as refused and starts nothing", () => {
    const roles = makeRoles();
    return Effect.gen(function* () {
      yield* linkAlice;
      const intake = yield* SourceIntake;
      const store = yield* SourceIntakeStore;
      yield* intake.observe(
        delivery(GITHUB_ISSUES_PLUGIN_NAME, githubIssueEvent({ sender: githubUsers.mallory })),
      );
      assert.isNull(yield* store.getThread(PROJECT, GITHUB_THREAD));
      const events = yield* store.listEvents(PROJECT, GITHUB_THREAD);
      assert.deepStrictEqual(
        events.map((e) => e.outcome),
        ["refused"],
      );
    }).pipe(Effect.provide(setup(roles)));
  });

  it.effect("answers Slack's URL check with its challenge and records nothing", () => {
    const roles = makeRoles();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const intake = yield* SourceIntake;
      assert.deepStrictEqual(
        yield* intake.observe(delivery(SLACK_PLUGIN_NAME, slackUrlVerification)),
        {
          reply: { status: 200, body: { challenge: "challenge-123" } },
        },
      );
    }).pipe(Effect.provide(setup(roles)));
  });

  it.effect("treats a binding with no scope configured as out of scope, so nothing starts", () => {
    const roles = makeRoles();
    return Effect.gen(function* () {
      yield* linkAlice;
      const intake = yield* SourceIntake;
      const store = yield* SourceIntakeStore;
      assert.isUndefined(
        yield* intake.observe(delivery(GITHUB_ISSUES_PLUGIN_NAME, githubIssueEvent(), {})),
      );
      assert.deepStrictEqual(yield* store.listEvents(PROJECT, GITHUB_THREAD), []);
    }).pipe(Effect.provide(setup(roles)));
  });

  it.effect(
    "refuses the delivery while members cannot be read, then records it once on redelivery",
    () => {
      const roles = makeRoles();
      return Effect.gen(function* () {
        yield* linkAlice;
        const intake = yield* SourceIntake;
        const store = yield* SourceIntakeStore;
        const signed = delivery(GITHUB_ISSUES_PLUGIN_NAME, githubIssueEvent());
        roles.fail();
        const refused = yield* Effect.flip(intake.observe(signed));
        assert.match(refused.message, /members/i);
        assert.deepStrictEqual(yield* store.listEvents(PROJECT, GITHUB_THREAD), []);
        roles.recover();
        yield* intake.observe(signed);
        yield* intake.observe(signed);
        assert.strictEqual((yield* store.listEvents(PROJECT, GITHUB_THREAD)).length, 1);
      }).pipe(Effect.provide(setup(roles)));
    },
  );

  it.effect("ignores other plugins and unreadable bodies without failing the delivery", () => {
    const roles = makeRoles();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const intake = yield* SourceIntake;
      assert.isUndefined(
        yield* intake.observe(delivery("factory.intake.sentry", githubIssueEvent())),
      );
      assert.isUndefined(
        yield* intake.observe({
          ...delivery(SLACK_PLUGIN_NAME, {}),
          rawBody: new Uint8Array([0xff]),
        }),
      );
      assert.isUndefined(
        yield* intake.observe(
          delivery(SLACK_PLUGIN_NAME, slackEvent({ subtype: "message_changed" })),
        ),
      );
    }).pipe(Effect.provide(setup(roles)));
  });
  it.effect("with request intake bound, the issue opens its request and an edit revises it", () => {
    const roles = makeRoles();
    const requests = makeSourceRequests();
    return Effect.gen(function* () {
      yield* linkAlice;
      const intake = yield* SourceIntake;
      const requestId = sourceRequestIdFor(PROJECT, GITHUB_THREAD);
      yield* intake.observe(delivery(GITHUB_ISSUES_PLUGIN_NAME, githubIssueEvent()));
      assert.strictEqual(requests.request(requestId)?.revision, 0);
      const edited = githubIssueEvent({
        action: "edited",
        body: "Banner says 'Free returns'",
        updatedAt: "2026-12-12T09:10:00Z",
      });
      yield* intake.observe(delivery(GITHUB_ISSUES_PLUGIN_NAME, edited));
      yield* intake.observe(delivery(GITHUB_ISSUES_PLUGIN_NAME, edited));
      assert.deepStrictEqual([requests.request(requestId)?.revision, requests.calls.open], [1, 1]);
    }).pipe(Effect.provide(setup(roles, requests)));
  });

  it.effect(
    "while request intake is down the delivery is refused, and the redelivery opens it once",
    () => {
      const roles = makeRoles();
      const requests = makeSourceRequests();
      return Effect.gen(function* () {
        yield* linkAlice;
        const intake = yield* SourceIntake;
        const signed = delivery(GITHUB_ISSUES_PLUGIN_NAME, githubIssueEvent());
        requests.fail();
        const refused = yield* Effect.flip(intake.observe(signed));
        assert.match(refused.message, /request/i);
        requests.recover();
        yield* intake.observe(signed);
        assert.strictEqual(
          requests.request(sourceRequestIdFor(PROJECT, GITHUB_THREAD))?.versions.length,
          1,
        );
      }).pipe(Effect.provide(setup(roles, requests)));
    },
  );

  it.effect("the intake runtime's observers hand a GitHub Issues delivery to sources", () => {
    const roles = makeRoles();
    const deps = Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" }), roles.layer);
    return Effect.gen(function* () {
      yield* linkAlice;
      const { observers } = yield* VerifiedDeliveryObservers;
      assert.deepStrictEqual(
        observers.map((observer) => observer.name),
        ["error-watch", "factory.sources"],
      );
      const signed = delivery(GITHUB_ISSUES_PLUGIN_NAME, githubIssueEvent());
      for (const observer of observers) yield* observer.observe(signed);
      const store = yield* SourceIntakeStore;
      const events = yield* store.listEvents(PROJECT, GITHUB_THREAD);
      assert.deepStrictEqual(
        events.map((e) => e.outcome),
        ["opened_thread"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerVerifiedDeliveryObservers, storeLayer, identityLayer).pipe(
          Layer.provideMerge(deps),
        ),
      ),
    );
  });
});
