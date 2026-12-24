import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HttpRouter from "effect/http/HttpRouter";
import { it, expect } from "vite-plus/test";
import * as Auth from "../../auth/EnvironmentAuth.ts";
import { layerFactoryMemberRoutes } from "../../http.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as Guard from "../roles/ProjectAccessGuard.ts";
import * as Store from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";

import * as Jobs from "./JobStore.ts";
const db = NodeSqliteClient.layer({ filename: ":memory:" });

const roles = Store.layerWith({ now: () => 1 }).pipe(Layer.provide(db));
const access = Guard.layer.pipe(Layer.provide(roles));
const auth = Layer.mock(Auth.EnvironmentAuth, {
  authenticateHttpRequest: (request) => {
    const id = request.headers["authorization"];
    if (!id) return Effect.fail(new Auth.ServerAuthMissingCredentialError({}));
    return Effect.succeed({
      sessionId: AuthSessionId.make(id),
      subject: "one-time-token",
      method: "bearer-access-token" as const,
      scopes:
        id === "readonly"
          ? [AuthOrchestrationReadScope]
          : [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
  },
});
const projectId = ProjectId.make("project-a");

const actorId = SteeringAuthorId.make("alice");
const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* runFactoryMigrations();
    yield* runRolesMigrations();
    const store = yield* Store.ProjectRoleStore;
    const port = yield* ProjectRolePort;
    yield* store.registerPrincipal({ subject: "session:device-a", actorId, displayName: "Alice" });
    yield* port.setRole({ projectId, actorId, role: "owner" });

    const pm = SteeringAuthorId.make("bob");
    yield* store.registerPrincipal({
      subject: "session:device-b",
      actorId: pm,
      displayName: "Bob",
    });
    yield* port.setRole({ projectId, actorId: pm, role: "pm" });
    const job = {
      projectId,
      jobId: "a",
      requestId: "req",
      runId: "run",
      stepId: "step",
      actionId: "action",
      version: 1,
      contentSha256: "a".repeat(64),
      revision: "b".repeat(40),
      capability: "node.build",
      timeoutMs: 60000,
    };
    yield* Jobs.enqueue(job);
    yield* Jobs.enqueue({ ...job, projectId: "other", jobId: "b" });
    yield* Jobs.claim({
      workerId: "worker",
      slots: 1,
      actions: [
        {
          projectId,
          actionId: "action",
          version: 1,
          contentSha256: job.contentSha256,
          capabilities: ["node.build"],
        },
      ],
    });
  }),
).pipe(Layer.provide(Layer.mergeAll(roles, db)));
it("scopes remote jobs to the project and checks current operator identity on cancel", async () => {
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerFactoryMemberRoutes.pipe(
      Layer.provideMerge(Layer.mergeAll(db, roles, access, setup, auth)),
    ),
    { disableLogger: true },
  );
  const post = async (device: string, body: object, status = 200) => {
    const response = await handler(
      new Request("http://localhost/api/factory/remote-checks", {
        method: "POST",
        headers: { authorization: device, "content-type": "application/json" },
        body: JSON.stringify({ projectId, ...body }),
      }),
    );
    expect(response.status).toBe(status);
    if (status !== 200) return null;
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toMatch(/leaseToken|lease_digest|leaseDigest/);
    return JSON.parse(text) as unknown;
  };
  try {
    const cancel = { action: "cancel", expectedActorId: actorId, jobId: "a" };
    await post("device-a", { action: "enqueue" }, 400);
    const sub = { action: "subscription", consumerId: "monitor" };
    const ack = {
      ...sub,
      action: "ack",
      expectedActorId: actorId,
      expectedCursor: 0,
      newCursor: 2,
    };
    await post("device-b", sub, 403);
    await post("device-a", { ...sub, consumerId: "factory.jetstream.v1" }, 403);
    await post("device-a", { ...ack, expectedActorId: "bob" }, 403);
    await post("device-a", { action: "events", projectId: "foreign", after: 0 }, 403);
    await post("device-a", { ...sub, consumerId: " " }, 400);
    expect(await post("device-b", { action: "events", after: 1 })).toMatchObject({
      events: [{ cursor: 2, state: "running" }],
    });
    expect(await post("device-a", sub)).toMatchObject({
      cursor: 0,
      events: [{ state: "queued" }, { state: "running" }],
    });
    expect(await post("device-a", ack)).toMatchObject({ cursor: 2, events: [] });
    await post("device-a", ack, 409);
    await post("device-a", { action: "list", projectId: "other" }, 403);
    await post("device-a", { ...cancel, jobId: "b" }, 404);
    await post("device-a", { ...cancel, expectedActorId: "bob" }, 403);
    await post("device-b", { ...cancel, expectedActorId: "bob" }, 403);
    expect(await post("device-b", { action: "list" })).toMatchObject({
      canCancel: false,
      jobs: [{ state: "running", job: { jobId: "a" } }],
    });
    expect(await post("device-a", cancel)).toMatchObject({
      canCancel: true,
      outcome: { job: { jobId: "a", projectId }, state: "cancelled" },
      jobs: [{ state: "cancelled" }],
    });
  } finally {
    await dispose();
  }
});

it("keeps a running check reachable and cancellable behind 100 newer jobs", async () => {
  const backlog = Layer.effectDiscard(
    Effect.gen(function* () {
      const first = yield* Jobs.status("a");
      if (!first) throw new Error("missing fixture");
      for (let i = 0; i < 100; i++) {
        yield* Jobs.enqueue({
          ...first.job,
          jobId: i === 0 ? "new-\ufffd" : "new-" + i,
          stepId: "new-" + i,
        });
      }
    }),
  ).pipe(Layer.provide(Layer.mergeAll(db, setup)));
  const { handler, dispose } = HttpRouter.toWebHandler(
    layerFactoryMemberRoutes.pipe(
      Layer.provideMerge(Layer.mergeAll(db, roles, access, auth, backlog)),
    ),
    { disableLogger: true },
  );
  const post = async (body: object, status = 200) => {
    const response = await handler(
      new Request("http://localhost/api/factory/remote-checks", {
        method: "POST",
        headers: { authorization: "device-a", "content-type": "application/json" },
        body: JSON.stringify({ projectId, action: "list", ...body }),
      }),
    );
    expect(response.status).toBe(status);
    if (status !== 200) return null;
    return (await response.json()) as {
      jobs: Array<{ job: { jobId: string }; state: string }>;
      next?: string;
    };
  };
  try {
    const page = await post({});
    expect(page?.jobs).toHaveLength(100);
    expect(page?.next).toBe("new-\ufffd");
    const beforeJobId = page?.next;
    const last = await post({ beforeJobId });
    expect(last?.jobs).toMatchObject([{ job: { jobId: "a" }, state: "running" }]);
    expect(last?.next).toBeUndefined();
    expect((await post({ beforeJobId: "b" }))?.jobs).toEqual([]);
    await post({ beforeJobId: " " }, 400);
    await post({ action: "cancel", expectedActorId: actorId, jobId: "new-\ud800" }, 400);
    await post({ beforeJobId: "new-\ud800" }, 400);
    expect((await post({}))?.jobs.at(-1)).toMatchObject({
      job: { jobId: "new-\ufffd" },
      state: "queued",
    });
    const cancelled = await post({
      action: "cancel",
      beforeJobId,
      expectedActorId: actorId,
      jobId: "a",
    });
    expect(cancelled?.jobs).toMatchObject([{ job: { jobId: "a" }, state: "cancelled" }]);
  } finally {
    await dispose();
  }
});
