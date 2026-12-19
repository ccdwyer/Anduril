import { assert, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  SteeringAuthorId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import * as Guard from "../roles/ProjectAccessGuard.ts";
import * as Store from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import type { ComputerCheckout } from "./TeamComputers.ts";
import { placeTeamTasks, teamInventory } from "./TeamPlacement.ts";
import { makeTeamRequests } from "./TeamRequests.ts";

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
      start: ({ checkout, prompt: assignment }) =>
        Effect.gen(function* () {
          assert.include(assignment, `Update ${checkout.title}`);
          launches.push(checkout.projectId);
          if (launches.length === 2) yield* Deferred.succeed(bothLaunching, undefined);
          yield* Deferred.await(releaseReceipts);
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
    interrupted,
    bothLaunching,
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
