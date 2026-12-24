// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { BackupId } from "@t3tools/contracts/factoryCompliance";
import { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { AuditLogPort } from "./AuditLogPort.ts";
import { EHttpGateway, type ERpcSession } from "../OpsGateways.ts";
import { ReadOnlyRecoveryGuardPort } from "../backup/ReadOnlyRecoveryGuardPort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import {
  makeFakeOrgRolePolicyPort,
  makeFakeReadOnlyRecoveryGuardPort,
  makeFakeRetentionDeletionPort,
} from "../fakes/FakeOpsPorts.ts";
import { layer as auditLogLayer } from "./AuditLogStore.ts";
import { runComplianceMigrations } from "./ComplianceMigrations.ts";
import { ComplianceRpc, layer as complianceRpcLayer } from "./ComplianceRpc.ts";
import { layer as opsHttpHandlerLayer } from "./OpsHttpHandler.ts";
import * as OrgRolePolicyEngine from "../../org/policies/OrgRolePolicyEngine.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";

const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const SESSION_AUTHORIZED: ERpcSession = {
  subject: "ops-reader",
  scopes: ["orchestration:read"],
};

const SESSION_OUTSIDER: ERpcSession = {
  subject: "outsider",
  scopes: ["orchestration:read"],
};

describe("OpsHttpHandler", () => {
  it.effect(
    "serves GET /api/factory/ops/audit/export and GET /api/factory/ops/health/recovery cleanly",
    () => {
      const policy = makeFakeOrgRolePolicyPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const proj = ProjectId.make("proj-http");
      const opsReader = SteeringAuthorId.make("ops-reader");
      policy.setActorRoles(proj, opsReader, ["operator"]);
      roles.registerPrincipal({ subject: "ops-reader", actorId: opsReader, displayName: "Ops" });

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const httpGateway = opsHttpHandlerLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, recovery.layer, policy.layer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        audit,
        recovery.layer,
        policy.layer,
        rolesLayer,
        httpGateway,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* roles.service.setRole({ projectId: proj, actorId: opsReader, role: "operator" });
        const gateway = yield* EHttpGateway;
        const auditLog = yield* AuditLogPort;
        const guard = yield* ReadOnlyRecoveryGuardPort;

        yield* auditLog.append({
          actorId: SteeringAuthorId.make("ops-reader"),
          projectId: proj,
          category: "restore",
          entityId: "bkp-1",
          summary: "Restored snapshot",
          payloadSha256: sha("restore-1"),
        });

        // Unauthorized caller receives 403
        const denied = yield* gateway.exportAuditLog({
          projectId: proj,
          category: null,
          sinceMs: null,
          untilMs: null,
          format: "ndjson",
          session: SESSION_OUTSIDER,
        });
        assert.strictEqual(denied._tag, "Error");
        if (denied._tag === "Error") {
          assert.strictEqual(denied.status, 403);
        }

        // Authorized caller receives NDJSON export with digest and valid hash chain
        const exported = yield* gateway.exportAuditLog({
          projectId: proj,
          category: "restore",
          sinceMs: null,
          untilMs: null,
          format: "ndjson",
          session: SESSION_AUTHORIZED,
        });
        assert.strictEqual(exported._tag, "Ok");
        if (exported._tag === "Ok") {
          assert.strictEqual(exported.contentType, "application/x-ndjson; charset=utf-8");
          assert.strictEqual(exported.filename, "factory-audit-export.ndjson");
          assert.isTrue(exported.chainValid);
          assert.strictEqual(exported.digestSha256, sha(exported.content));
        }

        // Recovery health reports normal initially (http.ts returns 200)
        const normalHealth = yield* gateway.getRecoveryHealth({ session: SESSION_AUTHORIZED });
        assert.strictEqual(normalHealth._tag, "Ok");
        if (normalHealth._tag === "Ok") {
          assert.strictEqual(normalHealth.recovery.mode, "normal");
        }

        // After entering read_only_recovery, health returns mode="read_only_recovery" (http.ts returns 503)
        const pendingReq = FactoryRequestId.make("req-pending-1");
        yield* roles.service.bindRequestProject(pendingReq, proj);
        yield* guard.enterReadOnlyRecovery({
          backupId: BackupId.make("bkp-1"),
          pendingRequestIds: [pendingReq],
        });
        const recoveryHealth = yield* gateway.getRecoveryHealth({ session: SESSION_AUTHORIZED });
        assert.strictEqual(recoveryHealth._tag, "Ok");
        if (recoveryHealth._tag === "Ok") {
          assert.strictEqual(recoveryHealth.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(recoveryHealth.recovery.pendingReconciliationRequestIds, [
            pendingReq,
          ]);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "S3-02: never leaks cross-project audit rows over HTTP when projectId is omitted",
    () => {
      const policy = makeFakeOrgRolePolicyPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const projA = ProjectId.make("proj-http-a");
      const projB = ProjectId.make("proj-http-b");
      const pmA = SteeringAuthorId.make("pm-http-a");
      policy.setActorRoles(projA, pmA, ["pm"]);
      roles.registerPrincipal({ subject: "pm-http-a", actorId: pmA, displayName: "PM A" });

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const httpGateway = opsHttpHandlerLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, recovery.layer, policy.layer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        audit,
        recovery.layer,
        policy.layer,
        rolesLayer,
        httpGateway,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* roles.service.setRole({ projectId: projA, actorId: pmA, role: "pm" });
        const gateway = yield* EHttpGateway;
        const auditLog = yield* AuditLogPort;

        yield* auditLog.append({
          actorId: pmA,
          projectId: projA,
          category: "command",
          entityId: "req-a",
          summary: "Alpha visible",
          payloadSha256: sha("http-a"),
        });
        yield* auditLog.append({
          actorId: SteeringAuthorId.make("ops-b"),
          projectId: projB,
          category: "command",
          entityId: "req-b",
          summary: "Beta confidential",
          payloadSha256: sha("http-b"),
        });

        // PM of A omitting projectId gets ONLY A rows
        const res = yield* gateway.exportAuditLog({
          projectId: null,
          category: null,
          sinceMs: null,
          untilMs: null,
          format: "ndjson",
          session: { subject: "pm-http-a", scopes: ["orchestration:read"] },
        });
        assert.strictEqual(res._tag, "Ok");
        if (res._tag === "Ok") {
          assert.include(res.content, "Alpha visible");
          assert.notInclude(res.content, "Beta confidential");
        }

        // Unresolved outsider omitting projectId gets 403
        const outsiderRes = yield* gateway.exportAuditLog({
          projectId: null,
          category: null,
          sinceMs: null,
          untilMs: null,
          format: "ndjson",
          session: SESSION_OUTSIDER,
        });
        assert.strictEqual(outsiderRes._tag, "Error");
        if (outsiderRes._tag === "Error") {
          assert.strictEqual(outsiderRes.status, 403);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "R4 (S3-01 HTTP twin): rejects MCP_CLIENT_SUBJECT with 403 and redacts/filters recovery status for non-operators",
    () => {
      const policy = makeFakeOrgRolePolicyPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const projA = ProjectId.make("proj-rec-a");
      const projB = ProjectId.make("proj-rec-b");
      const opA = SteeringAuthorId.make("op-rec-a");
      const viewerA = SteeringAuthorId.make("viewer-rec-a");
      const globalOp = SteeringAuthorId.make("global-rec-op");

      policy.setActorRoles(projA, opA, ["operator"]);
      policy.setActorRoles(projA, viewerA, ["developer"]);
      roles.registerPrincipal({ subject: "op-rec-a", actorId: opA, displayName: "Op A" });
      roles.registerPrincipal({
        subject: "viewer-rec-a",
        actorId: viewerA,
        displayName: "Viewer A",
      });
      roles.registerPrincipal({
        subject: "global-rec-op",
        actorId: globalOp,
        displayName: "Global Op",
        globalOperator: true,
      });

      const recovery = makeFakeReadOnlyRecoveryGuardPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const httpGateway = opsHttpHandlerLayer.pipe(
        Layer.provide(Layer.mergeAll(audit, recovery.layer, policy.layer, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        audit,
        recovery.layer,
        policy.layer,
        rolesLayer,
        httpGateway,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* roles.service.setRole({ projectId: projA, actorId: opA, role: "operator" });
        yield* roles.service.setRole({ projectId: projA, actorId: viewerA, role: "developer" });

        const reqA = FactoryRequestId.make("req-rec-a");
        const reqB = FactoryRequestId.make("req-rec-b");
        yield* roles.service.bindRequestProject(reqA, projA);
        yield* roles.service.bindRequestProject(reqB, projB);

        const gateway = yield* EHttpGateway;
        const guard = yield* ReadOnlyRecoveryGuardPort;

        yield* guard.enterReadOnlyRecovery({
          backupId: BackupId.make("bkp-secret-1"),
          pendingRequestIds: [reqA, reqB],
          missingBlobCount: 3,
        });

        // 1. MCP session is rejected with 403.
        const mcpRes = yield* gateway.getRecoveryHealth({
          session: { subject: MCP_CLIENT_SUBJECT, scopes: ["orchestration:read"] },
        });
        assert.strictEqual(mcpRes._tag, "Error");
        if (mcpRes._tag === "Error") {
          assert.strictEqual(mcpRes.status, 403);
        }

        // 2. Non-operator / viewer receives only mode with pending request IDs and details redacted.
        const viewerRes = yield* gateway.getRecoveryHealth({
          session: { subject: "viewer-rec-a", scopes: ["orchestration:read"] },
        });
        assert.strictEqual(viewerRes._tag, "Ok");
        if (viewerRes._tag === "Ok") {
          assert.strictEqual(viewerRes.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(viewerRes.recovery.pendingReconciliationRequestIds, []);
          assert.isNull(viewerRes.recovery.restoredFromBackupId);
          assert.strictEqual(viewerRes.recovery.missingBlobCount, 0);
        }

        // 3. Project A operator sees ONLY reqA, never reqB or backup details.
        const opARes = yield* gateway.getRecoveryHealth({
          session: { subject: "op-rec-a", scopes: ["orchestration:read"] },
        });
        assert.strictEqual(opARes._tag, "Ok");
        if (opARes._tag === "Ok") {
          assert.strictEqual(opARes.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(opARes.recovery.pendingReconciliationRequestIds, [reqA]);
          assert.isNull(opARes.recovery.restoredFromBackupId);
        }

        // 4. Global operator sees all pending request IDs and full recovery metadata.
        const globalRes = yield* gateway.getRecoveryHealth({
          session: { subject: "global-rec-op", scopes: ["orchestration:read"] },
        });
        assert.strictEqual(globalRes._tag, "Ok");
        if (globalRes._tag === "Ok") {
          assert.strictEqual(globalRes.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(globalRes.recovery.pendingReconciliationRequestIds, [reqA, reqB]);
          assert.strictEqual(
            globalRes.recovery.restoredFromBackupId,
            BackupId.make("bkp-secret-1"),
          );
          assert.strictEqual(globalRes.recovery.missingBlobCount, 3);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  // The WebSocket ComplianceRpc resolves the member from the whole session; HTTP must match it.
  const realStack = (oidc: string | undefined) => {
    const database = NodeSqliteClient.layer({ filename: ":memory:" });
    const sqlite = Layer.effectDiscard(
      Effect.all([runRolesMigrations(), runOrgPolicyMigrations(), runComplianceMigrations()]),
    ).pipe(Layer.provideMerge(database));
    const roles = ProjectRoleStore.layer.pipe(Layer.provide(sqlite));
    const audit = auditLogLayer.pipe(Layer.provide(sqlite));
    const policy = OrgRolePolicyEngine.layer.pipe(
      Layer.provide(Layer.mergeAll(roles, audit, sqlite)),
    );
    const recovery = makeFakeReadOnlyRecoveryGuardPort();
    const http = opsHttpHandlerLayer.pipe(
      Layer.provide(Layer.mergeAll(audit, recovery.layer, policy, roles, sqlite)),
    );
    const compliance = complianceRpcLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          audit,
          policy,
          roles,
          sqlite,
          recovery.layer,
          makeFakeRetentionDeletionPort().layer,
        ),
      ),
    );
    return {
      recovery,
      layer: Layer.mergeAll(sqlite, roles, audit, policy, recovery.layer, http, compliance).pipe(
        Layer.provide(
          Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({
              env: oidc === undefined ? {} : { T3CODE_FACTORY_OIDC: oidc },
            }),
          ),
        ),
      ),
    };
  };
  const OIDC_BASE = {
    issuer: "https://fixture.invalid",
    authorizationEndpoint: "https://fixture.invalid/authorize",
    tokenEndpoint: "https://fixture.invalid/token",
    clientId: "factory",
    redirectUri: "https://fixture.invalid/callback",
  };
  const makeOidc = Effect.gen(function* () {
    const { publicKey, privateKey } = yield* Effect.promise(() => generateKeyPair("ES256"));
    const jwk = yield* Effect.promise(() => exportJWK(publicKey));
    const config = JSON.stringify({
      ...OIDC_BASE,
      members: [{ subject: "idp-alice", actorId: "alice" }],
      jwks: { keys: [{ ...jwk, kid: "k", alg: "ES256" }] },
    });
    return { config, privateKey };
  });
  const projectP = ProjectId.make("proj-p");
  const pendingRequest = FactoryRequestId.make("req-p");
  const seed = (subject: string, actor: string) =>
    Effect.gen(function* () {
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const actorId = SteeringAuthorId.make(actor);
      yield* store.registerPrincipal({ subject, actorId, displayName: actor });
      yield* store.setRole({ projectId: projectP, actorId, role: "owner" });
      yield* store.bindRequestProject(pendingRequest, projectP);
      const log = yield* AuditLogPort;
      yield* log.append({
        actorId,
        projectId: projectP,
        category: "restore",
        entityId: "bkp-1",
        summary: "Restored snapshot",
        payloadSha256: sha("r1"),
      });
    });
  const exportP = (session: ERpcSession) =>
    Effect.flatMap(EHttpGateway, (gateway) =>
      gateway.exportAuditLog({
        session,
        projectId: projectP,
        category: null,
        sinceMs: null,
        untilMs: null,
        format: "json",
      }),
    );
  const health = (session: ERpcSession) =>
    Effect.flatMap(EHttpGateway, (gateway) => gateway.getRecoveryHealth({ session }));

  it.effect(
    "refuses a session that never signed in with the identity provider on both HTTP routes",
    () =>
      Effect.gen(function* () {
        const { config } = yield* makeOidc;
        const stack = realStack(config);
        yield* Effect.gen(function* () {
          yield* seed("alice", "alice");
          yield* stack.recovery.service.enterReadOnlyRecovery({
            backupId: BackupId.make("bkp-1"),
            pendingRequestIds: [pendingRequest],
          });
          const unverified = {
            sessionId: "s-unverified",
            subject: "alice",
            scopes: ["orchestration:read"],
          } as ERpcSession;
          const exported = yield* exportP(unverified);
          assert.strictEqual(exported._tag, "Error");
          if (exported._tag === "Error") assert.strictEqual(exported.status, 403);
          const recovery = yield* health(unverified);
          assert.strictEqual(recovery._tag, "Error");
          if (recovery._tag === "Error") assert.strictEqual(recovery.status, 403);
        }).pipe(Effect.provide(stack.layer));
      }),
  );

  it.effect("serves a member bound to their session whose actor differs from the subject", () => {
    const stack = realStack(undefined);
    return Effect.gen(function* () {
      yield* seed("session:s-carol", "carol");
      yield* stack.recovery.service.enterReadOnlyRecovery({
        backupId: BackupId.make("bkp-1"),
        pendingRequestIds: [pendingRequest],
      });
      const carol = {
        sessionId: "s-carol",
        subject: "one-time-token",
        scopes: ["orchestration:read"],
      } as ERpcSession;
      const exported = yield* exportP(carol);
      assert.strictEqual(exported._tag, "Ok");
      if (exported._tag === "Ok") assert.include(exported.content, "Restored snapshot");
      const recovery = yield* health(carol);
      assert.strictEqual(recovery._tag, "Ok");
      if (recovery._tag === "Ok")
        assert.deepStrictEqual(recovery.recovery.pendingReconciliationRequestIds, [pendingRequest]);
    }).pipe(Effect.provide(stack.layer));
  });

  const retentionInput = {
    policy: {
      projectId: projectP,
      ambientSnapshotRetentionDays: 5,
      artifactRetentionDays: 30,
      auditRetentionDays: 365,
    },
  };
  const deletionInput = {
    projectId: projectP,
    artifactId: ArtifactId.make("art-p"),
    reason: TrimmedNonEmptyString.make("Purge"),
  };

  it.effect.each([
    { label: "off", oidcOn: false },
    { label: "on", oidcOn: true },
  ])(
    "refuses a session named after a member's actor that has no principal of its own, on every audit path (OIDC $label)",
    ({ oidcOn }) =>
      Effect.gen(function* () {
        const stack = realStack(oidcOn ? (yield* makeOidc).config : undefined);
        yield* Effect.gen(function* () {
          yield* seed("session:bob-invite", "bob");
          yield* stack.recovery.service.enterReadOnlyRecovery({
            backupId: BackupId.make("bkp-1"),
            pendingRequestIds: [pendingRequest],
          });
          const forged = {
            sessionId: "s-forged",
            subject: "bob",
            scopes: ["orchestration:read"],
          } as ERpcSession;
          const exported = yield* exportP(forged);
          assert.deepInclude(exported, { _tag: "Error", status: 403 });
          const recovery = yield* health(forged);
          assert.deepInclude(recovery, { _tag: "Error", status: 403 });
          const rpc = yield* ComplianceRpc;
          const refusals = [
            yield* Effect.flip(rpc.exportAuditLog({ projectId: projectP, format: "json" }, forged)),
            yield* Effect.flip(rpc.setRetentionPolicy(retentionInput, forged)),
            yield* Effect.flip(rpc.requestArtifactDeletion(deletionInput, forged)),
          ];
          assert.deepStrictEqual(
            refusals.map((error) => error.reason),
            ["not_permitted", "not_permitted", "not_permitted"],
          );
        }).pipe(Effect.provide(stack.layer));
      }),
  );

  // Live clock: the identity token carries real issue and expiry times.
  it.live("serves a member who signed in with the identity provider on every audit path", () =>
    Effect.gen(function* () {
      const { config, privateKey } = yield* makeOidc;
      const stack = realStack(config);
      yield* Effect.gen(function* () {
        yield* seed("session:alice-pair", "alice");
        const identity = (yield* ProjectRoleStore.ProjectRoleStore).memberIdentity;
        const started = identity.start("s-alice", null);
        assert.isDefined(started);
        const params = new URL(started!.authorizationUrl).searchParams;
        const seconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const fetch = async (url: string | URL | Request, init?: RequestInit) => {
          const request = new Request(url, init);
          const verifier = new URLSearchParams(await request.text()).get("code_verifier") ?? "";
          const challenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");
          if (request.url !== OIDC_BASE.tokenEndpoint || challenge !== params.get("code_challenge"))
            return Response.json({}, { status: 400 });
          const idToken = await new SignJWT({
            iss: OIDC_BASE.issuer,
            sub: "idp-alice",
            aud: OIDC_BASE.clientId,
            nonce: params.get("nonce"),
            iat: seconds,
            exp: seconds + 120,
          })
            .setProtectedHeader({ alg: "ES256", kid: "k" })
            .sign(privateKey);
          return Response.json({ id_token: idToken, access_token: "fixture" });
        };
        const exchanged = yield* identity
          .exchange("s-alice", "code", params.get("state") ?? "")
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch));
        exchanged?.commit(null);
        const signedIn = {
          sessionId: "s-alice",
          subject: "one-time-token",
          scopes: ["orchestration:read"],
        } as ERpcSession;
        assert.strictEqual((yield* exportP(signedIn))._tag, "Ok");
        assert.strictEqual((yield* health(signedIn))._tag, "Ok");
        const rpc = yield* ComplianceRpc;
        const exported = yield* rpc.exportAuditLog(
          { projectId: projectP, format: "json" },
          signedIn,
        );
        assert.isAtLeast(exported.eventCount, 1);
        yield* rpc.setRetentionPolicy(retentionInput, signedIn);
      }).pipe(Effect.provide(stack.layer));
    }),
  );

  it.effect("keeps the environment owner working when project roles are not mounted", () => {
    const policy = makeFakeOrgRolePolicyPort();
    const owner = SteeringAuthorId.make("owner-env");
    policy.setActorRoles(projectP, owner, ["owner"]);
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const audit = auditLogLayer.pipe(Layer.provide(sqlite));
    const recovery = makeFakeReadOnlyRecoveryGuardPort();
    const deps = Layer.mergeAll(audit, recovery.layer, policy.layer);
    const http = opsHttpHandlerLayer.pipe(Layer.provide(deps));
    const compliance = complianceRpcLayer.pipe(
      Layer.provide(Layer.mergeAll(deps, makeFakeRetentionDeletionPort().layer)),
    );
    return Effect.gen(function* () {
      yield* runComplianceMigrations();
      const session = { subject: "owner-env", scopes: ["orchestration:read"] } as ERpcSession;
      assert.strictEqual((yield* exportP(session))._tag, "Ok");
      yield* (yield* ComplianceRpc).setRetentionPolicy(retentionInput, session);
    }).pipe(
      Effect.provide(Layer.mergeAll(sqlite, audit, recovery.layer, policy.layer, http, compliance)),
    );
  });
});
