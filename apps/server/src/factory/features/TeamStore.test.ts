import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";

import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { makeTeamStore, type TeamSubmission } from "./TeamStore.ts";

const owner = {
  projectId: ProjectId.make("coordinator"),
  actorId: SteeringAuthorId.make("alex"),
  requestId: "new-signin",
};
const checkout = {
  environmentId: EnvironmentId.make("linux-machine"),
  computer: "Linux",
  projectId: ProjectId.make("backend"),
  title: "Account API",
  root: "/projects/backend",
  repository: "org/backend",
};
const api = {
  key: "api",
  task: "Handle the new sign-in method",
  checkout: { ...checkout, ready: true, model: { instanceId: "codex", model: "gpt-5.4" } },
};
const app = {
  key: "mobile",
  task: "Add a sign-in button",
  checkout: {
    environmentId: EnvironmentId.make("mac"),
    computer: "Mac",
    projectId: ProjectId.make("frontend"),
    title: "App",
    root: "/projects/mobile",
    repository: null,
    ready: true,
    model: undefined,
  },
};
const request: TeamSubmission = {
  ...owner,
  prompt: "Let me sign in with my phone.",
  children: [api, app],
};
const target = { ...owner, key: api.key };
const receipt = {
  environment: "linux-machine",
  threadId: "api-chat",
  turnId: "first",
  startedAt: 1,
};

it.effect(
  "rejects stale checkout changes and requests planned against an outdated assignment",
  () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      const store = yield* makeTeamStore;
      const config = {
        projectId: owner.projectId,
        expectedRevision: 0,
        checkouts: [{ ...checkout, key: "api", description: "Signs people in" }],
      };
      assert.deepStrictEqual(yield* store.readConfig(owner.projectId), {
        revision: 0,
        checkouts: [],
      });
      assert.isTrue(yield* store.saveConfig(config));
      assert.isFalse(yield* store.saveConfig({ ...config, checkouts: [] }));
      assert.deepStrictEqual(yield* store.readConfig(owner.projectId), {
        revision: 1,
        checkouts: config.checkouts,
      });
      assert.isFalse(yield* store.submit({ ...request, expectedRevision: 0 }));
      assert.isFalse(yield* store.submit({ ...request, children: [api, api] }));
      assert.isNull(yield* store.getRequest(owner));
      assert.isTrue(yield* store.submit({ ...request, expectedRevision: 1 }));
      assert.isTrue(yield* store.saveConfig({ ...config, expectedRevision: 1, checkouts: [] }));
      assert.isFalse(yield* store.saveConfig({ ...config, expectedRevision: 1 }));
      assert.deepStrictEqual(yield* store.readConfig(owner.projectId), {
        revision: 2,
        checkouts: [],
      });
      assert.deepStrictEqual((yield* store.getRequest(owner))?.children[0]?.checkout, api.checkout);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "isolates each member's requests and allows one claim and one final result per child",
  () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      const store = yield* makeTeamStore;
      const other = { ...owner, actorId: SteeringAuthorId.make("blair") };
      const elsewhere = { ...owner, projectId: ProjectId.make("other-coordinator") };
      const submissions = yield* Effect.all([store.submit(request), store.submit(request)], {
        concurrency: 2,
      });
      assert.strictEqual(submissions.filter(Boolean).length, 1);
      assert.isFalse(yield* store.submit({ ...request, prompt: "Different request" }));
      for (const foreign of [other, elsewhere]) {
        assert.isNull(yield* store.getRequest(foreign));
        assert.deepStrictEqual(yield* store.listRequests(foreign), []);
        assert.isFalse(yield* store.claim({ ...foreign, key: api.key }));
        assert.isTrue(
          yield* store.submit({ ...request, ...foreign, prompt: "Another member's request" }),
        );
      }
      assert.isFalse(yield* store.recordLaunch({ ...target, receipt }));
      const claims = yield* Effect.all([store.claim(target), store.claim(target)], {
        concurrency: 2,
      });
      assert.strictEqual(claims.filter(Boolean).length, 1);
      assert.isTrue(yield* store.recordLaunch({ ...target, receipt }));
      assert.isFalse(
        yield* store.recordLaunch({ ...target, receipt: { ...receipt, turnId: "late" } }),
      );
      assert.isTrue(
        yield* store.finish({ ...target, status: "completed", result: "Sign-in added" }),
      );
      assert.isFalse(yield* store.finish({ ...target, status: "failed", result: "Late failure" }));
      assert.isFalse(yield* store.claim(target));
      assert.deepStrictEqual(yield* store.listRequests(owner), [
        {
          ...request,
          stopRequested: false,
          children: [
            { ...api, status: "completed", receipt, result: "Sign-in added" },
            { ...app, status: "pending", receipt: null, result: null },
          ],
        },
      ]);
      assert.strictEqual((yield* store.getRequest(other))?.children[0]?.status, "pending");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "stops pending launches and retains the receipt for a turn accepted during cancellation",
  () =>
    Effect.gen(function* () {
      yield* runFactoryMigrations();
      const store = yield* makeTeamStore;
      yield* store.submit(request);
      assert.isFalse(
        yield* store.requestStop({ ...owner, actorId: SteeringAuthorId.make("blair") }),
      );
      assert.isTrue(yield* store.claim(target));
      assert.isTrue(yield* store.requestStop(owner));
      assert.isFalse(yield* store.claim({ ...owner, key: app.key }));
      assert.isTrue(yield* store.recordLaunch({ ...target, receipt }));
      assert.isTrue(yield* store.requestStop(owner));
      assert.deepStrictEqual(yield* store.getRequest(owner), {
        ...request,
        stopRequested: true,
        children: [
          { ...api, status: "running", receipt, result: null },
          { ...app, status: "stopped", receipt: null, result: null },
        ],
      });
      assert.isTrue(yield* store.stopRequested(owner));
      assert.isTrue(yield* store.finish({ ...target, status: "stopped", result: "Stopped" }));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "reopens only confirmed agent turns after a restart without repeating interrupted launches",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "team-store-" });
      const db = () => NodeSqliteClient.layer({ filename: dir + "/factory.sqlite" });
      const web = { ...app, key: "web" };
      const input = { ...request, children: [api, web, app] };
      yield* Effect.gen(function* () {
        yield* runFactoryMigrations();
        const store = yield* makeTeamStore;
        yield* store.submit(input);
        yield* store.claim(target);
        yield* store.recordLaunch({ ...target, receipt });
        yield* store.claim({ ...owner, key: web.key });
      }).pipe(Effect.provide(db()));
      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* runFactoryMigrations(), []);
        const store = yield* makeTeamStore;
        yield* store.markAbandonedLaunches();
        const active = [{ key: target, receipt, machine: checkout.environmentId }];
        assert.deepStrictEqual(yield* store.reachableAgents(), active);
        // Losing contact is not an ending: the receipt still identifies the turn.
        assert.isTrue(yield* store.finish({ ...target, status: "unknown", result: null }));
        assert.deepStrictEqual(yield* store.reachableAgents(owner), active);
        assert.isFalse(yield* store.submit(input));
        assert.isFalse(yield* store.recordLaunch({ ...owner, key: web.key, receipt }));
        for (const child of input.children)
          assert.isFalse(yield* store.claim({ ...owner, key: child.key }));
        assert.isTrue(yield* store.finish({ ...target, status: "completed", result: "Done" }));
        assert.deepStrictEqual(yield* store.reachableAgents(), []);
        assert.deepStrictEqual(
          (yield* store.getRequest(owner))?.children.map((child) => child.status),
          ["completed", "unknown", "not-started"],
        );
      }).pipe(Effect.provide(db()));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the other agents reachable when one stored row is unreadable", () =>
  Effect.gen(function* () {
    yield* runFactoryMigrations();
    const sql = yield* SqlClient.SqlClient;
    const store = yield* makeTeamStore;
    yield* store.submit(request);
    for (const { key } of request.children) {
      yield* store.claim({ ...owner, key });
      yield* store.recordLaunch({ ...owner, key, receipt });
    }
    yield* sql`UPDATE factory_team_tasks SET receipt='{}', checkout='{}' WHERE key=${app.key}`;
    const active = [{ key: target, receipt, machine: checkout.environmentId }];
    assert.deepStrictEqual(yield* store.reachableAgents(), active);
    assert.deepStrictEqual(yield* store.reachableAgents(owner), active);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps old plain text and agent replies distinct from saved team notices", () =>
  Effect.gen(function* () {
    yield* runFactoryMigrations();
    const store = yield* makeTeamStore;
    yield* store.submit(request);
    const sql = yield* SqlClient.SqlClient;
    const old = "Last checked: 2026-12-19T08:30:00.000Z";
    yield* sql`UPDATE factory_team_tasks SET result=${old} WHERE key=${app.key}`;
    yield* store.claim(target);
    const reply = 'team-notice:v1:{"code":"check-failed"}';
    yield* store.finish({ ...target, status: "failed", result: reply });
    const saved = yield* store.getRequest(owner);
    assert.deepStrictEqual(
      saved?.children.map((child) => child.result),
      [reply, old],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
