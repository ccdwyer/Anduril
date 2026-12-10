// @effect-diagnostics-next-line nodeBuiltinImport:off -- Temporary stateDir verification for signing secret persistence.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Resolves signing key path under temp stateDir.
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString, WorkerId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { WorkerRegistryPort } from "../../c1/ports/WorkerRegistryPort.ts";
import { runFleetMigrations } from "./FleetMigrations.ts";
import * as WorkerRegistry from "./WorkerRegistry.ts";

const SIGNING_SECRET = "test-worker-signing-secret-c1-b1";

const makeTestLayer = (now: () => number) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({
    signingSecret: SIGNING_SECRET,
    keyId: "test-key-1",
    now,
  }).pipe(Layer.provide(sqlite));
  return Layer.mergeAll(sqlite, registry);
};

it.effect(
  "enrolls workers with signed tokens, records check-in clock offset, updates labels, and filters listWorkers",
  () => {
    let currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const registry = yield* WorkerRegistryPort;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");

      const mac = yield* registry.enroll({
        workerId: WorkerId.make("mac-runner-01"),
        hostName: "mac-studio-01.local",
        os: "macos",
        labels: { arch: "arm64", pool: "mac-ios" },
        allowedProjectIds: [projectAlpha],
        capabilities: ["os.macos", "ios.simulator", "xcode.build"],
        interactiveSlotsTotal: 2,
        headlessSlotsTotal: 4,
      });

      assert.strictEqual(mac.worker.status, "active");
      assert.strictEqual(mac.worker.os, "macos");
      assert.deepStrictEqual(mac.worker.allowedProjectIds, [projectAlpha]);

      // Verify signed token format & cryptographic HMAC signature.
      const verifiedPayload = WorkerRegistry.verifySignedWorkerTokenSignature(
        mac.enrollmentToken,
        SIGNING_SECRET,
      );
      assert.isNotNull(verifiedPayload);
      assert.strictEqual(verifiedPayload?.wid, mac.worker.workerId);
      assert.strictEqual(verifiedPayload?.cid, mac.credentialId);
      assert.strictEqual(verifiedPayload?.kind, "enrollment");
      assert.isNull(
        WorkerRegistry.verifySignedWorkerTokenSignature(mac.enrollmentToken, "wrong-key"),
      );

      const parsed = WorkerRegistry.parseSignedWorkerToken(mac.enrollmentToken);
      assert.isNotNull(parsed);
      const resigned = WorkerRegistry.signWorkerToken(parsed!.payload, SIGNING_SECRET);
      assert.strictEqual(resigned, mac.enrollmentToken);

      // Duplicate enrollment rejected.
      const dupExit = yield* Effect.exit(
        registry.enroll({
          workerId: mac.worker.workerId,
          hostName: "duplicate",
          os: "macos",
          capabilities: ["os.macos"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 1,
        }),
      );
      assert.isTrue(Exit.isFailure(dupExit));

      // Check-in records clock offset & uncertainty.
      currentMs += 10_000;
      const checkIn = yield* registry.checkIn({
        workerId: mac.worker.workerId,
        bearerToken: mac.enrollmentToken,
        clockOffsetMs: -42.5,
        clockUncertaintyMs: 12,
        healthNote: "healthy",
      });
      assert.strictEqual(checkIn.worker.lastCheckInAtMs, currentMs);
      assert.strictEqual(checkIn.worker.clockOffsetMs, -42.5);
      assert.strictEqual(checkIn.worker.clockUncertaintyMs, 12);
      assert.isFalse(checkIn.wipePending);

      // Tampered token rejected.
      const badTokExit = yield* Effect.exit(
        registry.checkIn({
          workerId: mac.worker.workerId,
          bearerToken: `${mac.enrollmentToken}tampered`,
        }),
      );
      assert.isTrue(Exit.isFailure(badTokExit));

      // Update labels & allowlist.
      const updated = yield* registry.updateLabels({
        workerId: mac.worker.workerId,
        labels: { arch: "arm64", pool: "mac-shared" },
        allowedProjectIds: [projectAlpha, projectBeta],
        capabilities: ["os.macos", "ios.simulator", "xcode.build", "browser.chromium"],
      });
      assert.strictEqual(updated.labels["pool"], TrimmedNonEmptyString.make("mac-shared"));
      assert.deepStrictEqual(updated.allowedProjectIds, [projectAlpha, projectBeta]);

      // Enroll Linux worker unrestricted by project.
      const linux = yield* registry.enroll({
        workerId: WorkerId.make("linux-web-01"),
        hostName: "linux-web-01.internal",
        os: "linux",
        labels: { arch: "x64", pool: "linux-web" },
        capabilities: ["os.linux", "browser.chromium", "node.build"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 6,
      });

      const macOnly = yield* registry.listWorkers({ os: "macos" });
      assert.deepStrictEqual(
        macOnly.map((w) => w.workerId),
        [mac.worker.workerId],
      );

      const betaEligible = yield* registry.listWorkers({ projectId: projectBeta });
      assert.deepStrictEqual(
        betaEligible.map((w) => w.workerId),
        [mac.worker.workerId, linux.worker.workerId],
      );

      const fetched = yield* registry.getWorker(linux.worker.workerId);
      assert.isTrue(Option.isSome(fetched));
      assert.strictEqual(Option.getOrThrow(fetched).hostName, "linux-web-01.internal");
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);

it.effect(
  "draining allows check-ins; revoking immediately blocks check-in, auth, credential minting, and records honest audit + wipe",
  () => {
    let currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const sql = yield* SqlClient.SqlClient;
      const registry = yield* WorkerRegistryPort;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");

      const enrolled = yield* registry.enroll({
        workerId: WorkerId.make("mac-runner-02"),
        hostName: "mac-02.local",
        os: "macos",
        allowedProjectIds: [projectAlpha],
        capabilities: ["os.macos", "ios.simulator"],
        interactiveSlotsTotal: 1,
        headlessSlotsTotal: 2,
      });

      // Short-lived credential works before expiry and fails on disallowed project.
      const disallowedExit = yield* Effect.exit(
        registry.issueShortLivedCredential({
          workerId: enrolled.worker.workerId,
          projectId: projectBeta,
        }),
      );
      assert.isTrue(Exit.isFailure(disallowedExit));

      const cred = yield* registry.issueShortLivedCredential({
        workerId: enrolled.worker.workerId,
        projectId: projectAlpha,
        ttlMs: 30_000,
      });
      const authedWithCred = yield* registry.authenticateWorkerToken(
        enrolled.worker.workerId,
        cred.token,
      );
      assert.strictEqual(authedWithCred.workerId, enrolled.worker.workerId);

      // Draining worker can still check in while active leases finish/checkpoint.
      const drained = yield* registry.drain(enrolled.worker.workerId, "OS update");
      assert.strictEqual(drained.status, "draining");
      currentMs += 5_000;
      const drainedCheckIn = yield* registry.checkIn({
        workerId: enrolled.worker.workerId,
        bearerToken: enrolled.enrollmentToken,
      });
      assert.strictEqual(drainedCheckIn.worker.status, "draining");

      // Expired short-lived credential is rejected.
      currentMs += 35_000;
      const expiredCredExit = yield* Effect.exit(
        registry.authenticateWorkerToken(enrolled.worker.workerId, cred.token),
      );
      assert.isTrue(Exit.isFailure(expiredCredExit));

      // Immediate revocation.
      const revoked = yield* registry.revoke(enrolled.worker.workerId, "Lost host custody");
      assert.strictEqual(revoked.worker.status, "revoked");
      assert.isTrue(revoked.wipeRequested);
      assert.strictEqual(revoked.auditNote, WorkerRegistry.WORKER_REVOCATION_AUDIT_NOTE);
      assert.isTrue(
        revoked.auditNote.toLowerCase().includes("cannot be cryptographically recalled"),
      );

      // Check-in, token auth, credential minting, drain, and label updates all refuse revoked worker.
      const checkInRevoked = yield* registry
        .checkIn({
          workerId: enrolled.worker.workerId,
          bearerToken: enrolled.enrollmentToken,
        })
        .pipe(Effect.flip);
      assert.strictEqual(checkInRevoked.reason, "worker_revoked");

      const authRevoked = yield* registry
        .authenticateWorkerToken(enrolled.worker.workerId, enrolled.enrollmentToken)
        .pipe(Effect.flip);
      assert.strictEqual(authRevoked.reason, "worker_revoked");

      const mintRevoked = yield* registry
        .issueShortLivedCredential({
          workerId: enrolled.worker.workerId,
          projectId: projectAlpha,
        })
        .pipe(Effect.flip);
      assert.strictEqual(mintRevoked.reason, "worker_revoked");

      const drainRevoked = yield* registry.drain(enrolled.worker.workerId).pipe(Effect.flip);
      assert.strictEqual(drainRevoked.reason, "worker_revoked");

      // Record workspace wipe confirmation and inspect SQLite audit row.
      currentMs += 2_000;
      const wipe = yield* registry.recordWorkspaceWipe({
        workerId: enrolled.worker.workerId,
        verifiedClean: true,
        note: "Worktrees and caches erased",
      });
      assert.isTrue(wipe.verifiedClean);
      assert.strictEqual(wipe.wipedAtMs, currentMs);

      const revocationRows = yield* sql<{
        readonly reason: string;
        readonly audit_note: string;
        readonly wipe_confirmed_at_ms: number | null;
        readonly wipe_verified_clean: number | null;
        readonly wipe_note: string | null;
      }>`
        SELECT reason, audit_note, wipe_confirmed_at_ms, wipe_verified_clean, wipe_note
        FROM factory_fleet_revocations
        WHERE worker_id = ${enrolled.worker.workerId}
      `;
      assert.strictEqual(revocationRows.length, 1);
      assert.strictEqual(revocationRows[0]!.reason, "Lost host custody");
      assert.strictEqual(
        revocationRows[0]!.audit_note,
        WorkerRegistry.WORKER_REVOCATION_AUDIT_NOTE,
      );
      assert.strictEqual(revocationRows[0]!.wipe_confirmed_at_ms, currentMs);
      assert.strictEqual(revocationRows[0]!.wipe_verified_clean, 1);
      assert.strictEqual(revocationRows[0]!.wipe_note, "Worktrees and caches erased");
    }).pipe(Effect.provide(makeTestLayer(() => currentMs)));
  },
);

it.effect("default WorkerRegistry.layer persists across SQLite operations", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const enrolled = yield* registry.enroll({
      hostName: "default-layer-host",
      os: "linux",
      capabilities: ["os.linux"],
      interactiveSlotsTotal: 0,
      headlessSlotsTotal: 2,
    });
    const authed = yield* registry.authenticateWorkerToken(
      enrolled.worker.workerId,
      enrolled.enrollmentToken,
    );
    assert.strictEqual(authed.workerId, enrolled.worker.workerId);
  }).pipe(
    Effect.provide(
      (() => {
        const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
        const registry = WorkerRegistry.layer.pipe(Layer.provide(sqlite));
        return Layer.mergeAll(sqlite, registry);
      })(),
    ),
  ),
);

it.effect(
  "R2-S2-10 & R2-S2-01: persists signing secret in stateDir (0600), supports reactivateWorker, rotateWorkerCredential, and revoked-worker confirmWorkspaceWipe",
  () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-worker-signing-"));
    const dbFile = NodePath.join(tmpDir, "fleet.sqlite");
    const makeStateLayer = () => {
      const sqlite = NodeSqliteClient.layer({ filename: dbFile });
      const registry = WorkerRegistry.layerWithAdmin({ stateDir: tmpDir }).pipe(
        Layer.provide(sqlite),
      );
      return Layer.mergeAll(sqlite, registry);
    };

    return Effect.ensuring(
      Effect.gen(function* () {
        // Boot 1: enroll worker without explicit signingSecret -> key file written with mode 0600.
        const enrolled = yield* Effect.gen(function* () {
          yield* runFleetMigrations();
          const registry = yield* WorkerRegistryPort;
          return yield* registry.enroll({
            workerId: WorkerId.make("worker-persist-1"),
            hostName: "persist-1.local",
            os: "linux",
            capabilities: ["os.linux"],
            interactiveSlotsTotal: 1,
            headlessSlotsTotal: 1,
          });
        }).pipe(Effect.provide(makeStateLayer()));

        const keyPath = NodePath.join(tmpDir, WorkerRegistry.WORKER_SIGNING_KEY_FILENAME);
        assert.isTrue(NodeFS.existsSync(keyPath));
        assert.strictEqual(NodeFS.statSync(keyPath).mode & 0o777, 0o600);

        // Boot 2 (simulated server restart): token issued in Boot 1 still authenticates!
        yield* Effect.gen(function* () {
          const registry = yield* WorkerRegistryPort;
          const admin = yield* WorkerRegistry.WorkerRegistryAdmin;

          const authed = yield* registry.authenticateWorkerToken(
            enrolled.worker.workerId,
            enrolled.enrollmentToken,
          );
          assert.strictEqual(authed.workerId, enrolled.worker.workerId);

          // Drain -> reactivateWorker returns worker to active.
          yield* registry.drain(enrolled.worker.workerId, "patch");
          const reactivated = yield* admin.reactivateWorker(enrolled.worker.workerId);
          assert.strictEqual(reactivated.status, "active");

          // rotateWorkerCredential revokes old token and issues working replacement.
          const rotated = yield* admin.rotateWorkerCredential(enrolled.worker.workerId);
          assert.notStrictEqual(rotated.enrollmentToken, enrolled.enrollmentToken);
          const oldErr = yield* registry
            .authenticateWorkerToken(enrolled.worker.workerId, enrolled.enrollmentToken)
            .pipe(Effect.flip);
          assert.strictEqual(oldErr.reason, "invalid_token");
          const newAuthed = yield* registry.authenticateWorkerToken(
            enrolled.worker.workerId,
            rotated.enrollmentToken,
          );
          assert.strictEqual(newAuthed.workerId, enrolled.worker.workerId);

          // Revoke worker -> revoked worker can STILL authenticate confirmWorkspaceWipe with its enrollment token!
          yield* registry.revoke(enrolled.worker.workerId, "decommissioned");
          const wipe = yield* admin.confirmWorkspaceWipe({
            workerId: enrolled.worker.workerId,
            bearerToken: rotated.enrollmentToken,
            verifiedClean: true,
            note: "Confirmed wiped after revocation",
          });
          assert.isTrue(wipe.verifiedClean);
        }).pipe(Effect.provide(makeStateLayer()));
      }),
      Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
    );
  },
);
