import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as ProjectAccessGuard from "./ProjectAccessGuard.ts";
import * as ProjectRoleStore from "./ProjectRoleStore.ts";
import { runRolesMigrations } from "./RolesMigrations.ts";

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const roles = ProjectRoleStore.layer.pipe(Layer.provide(sqlite));
  const guard = ProjectAccessGuard.layer.pipe(Layer.provide(roles));
  return Layer.mergeAll(sqlite, roles, guard);
};

it.effect(
  "isolates simultaneous PMs (pm-alice on project-alpha, pm-bob on project-beta) with 0 cross-project reads or writes",
  () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      const roles = yield* ProjectRoleStore.ProjectRoleStore;
      const guard = yield* ProjectAccessGuard.ProjectAccessGuard;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");
      const reqAlpha = FactoryRequestId.make("req:alpha");
      const reqBeta = FactoryRequestId.make("req:beta");

      const aliceId = SteeringAuthorId.make("pm-alice");
      const bobId = SteeringAuthorId.make("pm-bob");
      const ownerAlphaId = SteeringAuthorId.make("owner-alpha");
      const globalOpId = SteeringAuthorId.make("op-global");

      yield* roles.registerPrincipal({
        subject: "auth:pm-alice",
        actorId: aliceId,
        displayName: "Alice (Alpha PM)",
      });
      yield* roles.registerPrincipal({
        subject: "auth:pm-bob",
        actorId: bobId,
        displayName: "Bob (Beta PM)",
      });
      yield* roles.registerPrincipal({
        subject: "auth:owner-alpha",
        actorId: ownerAlphaId,
        displayName: "Owner Alpha",
      });
      yield* roles.registerPrincipal({
        subject: "auth:op-global",
        actorId: globalOpId,
        displayName: "Global Operator",
        globalOperator: true,
      });

      yield* roles.setRole({ projectId: projectAlpha, actorId: aliceId, role: "pm" });
      yield* roles.setRole({ projectId: projectAlpha, actorId: ownerAlphaId, role: "owner" });
      yield* roles.setRole({ projectId: projectBeta, actorId: bobId, role: "pm" });
      yield* roles.bindRequestProject(reqAlpha, projectAlpha);
      yield* roles.bindRequestProject(reqBeta, projectBeta);

      const aliceSession = {
        subject: "auth:pm-alice",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const bobSession = {
        subject: "auth:pm-bob",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const ownerAlphaSession = {
        subject: "auth:owner-alpha",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const opSession = {
        subject: "auth:op-global",
        scopes: [AuthOrchestrationOperateScope],
      } as const;
      const mcpSession = {
        subject: MCP_CLIENT_SUBJECT,
        scopes: [AuthOrchestrationOperateScope],
      } as const;

      // Alice accesses ONLY project-alpha requests, artifacts, snapshots, previews, and decisions.
      yield* guard.assertRequestAccess(aliceSession, reqAlpha, "read_request", projectAlpha);
      yield* guard.assertArtifactAccess(aliceSession, {
        requestId: reqAlpha,
        projectId: projectAlpha,
      });
      yield* guard.assertSnapshotAccess(aliceSession, {
        requestId: reqAlpha,
        projectId: projectAlpha,
      });
      yield* guard.assertPreviewAccess(aliceSession, {
        requestId: reqAlpha,
        projectId: projectAlpha,
        write: true,
      });
      yield* guard.assertDecisionAccess(aliceSession, {
        requestId: reqAlpha,
        projectId: projectAlpha,
        write: true,
      });

      // Bob accesses ONLY project-beta requests, artifacts, snapshots, previews, and decisions.
      yield* guard.assertRequestAccess(bobSession, reqBeta, "read_request", projectBeta);
      yield* guard.assertArtifactAccess(bobSession, {
        requestId: reqBeta,
        projectId: projectBeta,
      });
      yield* guard.assertSnapshotAccess(bobSession, {
        requestId: reqBeta,
        projectId: projectBeta,
      });
      yield* guard.assertPreviewAccess(bobSession, {
        requestId: reqBeta,
        projectId: projectBeta,
        write: true,
      });
      yield* guard.assertDecisionAccess(bobSession, {
        requestId: reqBeta,
        projectId: projectBeta,
        write: true,
      });

      // Count any accidental cross-project access across all 5 resource types in both directions.
      let crossProjectAllowedCount = 0;
      const crossProjectChecks = [
        guard.assertRequestAccess(aliceSession, reqBeta, "read_request"),
        guard.assertArtifactAccess(aliceSession, { requestId: reqBeta }),
        guard.assertSnapshotAccess(aliceSession, { requestId: reqBeta }),
        guard.assertPreviewAccess(aliceSession, { requestId: reqBeta, write: false }),
        guard.assertPreviewAccess(aliceSession, { requestId: reqBeta, write: true }),
        guard.assertDecisionAccess(aliceSession, { requestId: reqBeta, write: false }),
        guard.assertDecisionAccess(aliceSession, { requestId: reqBeta, write: true }),
        guard.assertProjectAccess(aliceSession, projectBeta, "read_request"),
        guard.assertRequestAccess(bobSession, reqAlpha, "read_request"),
        guard.assertArtifactAccess(bobSession, { requestId: reqAlpha }),
        guard.assertSnapshotAccess(bobSession, { requestId: reqAlpha }),
        guard.assertPreviewAccess(bobSession, { requestId: reqAlpha, write: false }),
        guard.assertPreviewAccess(bobSession, { requestId: reqAlpha, write: true }),
        guard.assertDecisionAccess(bobSession, { requestId: reqAlpha, write: false }),
        guard.assertDecisionAccess(bobSession, { requestId: reqAlpha, write: true }),
        guard.assertProjectAccess(bobSession, projectAlpha, "read_request"),
        guard.assertRequestAccess(mcpSession, reqAlpha, "read_request"),
      ];

      for (const check of crossProjectChecks) {
        const error = yield* check.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              crossProjectAllowedCount += 1;
            }),
          ),
          Effect.flip,
        );
        assert.strictEqual(error.reason, "not_permitted");
      }
      assert.strictEqual(crossProjectAllowedCount, 0);

      // filterVisibleRequests returns strictly each PM's own project items.
      const allItems = [
        { requestId: reqAlpha, title: "Alpha checkout" },
        { requestId: reqBeta, title: "Beta settings" },
      ];
      const aliceItems = yield* guard.filterVisibleRequests(aliceSession, allItems);
      assert.deepStrictEqual(
        aliceItems.map((i) => i.requestId),
        [reqAlpha],
      );
      const bobItems = yield* guard.filterVisibleRequests(bobSession, allItems);
      assert.deepStrictEqual(
        bobItems.map((i) => i.requestId),
        [reqBeta],
      );

      // Owner/global operator gate refuses PMs with owner_required, allows owner & global operator.
      const pmOwnerErr = yield* guard
        .assertProjectOwnerOrGlobalOperator(aliceSession, projectAlpha)
        .pipe(Effect.flip);
      assert.strictEqual(pmOwnerErr.reason, "owner_required");

      const ownerOk = yield* guard.assertProjectOwnerOrGlobalOperator(
        ownerAlphaSession,
        projectAlpha,
      );
      assert.strictEqual(ownerOk.actorId, ownerAlphaId);

      const opOk = yield* guard.assertProjectOwnerOrGlobalOperator(opSession, projectBeta);
      assert.strictEqual(opOk.actorId, globalOpId);
    }).pipe(Effect.provide(makeTestLayer())),
);
