// @effect-diagnostics nodeBuiltinImport:off -- End-to-end VACUUM INTO backup & missing/corrupted blob verification tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { BackupId, FactoryRequestId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import {
  makeFakeBlobStorageBackendPort,
  makeFakeReadOnlyRecoveryGuardPort,
} from "../../e/fakes/FakeEPorts.ts";
import { BackupBundleCreator, layer as backupCreatorLayer } from "./BackupBundleCreator.ts";
import { layer as restoreVerifierLayer, RestoreVerifier } from "./RestoreVerifier.ts";

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const makeTempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-e10-test-"));

describe("BackupBundleCreator & RestoreVerifier", () => {
  it.effect(
    "creates atomic VACUUM INTO backup with blobs, fails loudly on missing/corrupted blob, and boots restored coordinator in read_only_recovery",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(makeTempDir),
        (tmpDir) => {
          const sourceBlobs = makeFakeBlobStorageBackendPort();
          const restoreBlobs = makeFakeBlobStorageBackendPort();
          const recoveryGuard = makeFakeReadOnlyRecoveryGuardPort();

          const creatorLayer = backupCreatorLayer.pipe(Layer.provide(sourceBlobs.layer));
          const verifierLayer = restoreVerifierLayer.pipe(
            Layer.provide(Layer.mergeAll(restoreBlobs.layer, recoveryGuard.layer)),
          );
          const testLayer = Layer.mergeAll(creatorLayer, verifierLayer);

          return Effect.gen(function* () {
            const creator = yield* BackupBundleCreator;
            const verifier = yield* RestoreVerifier;

            const srcDbPath = NodePath.join(tmpDir, "source.sqlite");
            const bundleDir = NodePath.join(tmpDir, "bundle");
            const restoredDbPath = NodePath.join(tmpDir, "restored.sqlite");

            const artBytes = new TextEncoder().encode("evidence-artifact-png-bytes");
            const artSha = sha256Hex(artBytes);
            const ckptBytes = new TextEncoder().encode("checkpoint-tar-bytes");
            const ckptSha = sha256Hex(ckptBytes);

            yield* sourceBlobs.service.putBlob(artSha, artBytes);
            yield* sourceBlobs.service.putBlob(ckptSha, ckptBytes);

            // Seed source DB with artifact reference
            const db = new NodeSqlite.DatabaseSync(srcDbPath);
            try {
              db.exec("PRAGMA journal_mode = WAL;");
              db.exec(`
                CREATE TABLE factory_evidence_artifacts (
                  artifact_id TEXT PRIMARY KEY NOT NULL,
                  content_sha256 TEXT NOT NULL
                ) WITHOUT ROWID;
                INSERT INTO factory_evidence_artifacts VALUES ('art-1', '${artSha}');
              `);
            } finally {
              db.close();
            }

            // 1. Create consistent backup bundle
            const created = yield* creator.createBundle({
              dbPath: srcDbPath,
              bundleDir,
              backupId: BackupId.make("bkp-unit-1"),
              extraBlobSha256s: [ckptSha],
              deploymentConfig: { deploymentMode: "team", region: "us-east-1" },
              extraVersionPins: [
                { kind: "runtime", ref: "node", version: "26.13.1", sha256: null },
              ],
              createdAtMs: 10_000,
            });
            assert.strictEqual(created.manifest.blobs.length, 2);
            assert.strictEqual(created.manifest.versionPins.length, 1);

            // 2. Verify clean bundle succeeds
            const verified = yield* verifier.verifyBundle(bundleDir);
            assert.isTrue(verified.valid);
            assert.strictEqual(verified.verifiedBlobCount, 2);
            assert.isTrue(verified.dbIntegrityOk);

            // 3. Missing blob -> fails loudly with missing_blob
            const missingDir = NodePath.join(tmpDir, "bundle-missing-blob");
            NodeFS.cpSync(bundleDir, missingDir, { recursive: true });
            NodeFS.rmSync(NodePath.join(missingDir, "blobs", artSha));
            const missingExit = yield* Effect.exit(verifier.verifyBundle(missingDir));
            assert.isTrue(Exit.isFailure(missingExit));

            // 4. Corrupted blob -> fails loudly with corrupted_blob
            const corruptDir = NodePath.join(tmpDir, "bundle-corrupt-blob");
            NodeFS.cpSync(bundleDir, corruptDir, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(corruptDir, "blobs", ckptSha),
              new Uint8Array([0, 1, 2, 3]),
            );
            const corruptExit = yield* Effect.exit(verifier.verifyBundle(corruptDir));
            assert.isTrue(Exit.isFailure(corruptExit));

            // 5. Clean restore -> restores DB + blobs and enters read_only_recovery
            const reqPending = FactoryRequestId.make("req-post-snap-1");
            const restored = yield* verifier.restoreFromBundle({
              bundleDir,
              targetDbPath: restoredDbPath,
              pendingReconciliationRequestIds: [reqPending],
              enteredAtMs: 20_000,
            });
            assert.strictEqual(restored.restoredBlobCount, 2);
            assert.isTrue(yield* restoreBlobs.service.hasBlob(artSha));
            assert.isTrue(yield* restoreBlobs.service.hasBlob(ckptSha));
            assert.strictEqual(restored.recovery?.mode, "read_only_recovery");
            assert.deepStrictEqual(restored.recovery?.pendingReconciliationRequestIds, [
              reqPending,
            ]);

            // S3-04: Verify the restored SQLite DB file ITSELF has read_only_recovery stamped atomically before rename!
            const checkDb = new NodeSqlite.DatabaseSync(restoredDbPath, { readOnly: true });
            try {
              const state = checkDb
                .prepare(
                  "SELECT mode, restored_from_backup_id FROM factory_restore_recovery_state WHERE singleton_id = 1",
                )
                .get() as { readonly mode: string; readonly restored_from_backup_id: string };
              assert.strictEqual(state.mode, "read_only_recovery");
              assert.strictEqual(state.restored_from_backup_id, "bkp-unit-1");
            } finally {
              checkDb.close();
            }
          }).pipe(Effect.provide(testLayer));
        },
        (tmpDir) => Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      ),
  );

  it.effect(
    "S3-04 & S3-25: discovers non-terminal steering effects into staging DB before rename, fails closed without guard, and rejects tampered manifest digest",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(makeTempDir),
        (tmpDir) => {
          const recoveryGuard = makeFakeReadOnlyRecoveryGuardPort();
          const creatorLayer = backupCreatorLayer;
          const verifierWithGuard = restoreVerifierLayer.pipe(Layer.provide(recoveryGuard.layer));
          const verifierNoGuard = restoreVerifierLayer;

          return Effect.gen(function* () {
            const srcDbPath = NodePath.join(tmpDir, "src-effects.sqlite");
            const bundleDir = NodePath.join(tmpDir, "bundle-effects");
            const restoredDbPath = NodePath.join(tmpDir, "restored-effects.sqlite");

            const db = new NodeSqlite.DatabaseSync(srcDbPath);
            try {
              db.exec("PRAGMA journal_mode = WAL;");
              db.exec(`
                CREATE TABLE factory_steering_effects (
                  effect_key TEXT PRIMARY KEY NOT NULL,
                  request_id TEXT NOT NULL,
                  state TEXT NOT NULL,
                  readback_key TEXT
                ) WITHOUT ROWID;
                INSERT INTO factory_steering_effects VALUES
                  ('eff-non-readback', 'req-uncertain-1', 'claimed', NULL),
                  ('eff-confirmed', 'req-done-1', 'confirmed', NULL);
              `);
            } finally {
              db.close();
            }

            const created = yield* Effect.gen(function* () {
              const creator = yield* BackupBundleCreator;
              return yield* creator.createBundle({
                dbPath: srcDbPath,
                bundleDir,
                backupId: BackupId.make("bkp-effects-1"),
                createdAtMs: 10_000,
              });
            }).pipe(Effect.provide(creatorLayer));

            // Fail closed when ReadOnlyRecoveryGuardPort is absent
            const noGuardExit = yield* Effect.exit(
              Effect.gen(function* () {
                const verifier = yield* RestoreVerifier;
                return yield* verifier.restoreFromBundle({
                  bundleDir,
                  targetDbPath: restoredDbPath,
                });
              }).pipe(Effect.provide(verifierNoGuard)),
            );
            assert.isTrue(Exit.isFailure(noGuardExit));
            assert.isFalse(NodeFS.existsSync(restoredDbPath));

            // Reject bundle if manifest digest does not match off-host pinned digest (S3-25)
            const badPinExit = yield* Effect.exit(
              Effect.gen(function* () {
                const verifier = yield* RestoreVerifier;
                return yield* verifier.verifyBundle(bundleDir, {
                  expectedManifestSha256: "0".repeat(64),
                });
              }).pipe(Effect.provide(verifierWithGuard)),
            );
            assert.isTrue(Exit.isFailure(badPinExit));

            // Restore with guard discovers non-terminal 'eff-non-readback' automatically (without caller listing it)
            const restored = yield* Effect.gen(function* () {
              const verifier = yield* RestoreVerifier;
              return yield* verifier.restoreFromBundle({
                bundleDir,
                targetDbPath: restoredDbPath,
                expectedManifestSha256: created.manifest.manifestSha256,
                enteredAtMs: 30_000,
              });
            }).pipe(Effect.provide(verifierWithGuard));

            assert.strictEqual(restored.recovery?.mode, "read_only_recovery");
            assert.deepStrictEqual(restored.recovery?.pendingReconciliationRequestIds, [
              FactoryRequestId.make("req-uncertain-1"),
            ]);

            const restoredDb = new NodeSqlite.DatabaseSync(restoredDbPath, { readOnly: true });
            try {
              const queueRows = restoredDb
                .prepare(
                  "SELECT request_id, effect_key, readback_capable, status FROM factory_restore_reconciliation_queue",
                )
                .all() as unknown as ReadonlyArray<{
                readonly request_id: string;
                readonly effect_key: string;
                readonly readback_capable: number;
                readonly status: string;
              }>;
              assert.deepStrictEqual(queueRows, [
                {
                  request_id: "req-uncertain-1",
                  effect_key: "eff-non-readback",
                  readback_capable: 0,
                  status: "pending",
                },
              ]);
            } finally {
              restoredDb.close();
            }
          });
        },
        (tmpDir) => Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      ),
  );
});
