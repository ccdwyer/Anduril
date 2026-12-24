import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { type FactoryWorkItemOperation, WorkItemId } from "@t3tools/contracts/factoryIntake";
import type { ProjectMemberEntry } from "@t3tools/contracts/factoryRoles";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { attachNeedsYou, currentProjectOwner } from "./NeedsYouInbox.ts";

const t0 = 1_765_540_800_000;
const member = (actorId: string, roles: string[], ownerExpiresAtMs?: number) =>
  ({
    actorId,
    roles,
    ...(ownerExpiresAtMs === undefined ? {} : { expiresAtMsByRole: { owner: ownerExpiresAtMs } }),
  }) as unknown as ProjectMemberEntry;
const roles = {
  listProjectMembers: (projectId: string) =>
    Effect.succeed(
      projectId === "alpha"
        ? [
            member("zed", ["owner"]),
            member("amy", ["owner"], t0),
            member("op", ["operator"]),
            member("dave", ["gate_approver"]),
          ]
        : [member("ben", ["owner"])],
    ),
} as unknown as ProjectRolePort["Service"];
const op = (id: string, projectId: string, extra: Partial<FactoryWorkItemOperation> = {}) =>
  ({
    workItemId: id,
    projectId,
    requestId: `req-${id}`,
    runId: `run-${id}`,
    chatId: null,
    pendingApprovals: 0,
    approver: null,
    budgetHold: null,
    ...extra,
  }) as FactoryWorkItemOperation;
const item = (id: string, projectId: string) => ({
  workItemId: WorkItemId.make(id),
  projectId: ProjectId.make(projectId),
  requestId: FactoryRequestId.make(`req-${id}`),
  source: "manual",
});

describe("currentProjectOwner", () => {
  it.effect("is the first owner by actor id whose owner role has not expired", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* currentProjectOwner(roles, t0 - 1)("alpha" as never), "amy");
      assert.strictEqual(yield* currentProjectOwner(roles, t0)("alpha" as never), "zed");
      assert.strictEqual(yield* currentProjectOwner(undefined, t0)("alpha" as never), null);
    }),
  );
});

describe("attachNeedsYou", () => {
  it.effect("orders waiting items by longest wait and leaves the rest in their order", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(t0);
      const sql = yield* SqlClient.SqlClient;
      const items = [
        item("quiet-1", "alpha"),
        item("new", "alpha"),
        item("budget", "beta"),
        item("quiet-2", "beta"),
        item("old", "beta"),
      ];
      const approval = (sinceMs: number) => ({ pendingApprovals: 1, approvalOpenedAtMs: sinceMs });
      const result = yield* attachNeedsYou(
        sql,
        items,
        [
          op("quiet-1", "alpha"),
          op("new", "alpha", approval(t0 - 1_000)),
          op("budget", "beta", { budgetHold: "max_cost_usd" }),
          op("quiet-2", "beta"),
          op("old", "beta", approval(t0 - 60_000)),
        ],
        roles,
      );
      assert.deepStrictEqual(
        result.workItems.map((item) => item.workItemId),
        ["old", "new", "budget", "quiet-1", "quiet-2"],
      );
      const old = result.operations.find((row) => row.workItemId === "old");
      assert.strictEqual(old?.needsYou?.owner, "ben");
      assert.strictEqual(old?.needsYou?.sla.ageMs, 60_000);
      assert.isNull(result.operations.find((row) => row.workItemId === "quiet-1")?.needsYou);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("holds the alert, not the row, while its owner is in quiet hours", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const items = [item("mine", "beta"), item("theirs", "alpha")];
      const ops = [
        op("mine", "beta", { pendingApprovals: 1, approvalOpenedAtMs: t0 } as never),
        op("theirs", "alpha", { pendingApprovals: 1, approvalOpenedAtMs: t0 } as never),
      ];
      const read = attachNeedsYou(sql, items, ops, roles).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                T3CODE_FACTORY_INBOX_QUIET_HOURS_JSON: JSON.stringify({
                  ben: { start: "22:00", end: "07:00", timeZone: "UTC" },
                }),
              },
            }),
          ),
        ),
      );
      const held = (result: Effect.Success<typeof read>, id: string) =>
        result.operations.find((row) => row.workItemId === id)?.needsYou;

      yield* TestClock.setTime(t0 + 11 * 3_600_000);
      const night = yield* read;
      assert.strictEqual(held(night, "mine")?.owner, "ben");
      assert.strictEqual(held(night, "mine")?.heldUntilMs, t0 + 19 * 3_600_000);
      assert.strictEqual(held(night, "mine")?.sla.state, "overdue");
      assert.isFalse("heldUntilMs" in held(night, "theirs")!);

      yield* TestClock.setTime(t0 + 19 * 3_600_000);
      assert.isFalse("heldUntilMs" in held(yield* read, "mine")!);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("changes nothing when nobody is waiting", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const items = [item("b", "alpha"), item("a", "alpha")];
      const ops = [op("b", "alpha"), op("a", "alpha")];
      const result = yield* attachNeedsYou(sql, items, ops, roles);
      assert.deepStrictEqual(result, {
        workItems: items,
        operations: ops.map((row) => ({ ...row, needsYou: null })),
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("waits a gate on everyone able to decide it now, held only for a decider asleep", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runFactorySteeringMigrations();
      // Alice was the first eligible member when the gate opened; she has since left the project.
      yield* sql`INSERT INTO factory_steering_decisions(decision_id,card_json,state,opened_at,request_id)
        VALUES ('d-gate',${JSON.stringify({ owner: "alice", requiredRole: "gate_approver" })},
          'open','2025-12-12T12:00:00.000Z','req-gate')`;
      const items = [item("gate", "alpha")];
      const ops = [
        op("gate", "alpha", { pendingApprovals: 1, approvalOpenedAtMs: t0, approver: "alice" }),
      ];
      const asleep = { start: "22:00", end: "07:00", timeZone: "UTC" };
      const read = (viewer: string) =>
        attachNeedsYou(sql, items, ops, roles, { order: true, viewer }).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_FACTORY_INBOX_QUIET_HOURS_JSON: JSON.stringify({
                    alice: asleep,
                    dave: asleep,
                  }),
                },
              }),
            ),
          ),
          Effect.map((result) => result.operations[0]?.needsYou),
        );
      yield* TestClock.setTime(t0 + 11 * 3_600_000);
      const forZed = yield* read("zed");
      assert.strictEqual(forZed?.role, "approver");
      assert.strictEqual(forZed?.owner, null);
      assert.strictEqual(forZed?.deciderRole, "gate_approver");
      // Amy's owner role expired at t0; the operator does not meet the gate's role.
      assert.deepStrictEqual(forZed?.deciders, ["dave", "zed"]);
      assert.isFalse(
        "heldUntilMs" in forZed!,
        "Alice's and Dave's quiet hours do not hold Zed's alert",
      );
      assert.strictEqual((yield* read("dave"))?.heldUntilMs, t0 + 19 * 3_600_000);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
