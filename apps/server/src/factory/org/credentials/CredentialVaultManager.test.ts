// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generates random AES-256 test key for encrypted file backend test.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Inspects encrypted vault file bytes to verify zero plaintext on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Creates temp directory path for encrypted vault test.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { FactoryRequestId, ProjectId, SteeringAuthorId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeProjectRoleStore } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";

import { makeFakeAuditLogPort } from "../../e/fakes/FakeEPorts.ts";
import { CredentialStatusPort } from "../../e/ports/CredentialStatusPort.ts";
import { runOrgPolicyMigrations } from "../policies/OrgPolicyMigrations.ts";
import * as CredentialVaultManager from "./CredentialVaultManager.ts";

const PROJ_A = ProjectId.make("project-alpha");
const PROJ_B = ProjectId.make("project-beta");
const OP_A = SteeringAuthorId.make("operator-alpha");
const REQ_1 = FactoryRequestId.make("req-cred-1");

describe("CredentialVaultManager (E-6)", () => {
  it.effect(
    "performs atomic hot credential rotation (effective on very next call without restart) and stores zero plaintext in SQLite",
    () => {
      let nowMs = 10_000;
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const vaultLayer = CredentialVaultManager.layerWith({
        backend: CredentialVaultManager.makeInMemorySecretBackend(),
        now: () => nowMs,
      }).pipe(Layer.provide(sqliteLayer));

      return Effect.gen(function* () {
        yield* runOrgPolicyMigrations();
        const sql = yield* SqlClient.SqlClient;
        const vault = yield* CredentialStatusPort;

        const secretV1 = "ghp_super_secret_token_v1_alpha";
        const secretV2 = "ghp_super_secret_token_v2_rotated";

        const rot1 = yield* vault.rotate({
          projectId: PROJ_A,
          secretName: "GITHUB_TOKEN",
          secretValue: secretV1,
          actorId: OP_A,
        });
        assert.strictEqual(rot1.previousVersion, null);
        assert.strictEqual(rot1.credential.version, 1);
        assert.strictEqual(rot1.credential.status, "active");

        const resolved1 = yield* vault.resolveActiveSecret(PROJ_A, "GITHUB_TOKEN");
        assert.strictEqual(resolved1.version, 1);
        assert.strictEqual(resolved1.secretValue, secretV1);

        // Rotate with no restart: very next resolveActiveSecret returns v2 immediately!
        nowMs = 20_000;
        const rot2 = yield* vault.rotate({
          projectId: PROJ_A,
          secretName: "GITHUB_TOKEN",
          secretValue: secretV2,
          actorId: OP_A,
          gracePeriodMs: 5_000,
        });
        assert.strictEqual(rot2.previousVersion, 1);
        assert.strictEqual(rot2.credential.version, 2);
        assert.strictEqual(rot2.credential.status, "active");

        const resolved2 = yield* vault.resolveActiveSecret(PROJ_A, "GITHUB_TOKEN");
        assert.strictEqual(resolved2.version, 2);
        assert.strictEqual(resolved2.secretValue, secretV2);

        // Verify SQLite NEVER contains plaintext secret bytes anywhere in factory_org_credential_versions.
        const rawRows = yield* sql<Record<string, unknown>>`
          SELECT * FROM factory_org_credential_versions
        `;
        assert.strictEqual(rawRows.length, 2);
        for (const row of rawRows) {
          for (const val of Object.values(row)) {
            assert.isFalse(String(val).includes(secretV1));
            assert.isFalse(String(val).includes(secretV2));
          }
        }

        // Prior v1 is in rotated_grace until nowMs > 25_000.
        const withinGrace = yield* vault.assertNotRevokedForEffect({
          requestId: REQ_1,
          effectType: "github.pr.create",
          credentialId: rot1.credential.credentialId,
        });
        assert.isTrue(withinGrace.allowed);

        nowMs = 30_000;
        const afterGrace = yield* vault.assertNotRevokedForEffect({
          requestId: REQ_1,
          effectType: "github.pr.create",
          credentialId: rot1.credential.credentialId,
        });
        assert.isFalse(afterGrace.allowed);
      }).pipe(Effect.provide(Layer.mergeAll(sqliteLayer, vaultLayer)));
    },
  );

  it.effect(
    "revokes credentials immediately, blocks outbound claims, terminates active sessions, and invokes reconciliation hook",
    () => {
      const terminatedSessions: Array<string> = [];
      const reconcileCalls: Array<CredentialVaultManager.CredentialRevocationReconcileInput> = [];
      const fakeAudit = makeFakeAuditLogPort();
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const vaultLayer = CredentialVaultManager.layerWith({
        now: () => 40_000,
        onRevokeReconcile: (input) =>
          Effect.sync(() => {
            reconcileCalls.push(input);
            return 2;
          }),
      }).pipe(Layer.provide(Layer.mergeAll(sqliteLayer, fakeAudit.layer)));

      return Effect.gen(function* () {
        yield* runOrgPolicyMigrations();
        const manager = yield* CredentialVaultManager.CredentialVaultManager;

        const rot = yield* manager.rotate({
          projectId: PROJ_A,
          secretName: "ANTHROPIC_API_KEY",
          secretValue: "sk-ant-live-key-001",
          actorId: OP_A,
        });

        // Register 2 active provider sessions using this credential.
        yield* manager.registerActiveSession({
          sessionId: "sess-1",
          credentialId: rot.credential.credentialId,
          projectId: PROJ_A,
          secretName: "ANTHROPIC_API_KEY",
          onTerminate: () =>
            Effect.sync(() => {
              terminatedSessions.push("sess-1");
            }),
        });
        yield* manager.registerActiveSession({
          sessionId: "sess-2",
          credentialId: rot.credential.credentialId,
          projectId: PROJ_A,
          secretName: "ANTHROPIC_API_KEY",
          onTerminate: () =>
            Effect.sync(() => {
              terminatedSessions.push("sess-2");
            }),
        });

        // Cross-project revocation attempt fails with not_found.
        const crossRevoke = yield* Effect.exit(
          manager.revoke({
            projectId: PROJ_B,
            credentialId: rot.credential.credentialId,
            secretName: "ANTHROPIC_API_KEY",
            reason: "cross-project attempt",
            actorId: OP_A,
          }),
        );
        assert.isTrue(Exit.isFailure(crossRevoke));

        // Legitimate revocation marks revoked, terminates both active sessions, and triggers reconciliation.
        const revoked = yield* manager.revoke({
          projectId: PROJ_A,
          secretName: "ANTHROPIC_API_KEY",
          reason: "suspected key exposure",
          actorId: OP_A,
        });
        assert.strictEqual(revoked.credential.status, "revoked");
        assert.strictEqual(revoked.terminatedSessionsCount, 2);
        assert.strictEqual(revoked.reconciliationTriggeredCount, 2);
        assert.deepStrictEqual(terminatedSessions.toSorted(), ["sess-1", "sess-2"]);
        assert.strictEqual(reconcileCalls.length, 1);

        // OutboundDispatcher check immediately refuses new effect claims!
        const effectCheck = yield* manager.assertNotRevokedForEffect({
          projectId: PROJ_A,
          requestId: REQ_1,
          effectType: "provider.turn",
          secretName: "ANTHROPIC_API_KEY",
        });
        assert.isFalse(effectCheck.allowed);
        assert.strictEqual(effectCheck.credentialId, rot.credential.credentialId);

        // Project-level effect check without secretName also catches revoked unreplaced secret.
        const projectEffectCheck = yield* manager.assertNotRevokedForEffect({
          projectId: PROJ_A,
          requestId: REQ_1,
          effectType: "provider.turn",
        });
        assert.isFalse(projectEffectCheck.allowed);

        // Resolving revoked secret fails with credential_revoked.
        const resolveExit = yield* Effect.exit(
          manager.resolveActiveSecret(PROJ_A, "ANTHROPIC_API_KEY"),
        );
        assert.isTrue(Exit.isFailure(resolveExit));

        // Registering new session against revoked credential fails.
        const regExit = yield* Effect.exit(
          manager.registerActiveSession({
            sessionId: "sess-3",
            credentialId: rot.credential.credentialId,
            projectId: PROJ_A,
            secretName: "ANTHROPIC_API_KEY",
          }),
        );
        assert.isTrue(Exit.isFailure(regExit));

        // Revocation history persisted + default list excludes revoked unless includeRevoked=true.
        const activeOnly = yield* manager.listCredentials(PROJ_A);
        assert.strictEqual(activeOnly.length, 0);
        const allCreds = yield* manager.listCredentials(PROJ_A, { includeRevoked: true });
        assert.strictEqual(allCreds.length, 1);
        const history = yield* manager.getRevocationHistory(PROJ_A);
        assert.strictEqual(history.length, 1);
        assert.strictEqual(history[0]?.terminatedSessionsCount, 2);
        assert.strictEqual(history[0]?.reconciliationTriggeredCount, 2);

        // Audit events recorded for rotate + revoke without exposing plaintext secret.
        const auditRows = yield* fakeAudit.service.query({ projectId: PROJ_A });
        assert.strictEqual(auditRows.length, 2);
        assert.isTrue(auditRows.every((row) => !row.summary.includes("sk-ant-live-key-001")));
      }).pipe(Effect.provide(Layer.mergeAll(sqliteLayer, vaultLayer)));
    },
  );

  it.effect(
    "supports encrypted_file, os_keychain, and operator_env pluggable secret backends cleanly",
    () =>
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-vault-test-"));
        const vaultFile = NodePath.join(tmpDir, "vault.enc.json");
        const masterKeyHex = NodeCrypto.randomBytes(32).toString("hex");
        const plaintext = "super-secret-encrypted-file-token-999";

        try {
          const fileBackend = CredentialVaultManager.makeEncryptedFileSecretBackend({
            filePath: vaultFile,
            masterKeyHex,
          });
          yield* fileBackend.putSecret("proj:tok:v1", plaintext);
          const rawDisk = NodeFS.readFileSync(vaultFile, "utf8");
          assert.isFalse(rawDisk.includes(plaintext));
          const readBack = yield* fileBackend.getSecret("proj:tok:v1");
          assert.strictEqual(readBack._tag, "Some");
          if (readBack._tag === "Some") {
            assert.strictEqual(readBack.value, plaintext);
          }
          yield* fileBackend.deleteSecret("proj:tok:v1");
          const afterDelete = yield* fileBackend.getSecret("proj:tok:v1");
          assert.strictEqual(afterDelete._tag, "None");

          // OS keychain adapter backend
          const kcMap = new Map<string, string>();
          const kcBackend = CredentialVaultManager.makeOsKeychainSecretBackend({
            adapter: {
              getPassword: async (svc, acc) => kcMap.get(`${svc}:${acc}`) ?? null,
              setPassword: async (svc, acc, val) => {
                kcMap.set(`${svc}:${acc}`, val);
              },
              deletePassword: async (svc, acc) => kcMap.delete(`${svc}:${acc}`),
            },
          });
          yield* kcBackend.putSecret("k1", "kc-secret");
          const kcVal = yield* kcBackend.getSecret("k1");
          assert.strictEqual(kcVal._tag, "Some");
          yield* kcBackend.deleteSecret("k1");
          assert.strictEqual((yield* kcBackend.getSecret("k1"))._tag, "None");

          // Operator env backend
          const envBackend = CredentialVaultManager.makeOperatorEnvSecretBackend({
            getEnv: () => ({
              FACTORY_SECRET_PROJ_A_API_V1: "env-provided-secret",
            }),
          });
          const envVal = yield* envBackend.getSecret("proj-a:api:v1");
          assert.strictEqual(envVal._tag, "Some");
          if (envVal._tag === "Some") {
            assert.strictEqual(envVal.value, "env-provided-secret");
          }
          yield* envBackend.putSecret("override-key", "override-val");
          const ovVal = yield* envBackend.getSecret("override-key");
          assert.strictEqual(ovVal._tag, "Some");
          yield* envBackend.deleteSecret("override-key");
          assert.strictEqual((yield* envBackend.getSecret("override-key"))._tag, "None");
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "S3-03, S3-07, S3-20, S3-28: resolves requestId->projectId fail-closed, survives restart with durable vault, handles concurrent rotations & full grace-period revoke, and uses HMAC fingerprints",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-vault-s3-test-"));
      const dbPath = NodePath.join(tmpDir, "vault.sqlite");

      const runTest = Effect.gen(function* () {
        const roles = makeFakeProjectRoleStore();
        const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
        const boundReq = FactoryRequestId.make("req-bound-proj-a");
        const unboundReq = FactoryRequestId.make("req-unbound-fail-closed");
        yield* roles.service.bindRequestProject(boundReq, PROJ_A);

        const sqlite1 = NodeSqliteClient.layer({ filename: dbPath });
        const vault1 = CredentialVaultManager.layerWith({
          stateDir: tmpDir,
          requireDurableBackend: true,
        }).pipe(Layer.provide(Layer.mergeAll(sqlite1, rolesLayer)));

        // Boot 1: rotate with grace, test concurrent rotations, verify HMAC fingerprint & requestId resolution
        const { v1Id, v2Secret } = yield* Effect.gen(function* () {
          yield* runOrgPolicyMigrations();
          const manager = yield* CredentialVaultManager.CredentialVaultManager;

          // S3-03: Unbound requestId with omitted projectId MUST fail closed!
          const unboundCheck = yield* manager.assertNotRevokedForEffect({
            requestId: unboundReq,
            effectType: "coordinator.registerAttempt",
          });
          assert.isFalse(unboundCheck.allowed);

          // S3-20: Concurrent rotations allocate distinct versions and never delete winner's secret
          const [rotA, rotB] = yield* Effect.all(
            [
              manager.rotate({
                projectId: PROJ_A,
                secretName: "DEPLOY_KEY",
                secretValue: "secret-race-1",
                gracePeriodMs: 60_000,
                actorId: OP_A,
              }),
              manager.rotate({
                projectId: PROJ_A,
                secretName: "DEPLOY_KEY",
                secretValue: "secret-race-2",
                gracePeriodMs: 60_000,
                actorId: OP_A,
              }),
            ],
            { concurrency: "unbounded" },
          );
          assert.notStrictEqual(rotA.credential.version, rotB.credential.version);
          const resolvedWinner = yield* manager.resolveActiveSecret(PROJ_A, "DEPLOY_KEY");
          assert.isTrue(
            resolvedWinner.secretValue === "secret-race-1" ||
              resolvedWinner.secretValue === "secret-race-2",
          );

          // S3-28: Fingerprint MUST be keyed HMAC, not unsalted sha256Hex
          const unsalted = NodeCrypto.createHash("sha256")
            .update(resolvedWinner.secretValue)
            .digest("hex");
          const winnerCred =
            rotA.credential.version > rotB.credential.version ? rotA.credential : rotB.credential;
          const earlierCred =
            rotA.credential.version < rotB.credential.version ? rotA.credential : rotB.credential;
          assert.notStrictEqual(winnerCred.fingerprintSha256, unsalted);

          // Bound requestId with active secret succeeds even when projectId is omitted
          const boundAllowed = yield* manager.assertNotRevokedForEffect({
            requestId: boundReq,
            effectType: "coordinator.registerAttempt",
          });
          assert.isTrue(boundAllowed.allowed);

          return { v1Id: earlierCred.credentialId, v2Secret: resolvedWinner.secretValue };
        }).pipe(Effect.provide(Layer.mergeAll(sqlite1, rolesLayer, vault1)));

        // Boot 2 (simulated restart with fresh SQLite connection & fresh vault manager):
        const sqlite2 = NodeSqliteClient.layer({ filename: dbPath });
        const vault2 = CredentialVaultManager.layerWith({
          stateDir: tmpDir,
          requireDurableBackend: true,
        }).pipe(Layer.provide(Layer.mergeAll(sqlite2, rolesLayer)));

        yield* Effect.gen(function* () {
          const manager = yield* CredentialVaultManager.CredentialVaultManager;

          // S3-07: Secret persisted in EncryptedFileSecretBackend survives restart!
          const afterRestart = yield* manager.resolveActiveSecret(PROJ_A, "DEPLOY_KEY");
          assert.strictEqual(afterRestart.secretValue, v2Secret);
          assert.deepStrictEqual(yield* manager.verifyActiveCredentialsMaterial(), []);

          // S3-20: Revoke by name revokes ALL non-revoked versions including earlier rotated_grace v1!
          yield* manager.revoke({
            projectId: PROJ_A,
            secretName: "DEPLOY_KEY",
            reason: "full compromise",
            actorId: OP_A,
          });

          const v1Check = yield* manager.assertNotRevokedForEffect({
            requestId: boundReq,
            effectType: "outbound.effect",
            credentialId: v1Id,
          });
          assert.isFalse(v1Check.allowed);

          // S3-03: Bound requestId without projectId is now blocked because project's secret was revoked!
          const boundRevoked = yield* manager.assertNotRevokedForEffect({
            requestId: boundReq,
            effectType: "coordinator.registerAttempt",
          });
          assert.isFalse(boundRevoked.allowed);
        }).pipe(Effect.provide(Layer.mergeAll(sqlite2, rolesLayer, vault2)));

        // S3-07: Reference resolver supports env:, file:, vault: and rejects raw secrets
        const secretFilePath = NodePath.join(tmpDir, "token.txt");
        NodeFS.writeFileSync(secretFilePath, "file-token-123\n", "utf8");
        assert.strictEqual(
          yield* CredentialVaultManager.resolveSecretMaterialRef("env:MY_SECRET", {
            env: { MY_SECRET: "env-token-456" },
          }),
          "env-token-456",
        );
        assert.strictEqual(
          yield* CredentialVaultManager.resolveSecretMaterialRef(`file:${secretFilePath}`),
          "file-token-123",
        );
        assert.strictEqual(
          yield* CredentialVaultManager.resolveSecretMaterialRef("vault:prod/key", {
            vaultLookup: (key) =>
              Effect.succeed(key === "prod/key" ? Option.some("vault-token-789") : Option.none()),
          }),
          "vault-token-789",
        );
        const rawExit = yield* Effect.exit(
          CredentialVaultManager.resolveSecretMaterialRef("raw-plaintext-secret"),
        );
        assert.isTrue(Exit.isFailure(rawExit));
      });

      return Effect.ensuring(
        runTest,
        Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      );
    },
  );
});
