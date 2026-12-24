// oxlint-disable-next-line effecttsgo/node-builtin-import -- Temporary stateDir verification for signing secret persistence.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves signing key path under temp stateDir.
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeC1Layer } from "../fakes/FakeFleetPorts.ts";
import { WorkerRegistryPort } from "./WorkerRegistryPort.ts";
import { makeWorkerAgent } from "../worker/WorkerAgent.ts";
import { runFleetMigrations } from "./FleetMigrations.ts";
import * as WorkerRegistry from "./WorkerRegistry.ts";

const SIGNING_SECRET = "test-worker-signing-secret-c1-b1";
const decodeWorkerId = Schema.decodeEffect(WorkerId);

const makeTestLayer = (now: () => number) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const registry = WorkerRegistry.layerWith({
    signingSecret: SIGNING_SECRET,
    keyId: "test-key-1",
    now,
  }).pipe(Layer.provide(sqlite));
  return Layer.mergeAll(sqlite, registry);
};

it.effect("only exchanges a project setup code once, even with simultaneous workers", () => {
  let now = 1_000;
  return Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const admin = WorkerRegistry.getWorkerRegistryAdmin(registry);
    assert.isNotNull(admin);
    const projectId = ProjectId.make("alpha");
    const other = ProjectId.make("beta");
    const create = (projects = [projectId]) =>
      registry.enroll({
        oneTimeSetup: true,
        hostName: "runner",
        os: "macos",
        labels: { dispatch: "distributed" },
        capabilities: ["os.macos", "node.build"],
        headlessSlotsTotal: 1,
        interactiveSlotsTotal: 0,
        allowedProjectIds: projects,
      });
    const setup = yield* create();
    const { workerId } = setup.worker;
    assert.isTrue(
      yield* Effect.isFailure(registry.checkIn({ workerId, bearerToken: setup.enrollmentToken })),
    );
    assert.strictEqual(setup.setupExpiresAtMs, now + 300_000);
    const listedSetup = registry
      .listWorkers({ projectId })
      .pipe(Effect.map((workers) => workers.find((worker) => worker.workerId === workerId)?.setup));
    assert.deepStrictEqual(yield* listedSetup, {
      expiresAtMs: setup.setupExpiresAtMs,
      used: false,
    });
    assert.strictEqual((yield* Effect.flip(create([projectId, other]))).reason, "invalid_input");
    const redeem = (id = workerId, project = projectId, code = setup.enrollmentToken) =>
      admin.exchangeSetupCode(id, project, code);
    assert.strictEqual((yield* Effect.flip(redeem(workerId, other))).reason, "invalid_token");
    const second = yield* create();
    assert.strictEqual(
      (yield* Effect.flip(redeem(second.worker.workerId))).reason,
      "invalid_token",
    );
    const attempts = yield* Effect.all([Effect.exit(redeem()), Effect.exit(redeem())], {
      concurrency: 2,
    });
    const successes = attempts.filter(Exit.isSuccess);
    assert.strictEqual(successes.length, 1);
    assert.deepStrictEqual(yield* listedSetup, { expiresAtMs: setup.setupExpiresAtMs, used: true });
    assert.strictEqual((yield* Effect.flip(redeem())).reason, "invalid_token");
    assert.isDefined(successes[0]);
    const connected = yield* registry.checkIn({
      workerId,
      bearerToken: successes[0].value.enrollmentToken,
    });
    assert.strictEqual(connected.worker.workerId, workerId);
    assert.isUndefined(yield* listedSetup);
    const revoked = yield* create();
    yield* registry.revoke(revoked.worker.workerId, "retired");
    assert.isTrue(
      yield* Effect.isFailure(redeem(revoked.worker.workerId, projectId, revoked.enrollmentToken)),
    );
    const beforeApproval = yield* create();
    yield* redeem(beforeApproval.worker.workerId, projectId, beforeApproval.enrollmentToken);
    yield* registry.revoke(beforeApproval.worker.workerId, "removed before first check-in");
    const history = yield* registry.listWorkers({ projectId, status: "revoked" });
    const cancelled = history.find((entry) => entry.workerId === revoked.worker.workerId);
    assert.isUndefined(cancelled?.setup);
    assert.isTrue(cancelled?.workspaceWipe?.setupCancelled);
    assert.isNull(cancelled?.workspaceWipe?.verifiedClean);
    const issued = history.find((entry) => entry.workerId === beforeApproval.worker.workerId);
    assert.isUndefined(issued?.workspaceWipe?.setupCancelled);
    assert.isNull(issued?.workspaceWipe?.verifiedClean);
    now += 300_000;
    assert.strictEqual(
      (yield* Effect.flip(redeem(second.worker.workerId, projectId, second.enrollmentToken)))
        .reason,
      "invalid_token",
    );
  }).pipe(Effect.provide(makeTestLayer(() => now)));
});

it.effect("reissues an unused setup code, refusing the old one, until the worker is set up", () => {
  let now = 1_000;
  return Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const admin = WorkerRegistry.getWorkerRegistryAdmin(registry);
    assert.isNotNull(admin);
    const projectId = ProjectId.make("alpha");
    const create = registry.enroll({
      oneTimeSetup: true,
      hostName: "runner",
      os: "macos",
      labels: { dispatch: "distributed" },
      capabilities: ["os.macos", "node.build"],
      headlessSlotsTotal: 1,
      interactiveSlotsTotal: 0,
      allowedProjectIds: [projectId],
    });
    const setup = yield* create;
    const { workerId } = setup.worker;
    now += 400_000;
    const fresh = yield* admin.reissueSetupCode(workerId);
    assert.notStrictEqual(fresh.enrollmentToken, setup.enrollmentToken);
    assert.strictEqual(fresh.setupExpiresAtMs, now + 300_000);
    const listed = yield* registry.listWorkers({ projectId });
    assert.lengthOf(listed, 1);
    assert.deepStrictEqual(listed[0]?.setup, { expiresAtMs: now + 300_000, used: false });
    const redeem = (code: string) => admin.exchangeSetupCode(workerId, projectId, code);
    assert.strictEqual((yield* Effect.flip(redeem(setup.enrollmentToken))).reason, "invalid_token");
    const exchanged = yield* redeem(fresh.enrollmentToken);
    // Once the code is spent the worker holds a credential, so a new code would be a second one.
    assert.strictEqual(
      (yield* Effect.flip(admin.reissueSetupCode(workerId))).reason,
      "invalid_input",
    );
    yield* registry.checkIn({ workerId, bearerToken: exchanged.enrollmentToken });
    assert.strictEqual(
      (yield* Effect.flip(admin.reissueSetupCode(workerId))).reason,
      "invalid_input",
    );
    const removed = yield* create;
    yield* registry.revoke(removed.worker.workerId, "retired");
    assert.strictEqual(
      (yield* Effect.flip(admin.reissueSetupCode(removed.worker.workerId))).reason,
      "invalid_input",
    );
  }).pipe(Effect.provide(makeTestLayer(() => now)));
});

it.effect("keeps a set-up worker connected past 30 days while it keeps checking in", () => {
  const day = 24 * 60 * 60 * 1_000;
  let now = 1_000;
  return Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const admin = WorkerRegistry.getWorkerRegistryAdmin(registry);
    assert.isNotNull(admin);
    const projectId = ProjectId.make("alpha");
    const setup = yield* registry.enroll({
      oneTimeSetup: true,
      hostName: "runner",
      os: "macos",
      labels: { dispatch: "distributed" },
      capabilities: ["os.macos", "node.build"],
      headlessSlotsTotal: 1,
      interactiveSlotsTotal: 0,
      allowedProjectIds: [projectId],
    });
    const { workerId } = setup.worker;
    const { enrollmentToken: bearerToken } = yield* admin.exchangeSetupCode(
      workerId,
      projectId,
      setup.enrollmentToken,
    );
    for (let elapsed = 0; elapsed < 4; elapsed++) {
      now += 29 * day;
      yield* registry.checkIn({ workerId, bearerToken });
    }
    now += 31 * day;
    assert.strictEqual(
      (yield* Effect.flip(registry.checkIn({ workerId, bearerToken }))).reason,
      "invalid_token",
    );
  }).pipe(Effect.provide(makeTestLayer(() => now)));
});

it.effect("does not issue a credential for a worker ID that changes in SQLite", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const enroll = (id: string) =>
      decodeWorkerId(id).pipe(
        Effect.flatMap((workerId) =>
          registry.enroll({
            workerId,
            hostName: "runner",
            os: "linux",
            capabilities: ["os.linux"],
            headlessSlotsTotal: 1,
            interactiveSlotsTotal: 0,
          }),
        ),
      );
    const rejected = yield* Effect.isFailure(enroll("worker-\ud800"));
    assert.deepStrictEqual(
      (yield* registry.listWorkers({})).map((worker) => worker.workerId),
      [],
    );
    assert.isTrue(rejected);
    assert.strictEqual((yield* enroll("worker-\ufffd")).worker.workerId, "worker-\ufffd");
    assert.strictEqual((yield* enroll("worker-🚀")).worker.workerId, "worker-🚀");
  }).pipe(Effect.provide(makeTestLayer(() => 1_000))),
);

it.effect("only issues distributed credentials for IDs usable by the worker CLI", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const enroll = (id: string, distributed = true) =>
      registry.enroll({
        workerId: WorkerId.make(id),
        hostName: "runner",
        os: "linux",
        capabilities: ["os.linux"],
        headlessSlotsTotal: 1,
        interactiveSlotsTotal: 0,
        allowedProjectIds: [ProjectId.make("alpha")],
        ...(distributed ? { labels: { dispatch: "distributed" } } : {}),
      });
    for (const id of [".", "..", "a/b", "a\\b", "a b", "a\u0007b", "a".repeat(513)]) {
      assert.strictEqual((yield* Effect.flip(enroll(id))).reason, "invalid_input");
    }
    assert.deepStrictEqual(yield* registry.listWorkers({}), []);
    assert.strictEqual((yield* enroll("a b", false)).worker.workerId, "a b");
    const valid = "worker:" + "a".repeat(505);
    assert.strictEqual((yield* enroll(valid)).worker.workerId, valid);
  }).pipe(Effect.provide(makeTestLayer(() => 1_000))),
);

it.effect("restores the original simulator capability after enrolling during contention", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const agent = yield* makeWorkerAgent({ now: () => 1_000 }).pipe(
      Effect.provideService(WorkerRegistryPort, registry),
      Effect.provide(makeFakeC1Layer().layer),
    );
    yield* agent.reportHealthSignal("simulator_contention");
    yield* agent.enroll({
      hostName: "sim.local",
      os: "macos",
      capabilities: ["os.macos", "ios.simulator"],
      interactiveSlotsTotal: 1,
      headlessSlotsTotal: 0,
    });
    assert.deepStrictEqual((yield* agent.checkIn()).checkIn?.worker.blockedPools, ["interactive"]);
    yield* agent.reportHealthSignal("healthy");
    const recovered = (yield* agent.checkIn()).checkIn?.worker;
    assert.isDefined(recovered);
    assert.isUndefined(recovered.blockedPools);
    assert.include(recovered.capabilities, "ios.simulator");
  }).pipe(Effect.provide(makeTestLayer(() => 1_000))),
);

it.effect("requires one stable project for fallback worker enrollment and label edits", () =>
  Effect.gen(function* () {
    yield* runFleetMigrations();
    const registry = yield* WorkerRegistryPort;
    const alpha = ProjectId.make("alpha");
    const beta = ProjectId.make("beta");
    const input = {
      workerId: WorkerId.make("pinned"),
      hostName: "pinned.local",
      os: "linux",
      capabilities: ["os.linux"],
      isolationMode: "one_worker_per_project",
      headlessSlotsTotal: 1,
      interactiveSlotsTotal: 0,
    } as const;
    const rejected = [];
    for (const allowedProjectIds of [null, [], [alpha, beta]]) {
      rejected.push(
        yield* Effect.isFailure(
          registry.enroll({
            ...input,
            workerId: WorkerId.make(`pin-${rejected.length}`),
            allowedProjectIds,
          }),
        ),
      );
    }
    const { worker } = yield* registry.enroll({ ...input, allowedProjectIds: [alpha] });
    for (const allowedProjectIds of [null, [beta], [alpha, beta]]) {
      rejected.push(
        yield* Effect.isFailure(
          registry.updateLabels({
            workerId: worker.workerId,
            labels: {},
            allowedProjectIds,
          }),
        ),
      );
    }
    assert.deepStrictEqual(rejected, [true, true, true, true, true, true]);
    const updated = yield* registry.updateLabels({
      workerId: worker.workerId,
      labels: { rack: "a" },
    });
    assert.deepStrictEqual(updated.allowedProjectIds, [alpha]);
  }).pipe(Effect.provide(makeTestLayer(() => 1_000))),
);

it.effect(
  "enrolls workers with signed tokens, records check-in clock offset, updates labels, and filters listWorkers",
  () => {
    let currentMs = 1_700_000_000_000;
    return Effect.gen(function* () {
      yield* runFleetMigrations();
      const registry = yield* WorkerRegistryPort;

      const projectAlpha = ProjectId.make("project-alpha");
      const projectBeta = ProjectId.make("project-beta");

      const invalid = yield* registry
        .enroll({
          hostName: "linux-test",
          os: "linux",
          capabilities: ["os.linux", "ios.simulator"],
          interactiveSlotsTotal: 1,
          headlessSlotsTotal: 0,
        })
        .pipe(Effect.flip);
      assert.strictEqual(invalid.reason, "invalid_input");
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

      const mismatch = yield* registry
        .updateLabels({
          workerId: mac.worker.workerId,
          labels: {},
          capabilities: ["os.windows"],
        })
        .pipe(Effect.flip);
      assert.strictEqual(mismatch.reason, "invalid_input");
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

      // Scheduler ownership is fixed at enrollment, even between check-ins.
      assert.isTrue(
        yield* Effect.isFailure(
          registry.updateLabels({
            workerId: mac.worker.workerId,
            labels: { dispatch: "distributed" },
          }),
        ),
      );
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
      yield* sql`UPDATE factory_fleet_workers SET status='offline' WHERE worker_id=${enrolled.worker.workerId}`;
      const offlineDrain = yield* Effect.flip(
        registry.drain(enrolled.worker.workerId, "stale operator view"),
      );
      assert.strictEqual(offlineDrain.reason, "invalid_input");
      yield* sql`UPDATE factory_fleet_workers SET status='active' WHERE worker_id=${enrolled.worker.workerId}`;
      const drained = yield* registry.drain(enrolled.worker.workerId, "OS update");
      assert.strictEqual(drained.status, "draining");
      currentMs += 5_000;
      const drainedCheckIn = yield* registry.checkIn({
        workerId: enrolled.worker.workerId,
        bearerToken: enrolled.enrollmentToken,
      });
      assert.strictEqual(drainedCheckIn.worker.status, "draining");

      const locked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const pending = yield* Effect.forkChild(
        Effect.exit(registry.authenticateWorkerToken(enrolled.worker.workerId, cred.token)),
        { startImmediately: true },
      );
      currentMs += 35_000;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(pending)));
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

      const repeat = yield* registry
        .revoke(enrolled.worker.workerId, "replacement")
        .pipe(Effect.flip);
      assert.strictEqual(repeat.reason, "worker_revoked");

      const listedWipe = registry
        .listWorkers({ status: "revoked" })
        .pipe(Effect.map(([worker]) => worker?.workspaceWipe));
      const requestedAtMs = currentMs;
      assert.deepStrictEqual(yield* listedWipe, { requestedAtMs, verifiedClean: null });
      yield* registry.recordWorkspaceWipe({
        workerId: enrolled.worker.workerId,
        verifiedClean: false,
        note: "private",
      });
      assert.deepStrictEqual(yield* listedWipe, { requestedAtMs, verifiedClean: false });

      // Record workspace wipe confirmation and inspect SQLite audit row.
      currentMs += 2_000;
      const wipe = yield* registry.recordWorkspaceWipe({
        workerId: enrolled.worker.workerId,
        verifiedClean: true,
        note: "Worktrees and caches erased",
      });
      assert.isTrue(wipe.verifiedClean);
      assert.strictEqual(wipe.wipedAtMs, currentMs);
      assert.deepStrictEqual(yield* listedWipe, { requestedAtMs, verifiedClean: true });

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
          const stale = yield* admin
            .confirmWorkspaceWipe({
              workerId: enrolled.worker.workerId,
              bearerToken: enrolled.enrollmentToken,
              verifiedClean: true,
            })
            .pipe(Effect.flip);
          assert.strictEqual(stale.reason, "invalid_token");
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
