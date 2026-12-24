import { assert, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import * as Guard from "../roles/ProjectAccessGuard.ts";
import * as Store from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { WorkflowAgentError } from "../../workflows/WorkflowAgents.ts";
import type { ComputerCheckout } from "./TeamComputers.ts";
import { placeTeamTasks, teamInventory } from "./TeamPlacement.ts";
import { makeTeamRequests } from "./TeamRequests.ts";
import { makeTeamStore } from "./TeamStore.ts";

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const roles = Store.layer.pipe(Layer.provide(db));
const services = OrgRolePolicyEngine.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(db, roles, Guard.layer.pipe(Layer.provide(roles)))),
);
const enabled = Effect.provideService(
  ConfigProvider.ConfigProvider,
  ConfigProvider.fromUnknown({ T3CODE_FACTORY: "1", T3CODE_FACTORY_EXECUTION_ENABLED: "1" }),
);
const projectId = ProjectId.make("team");
const prompt = "Show customers when their order ships";
const history = { action: "history", projectId } as const;
const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;
const session = (id: string): AuthenticatedSession => ({
  subject: "one-time-token",
  method: "browser-session-cookie",
  sessionId: AuthSessionId.make(id),
  scopes: id === "owner" ? [...scopes, AuthEnvironmentMaintainScope, AuthAccessWriteScope] : scopes,
});
const owner = session("owner");
const member = session("alex");

const copy = (computer: string, title: string): ComputerCheckout => ({
  computer,
  title,
  environmentId: EnvironmentId.make(computer),
  projectId: ProjectId.make(`${computer}-${title}`),
  root: `/projects/${title}`,
  repository: `org/${title}`,
  ready: true,
  model: { instanceId: "codex", model: "gpt-5.4" },
});

it("routes three projects across ten computers without duplicating work for shared copies", () => {
  const computers = [
    "Mac",
    "Mac",
    "Mac",
    "Mac",
    "Mac",
    "Linux",
    "Linux",
    "Linux",
    "Windows",
    "Windows",
  ];
  const copies = computers.flatMap((os, i) => {
    const machine = os + i;
    return [
      copy(machine, "Website"),
      ...(os === "Mac" ? [copy(machine, "iOS")] : []),
      ...(os !== "Windows" ? [copy(machine, "Backend")] : []),
    ];
  });
  const selected = Array.from(teamInventory(copies, []).values(), (target) => target.binding);
  assert.lengthOf(selected, 23);
  const tasks = Array.from(
    new Map(selected.map(({ key, title }) => [key, title])),
    ([key, task]) => ({ key, task }),
  );
  assert.lengthOf(tasks, 3);
  const awake = new Set(["Mac4", "Linux6", "Windows9"]);
  const online = copies.filter((c) => awake.has(c.computer));
  const plan = placeTeamTasks(tasks, teamInventory(online, selected), new Map());
  assert.isNotNull(plan);
  assert.deepStrictEqual(
    Object.fromEntries(plan.map(({ task, checkout }) => [task, checkout.computer])),
    {
      iOS: "Mac4",
      Backend: "Linux6",
      Website: "Windows9",
    },
  );
  const busy = new Map([
    ["Mac4", 3],
    ["Linux6", 2],
  ]);
  const website = tasks.filter((task) => task.task === "Website");
  assert.strictEqual(
    placeTeamTasks(website, teamInventory(online, selected), busy)?.[0]?.checkout.computer,
    "Windows9",
  );
  const onlyMac = teamInventory(
    online.filter((c) => c.computer === "Mac4"),
    selected,
  );
  assert.lengthOf(placeTeamTasks(tasks, onlyMac, new Map()) ?? [], 3);
});

const setup = Effect.gen(function* () {
  yield* runFactoryMigrations();
  yield* runRolesMigrations();
  yield* runOrgPolicyMigrations();
  const store = yield* Store.ProjectRoleStore;
  for (const id of ["owner", "alex", "blair"]) {
    const actorId = SteeringAuthorId.make(id);
    yield* store.registerPrincipal({ actorId, subject: `session:${id}`, displayName: id });
    yield* store.setRole(
      id === "owner"
        ? { projectId, actorId, role: "owner" }
        : { projectId, actorId, role: "pm", submitWork: id === "alex" },
    );
  }

  const available = [
    copy("Mac", "Web"),
    copy("Mac", "API"),
    copy("Linux", "Web"),
    copy("Windows", "Private"),
  ];
  const launches: string[] = [];
  const refuse = new Set<string>();
  const permissions: Effect.Effect<boolean>[] = [];
  const watching: string[] = [];
  const interrupted: string[] = [];
  const bothLaunching = yield* Deferred.make<void>();
  const bothRunning = yield* Deferred.make<void>();
  const releaseReceipts = yield* Deferred.make<void>();
  const { execute } = yield* makeTeamRequests({
    sessionActive: () => Effect.succeed(true),
    plan: ({ projects, request }) => {
      assert.strictEqual(request, prompt);
      assert.deepStrictEqual(projects.map(({ title }) => title).toSorted(), ["API", "Web"]);
      return Effect.succeed({
        method: "suggestions" as const,
        tasks: projects.map(({ key, title }) => ({ key, task: `Update ${title}` })),
      });
    },
    computers: {
      discover: () => Effect.succeed(available),
      lookup: () => Effect.die("Unexpected lookup"),
      start: ({ checkout, prompt: assignment, allowed }) =>
        Effect.gen(function* () {
          assert.include(assignment, `Update ${checkout.title}`);
          launches.push(checkout.projectId);
          permissions.push(allowed);
          if (launches.length === 2) yield* Deferred.succeed(bothLaunching, undefined);
          yield* Deferred.await(releaseReceipts);
          if (refuse.has(checkout.title))
            return yield* new WorkflowAgentError({
              reason: "Unavailable before dispatch",
              final: true,
            });
          return {
            environment: checkout.environmentId,
            threadId: checkout.projectId,
            turnId: "first",
          };
        }),
      result: (turn) =>
        Effect.gen(function* () {
          watching.push(turn.threadId);
          if (watching.length === 2) yield* Deferred.succeed(bothRunning, undefined);
          return yield* Effect.never;
        }),
      interrupt: (turn) =>
        Effect.sync(() => {
          interrupted.push(turn.threadId);
          return "stopped" as const;
        }),
    },
  });

  const { catalog } = yield* execute({ action: "catalog", projectId }, owner);
  assert.isDefined(catalog);
  assert.isTrue(catalog.admin);
  const save = {
    action: "save",
    projectId,
    revision: catalog.revision,
    targets: catalog.targets
      .filter(({ title }) => title !== "Private")
      .map(({ id, title }) => ({ id, description: `Handles ${title}` })),
  } as const;
  assert.lengthOf(save.targets, 3);
  assert.isUndefined((yield* execute(save, owner)).error);
  const { catalog: saved } = yield* execute({ action: "catalog", projectId }, member);
  assert.isDefined(saved);
  assert.isFalse(saved.admin);
  assert.lengthOf(saved.targets, 3);
  assert.isTrue(saved.targets.every(({ selected }) => selected));
  const { plan } = yield* execute({ action: "plan", projectId, prompt }, member);
  assert.isDefined(plan);
  const start = {
    action: "start",
    projectId,
    requestId: "order-status",
    revision: saved.revision,
    prompt,
    tasks: plan.tasks,
  } as const;
  const stop = { action: "stop", projectId, requestId: start.requestId } as const;
  const acceptBoth = Deferred.succeed(releaseReceipts, undefined).pipe(
    Effect.andThen(Deferred.await(bothRunning)),
  );
  return {
    execute,
    save,
    start,
    stop,
    available,
    launches,
    refuse,
    permissions,
    interrupted,
    bothLaunching,
    releaseReceipts,
    acceptBoth,
  };
});

it.effect(
  "starts one agent per project concurrently, isolates member history and stops both turns",
  () =>
    Effect.gen(function* () {
      const { execute, start, stop, launches, interrupted, bothLaunching, acceptBoth } =
        yield* setup;
      const responses = yield* Effect.all([execute(start, member), execute(start, member)], {
        concurrency: 2,
      });
      for (const response of responses) assert.isUndefined(response.error);
      // Both computers must get their assignment before either one accepts it.
      yield* Deferred.await(bothLaunching);
      yield* acceptBoth;
      const expected = ["Linux-Web", "Mac-API"];
      assert.deepStrictEqual(launches.toSorted(), expected);
      const { requests } = yield* execute(history, member);
      assert.isDefined(requests);
      assert.lengthOf(requests, 1);
      assert.deepStrictEqual(
        requests[0]?.children.map(({ threadId }) => threadId).toSorted(),
        expected.map((id) => ThreadId.make(id)),
      );
      assert.deepStrictEqual((yield* execute(history, session("blair"))).requests, []);
      assert.strictEqual(
        (yield* execute({ ...start, prompt: "Something else" }, member)).error,
        "changed",
      );
      assert.strictEqual((yield* execute(stop, session("blair"))).error, "denied");
      assert.deepStrictEqual(interrupted, []);
      assert.isUndefined((yield* execute(stop, member)).error);
      assert.deepStrictEqual(interrupted.toSorted(), expected);
    }).pipe(Effect.provide(services), enabled),
);

it.effect("stops work even if the computers accept their assignments after cancellation", () =>
  Effect.gen(function* () {
    const { execute, start, stop, interrupted, bothLaunching, acceptBoth } = yield* setup;
    assert.isUndefined((yield* execute(start, member)).error);
    yield* Deferred.await(bothLaunching);
    assert.isUndefined((yield* execute(stop, member)).error);
    assert.deepStrictEqual(interrupted, []);
    yield* acceptBoth;
    assert.deepStrictEqual(interrupted.toSorted(), ["Linux-Web", "Mac-API"]);
  }).pipe(Effect.provide(services), enabled),
);

it.effect(
  "requires owner privileges to share computers and a submission grant to launch work",
  () =>
    Effect.gen(function* () {
      const { execute, start, save, launches } = yield* setup;
      const missingScope = owner.scopes.map((missing) => ({
        ...owner,
        scopes: owner.scopes.filter((scope) => scope !== missing),
      }));
      for (const caller of [member, ...missingScope, { ...member, scopes: owner.scopes }]) {
        assert.strictEqual(
          (yield* execute({ ...save, revision: start.revision }, caller)).error,
          "denied",
        );
      }
      assert.strictEqual((yield* execute(start, session("blair"))).error, "denied");
      assert.strictEqual((yield* execute(history, session("stranger"))).error, "denied");
      const disabled = yield* Effect.all([
        execute(start, member),
        execute({ action: "plan", projectId, prompt }, member),
      ]).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" }),
        ),
      );
      for (const result of disabled) assert.strictEqual(result.error, "disabled");
      assert.deepStrictEqual(launches, []);
    }).pipe(Effect.provide(services), enabled),
);

it.effect(
  "rejects an unshared project or an offline dependency before launching any part of a request",
  () =>
    Effect.gen(function* () {
      const { execute, start, available, launches } = yield* setup;
      const { catalog } = yield* execute({ action: "catalog", projectId }, owner);
      const hidden = catalog?.targets.find(({ title }) => title === "Private");
      assert.isDefined(hidden);
      assert.strictEqual((yield* execute({ ...start, revision: 0 }, member)).error, "changed");
      assert.strictEqual(
        (yield* execute({ ...start, tasks: [...start.tasks, ...start.tasks] }, member)).error,
        "invalid",
      );
      const tasks = [...start.tasks, { key: hidden.key, task: "Update Private" }];
      assert.strictEqual((yield* execute({ ...start, tasks }, member)).error, "denied");
      available.splice(
        available.findIndex(({ title }) => title === "API"),
        1,
      );
      assert.strictEqual((yield* execute(start, member)).error, "offline");
      assert.deepStrictEqual((yield* execute(history, member)).requests, []);
      assert.deepStrictEqual(launches, []);
    }).pipe(Effect.provide(services), enabled),
);

// The coordinator of one agent whose computer is asleep until a result is offered.
const coordinator = Effect.gen(function* () {
  const asked = yield* Queue.unbounded<string>();
  const answers: {
    final?: boolean;
    awake: boolean;
    stopWorks: boolean;
    held?: Deferred.Deferred<void>;
  } = {
    awake: false,
    stopWorks: false,
  };
  const interrupted: string[] = [];
  const { execute } = yield* makeTeamRequests({
    sessionActive: () => Effect.succeed(true),
    plan: () => Effect.die("No plan is needed"),
    computers: {
      discover: () => Effect.succeed([]),
      lookup: ({ key, checkout }) =>
        Effect.succeed({ environment: checkout.environmentId, threadId: key, turnId: "first" }),
      start: () => Effect.die("A started agent must not be started again"),
      result: ({ threadId }) =>
        Effect.gen(function* () {
          yield* Queue.offer(asked, threadId);
          if (answers.held) yield* Deferred.await(answers.held);
          if (answers.final)
            return yield* new WorkflowAgentError({ reason: "removed", final: true });
          if (!answers.awake) return yield* new WorkflowAgentError({ reason: "asleep" });
          return { ending: "stopped" as const, detail: "interrupted", reply: "" };
        }),
      interrupt: ({ threadId }) =>
        Effect.gen(function* () {
          if (!answers.stopWorks) return yield* new WorkflowAgentError({ reason: "asleep" });
          interrupted.push(threadId);
          answers.awake = true;
          return "stopped" as const;
        }),
    },
  });
  const child = execute(history, member).pipe(
    Effect.map(({ requests }) => requests?.[0]?.children[0]),
  );
  return { execute, asked, answers, interrupted, child };
});

const sleepingAgent = Effect.gen(function* () {
  yield* setup;
  const store = yield* makeTeamStore;
  const request = { projectId, actorId: SteeringAuthorId.make("alex"), requestId: "asleep" };
  const checkout = copy("Laptop", "Web");
  yield* store.submit({ ...request, prompt, children: [{ key: "web", task: "Go", checkout }] });
  yield* store.claim({ ...request, key: "web" });
  const receipt = { environment: "Laptop", threadId: "chat", turnId: "first" };
  yield* store.recordLaunch({ ...request, key: "web", receipt });
  return { action: "stop", projectId, requestId: request.requestId } as const;
});

it.effect("repeats a Stop that was made while the result was being fetched", () =>
  Effect.gen(function* () {
    const stop = yield* sleepingAgent;
    const { execute, asked, answers, interrupted, child } = yield* coordinator;
    yield* Queue.take(asked);
    // The second round covers a repeated Stop, when the first is already on record.
    for (const stopWorks of [false, true]) {
      const held = yield* Deferred.make<void>();
      answers.held = held;
      yield* TestClock.adjust("5 minutes");
      yield* Queue.take(asked);
      assert.strictEqual((yield* execute(stop, member)).error, "unavailable");
      delete answers.held;
      answers.stopWorks = stopWorks;
      yield* Deferred.succeed(held, undefined);
      // Asked again at once, without the clock moving.
      yield* Queue.take(asked);
    }
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(interrupted, ["chat"]);
    assert.strictEqual((yield* child)?.status, "stopped");
  }).pipe(Effect.provide(services), enabled),
);

it.effect("keeps asking a sleeping computer, resumes after a restart and can still stop it", () =>
  Effect.gen(function* () {
    const stop = yield* sleepingAgent;
    yield* Effect.gen(function* () {
      const { asked, child } = yield* coordinator;
      yield* Queue.take(asked);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.take(asked);
      // The second wait is longer.
      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(yield* Queue.size(asked), 0);
      yield* TestClock.adjust("1 second");
      yield* Queue.take(asked);
      assert.deepInclude(yield* child, { status: "unknown", threadId: ThreadId.make("chat") });
    }).pipe(Effect.scoped);

    const { execute, asked, answers, interrupted, child } = yield* coordinator;
    yield* Queue.take(asked);
    yield* TestClock.adjust("1 second");
    assert.strictEqual((yield* execute(stop, member)).error, "unavailable");
    yield* Queue.take(asked);
    assert.strictEqual((yield* child)?.status, "unknown");
    yield* TestClock.adjust("1 second");
    answers.stopWorks = true;
    // Stopping asks for the result at once instead of waiting for the next try.
    assert.isUndefined((yield* execute(stop, member)).error);
    yield* Queue.take(asked);
    yield* TestClock.adjust("1 second");
    assert.deepInclude(yield* child, { status: "stopped", result: "interrupted" });
    assert.include(interrupted, "chat");
    yield* TestClock.adjust("1 hour");
    assert.strictEqual(yield* Queue.size(asked), 0);
  }).pipe(Effect.provide(services), enabled),
);

it.effect("a freeze refuses a new request unsaved, and one whose agents have not started yet", () =>
  Effect.gen(function* () {
    const { execute, start, launches, permissions, bothLaunching } = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    yield* runFactorySteeringMigrations();
    const setMode = (mode: "open" | "drain" | "freeze") => sql`INSERT INTO
      factory_steering_control_changes (mode, previous_mode, set_by, role, set_at, reason)
      VALUES (${mode}, 'open', 'environment-owner', 'owner', '2026-12-21', 'test')`;
    const refusedWith = (error: string) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* execute(start, member)).error, error);
        assert.lengthOf((yield* execute(history, member)).requests ?? [], 0);
        assert.lengthOf(launches, 0);
      });
    for (const mode of ["freeze", "drain"] as const) {
      yield* setMode(mode);
      yield* refusedWith("disabled");
    }
    yield* sql`ALTER TABLE factory_steering_control_changes RENAME COLUMN mode TO unread`;
    yield* refusedWith("disabled");
    yield* sql`ALTER TABLE factory_steering_control_changes RENAME COLUMN unread TO mode`;
    yield* setMode("open");
    assert.isUndefined((yield* execute(start, member)).error);
    yield* Deferred.await(bothLaunching);
    assert.deepStrictEqual(yield* Effect.all(permissions), [true, true]);
    yield* setMode("freeze");
    assert.deepStrictEqual(yield* Effect.all(permissions), [false, false]);
  }).pipe(Effect.provide(services), enabled),
);

it.effect("says why no agent starts: frozen, draining, not readable or builds off", () =>
  Effect.gen(function* () {
    const { execute, start, launches } = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    yield* runFactorySteeringMigrations();
    const setMode = (mode: "open" | "drain" | "freeze") => sql`INSERT INTO
      factory_steering_control_changes (mode, previous_mode, set_by, role, set_at, reason)
      VALUES (${mode}, 'open', 'environment-owner', 'owner', '2026-12-21', 'test')`;
    const answers = Effect.gen(function* () {
      const { catalog } = yield* execute({ action: "catalog", projectId }, member);
      assert.isDefined(catalog);
      assert.isFalse(catalog.buildsEnabled);
      for (const command of [start, { action: "plan", projectId, prompt } as const])
        assert.deepStrictEqual(yield* execute(command, member), {
          error: "disabled",
          ...(catalog.paused && { paused: catalog.paused }),
        });
      return catalog.paused;
    });
    for (const mode of ["freeze", "drain"] as const) {
      yield* setMode(mode);
      assert.strictEqual(yield* answers, mode);
    }
    yield* sql`ALTER TABLE factory_steering_control_changes RENAME COLUMN mode TO unread`;
    assert.strictEqual(yield* answers, "unreadable");
    yield* sql`ALTER TABLE factory_steering_control_changes RENAME COLUMN unread TO mode`;
    yield* setMode("open");
    const builds = (config: Record<string, string>) =>
      answers.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY: "1", ...config }),
        ),
      );
    assert.isUndefined(yield* builds({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" }));
    assert.isUndefined(yield* builds({}));
    yield* sql`CREATE TABLE factory_builds_switches (unread TEXT)`;
    assert.strictEqual(yield* builds({}), "unreadable");
    assert.lengthOf((yield* execute(history, member)).requests ?? [], 0);
    assert.lengthOf(launches, 0);
    const { catalog } = yield* execute({ action: "catalog", projectId }, member);
    assert.isTrue(catalog?.buildsEnabled);
    assert.isUndefined(catalog?.paused);
  }).pipe(Effect.provide(services), enabled),
);

it.effect("withdraws permission to start when the sender loses access during the checks", () =>
  Effect.gen(function* () {
    const { execute, start, permissions, launches, bothLaunching, releaseReceipts } = yield* setup;
    assert.isUndefined((yield* execute(start, member)).error);
    yield* Deferred.await(bothLaunching);
    const [allowed] = permissions;
    assert.isDefined(allowed);
    assert.isTrue(yield* allowed);
    const roles = yield* Store.ProjectRoleStore;
    const alex = { projectId, actorId: SteeringAuthorId.make("alex"), role: "pm" } as const;
    yield* roles.setRole({ ...alex, submitWork: false });
    assert.isFalse(yield* allowed);
    yield* roles.setRole({ ...alex, submitWork: true });
    assert.isTrue(yield* allowed);
    const off = ConfigProvider.fromUnknown({ T3CODE_FACTORY_EXECUTION_ENABLED: "0" });
    assert.isFalse(yield* allowed.pipe(Effect.provideService(ConfigProvider.ConfigProvider, off)));
    assert.isUndefined(
      (yield* execute({ action: "stop", projectId, requestId: start.requestId }, member)).error,
    );
    assert.isFalse(yield* allowed);
    yield* Deferred.succeed(releaseReceipts, undefined);
    assert.lengthOf(launches, 2);
  }).pipe(Effect.provide(services), enabled),
);

const seed = (requestId: string) =>
  Effect.gen(function* () {
    const store = yield* makeTeamStore;
    const request = { projectId, actorId: SteeringAuthorId.make("alex"), requestId };
    const checkout = copy("Laptop", "Web");
    yield* store.submit({ ...request, prompt, children: [{ key: "web", task: "Go", checkout }] });
    const key = { ...request, key: "web" };
    yield* store.claim(key);
    return { store, key };
  });

it.effect(
  "looks up a lost launch by its original dispatch key after restart without resending",
  () =>
    Effect.gen(function* () {
      yield* setup;
      yield* seed("lost");
      const { child } = yield* coordinator;
      yield* TestClock.adjust("1 second");
      assert.deepInclude(yield* child, {
        status: "unknown",
        threadId: ThreadId.make(
          sha256Hex(
            JSON.stringify([sha256Hex(JSON.stringify(["team", projectId, "alex", "lost"])), "web"]),
          ),
        ),
      });
      assert.deepStrictEqual((yield* child)?.notice, {
        code: "last-checked",
        at: "1970-01-01T00:00:00.000Z",
      });
    }).pipe(Effect.provide(services), enabled),
);

it.effect("stopping one request leaves the other watcher asleep", () =>
  Effect.gen(function* () {
    const stop = yield* sleepingAgent;
    const { store, key } = yield* seed("other");
    yield* store.recordLaunch({ ...key, receipt: { threadId: "other", turnId: "first" } });
    const { execute, asked } = yield* coordinator;
    yield* TestClock.adjust("1 second");
    yield* Queue.takeAll(asked);
    yield* execute(stop, member);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(Array.from(yield* Queue.takeAll(asked)), ["chat"]);
  }).pipe(Effect.provide(services), enabled),
);

it.effect("stops watching a permanently refused request and explains how to restore access", () =>
  Effect.gen(function* () {
    yield* sleepingAgent;
    const { answers, asked, child } = yield* coordinator;
    answers.final = true;
    yield* TestClock.adjust("10 minutes");
    assert.isAtMost(yield* Queue.size(asked), 2);
    assert.deepStrictEqual((yield* child)?.notice, { code: "check-failed" });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const restarted = yield* coordinator;
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(yield* Queue.size(restarted.asked), 0);
      }),
    );
  }).pipe(Effect.provide(services), enabled),
);

it.effect("keeps unfinished work visible and pages older completed requests", () =>
  Effect.gen(function* () {
    const { execute } = yield* setup;
    yield* seed("active");
    for (let i = 0; i < 51; i++) {
      const { store, key } = yield* seed(String(i));
      yield* store.finish({ ...key, status: "failed", result: null });
    }
    const page = yield* execute(history, member);
    assert.include(page.requests?.map((r) => r.requestId) ?? [], "active");
    assert.isDefined(page.nextCursor);
    const older = yield* execute({ ...history, before: page.nextCursor }, member);
    assert.deepStrictEqual(
      older.requests?.map((r) => r.requestId),
      ["0"],
    );
  }).pipe(Effect.provide(services), enabled),
);

it.effect("offers another send only when the launch was definitely refused before dispatch", () =>
  Effect.gen(function* () {
    const { execute, start, refuse, bothLaunching, releaseReceipts } = yield* setup;
    refuse.add("Web");
    yield* execute(start, member);
    yield* Deferred.await(bothLaunching);
    yield* Deferred.succeed(releaseReceipts, undefined);
    yield* TestClock.adjust("1 second");
    const tasks = (yield* execute(history, member)).requests?.[0]?.children;
    assert.strictEqual(tasks?.find((t) => t.title === "Web")?.status, "not-started");
    assert.deepStrictEqual(tasks?.find((t) => t.title === "Web")?.notice, {
      code: "launch-refused",
    });
    assert.strictEqual(tasks?.find((t) => t.title === "API")?.status, "running");
  }).pipe(Effect.provide(services), enabled),
);
