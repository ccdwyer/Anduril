// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import { CommandId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { ArtifactId, CriterionId, type ArtifactBinding } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../../config.ts";
import { ArtifactStorePort } from "./ArtifactStorePort.ts";
import { SnapshotStorePort } from "../snapshots/SnapshotStorePort.ts";
import { LeaseFenceVerifierPort } from "../../fleet/leases/LeaseFenceVerifierPort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { makeFakeBlobStorageBackendPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { BlobStorageBackendPort } from "../../ops/storage/BlobStorageBackendPort.ts";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { runFactoryEvidenceMigrations } from "../EvidenceMigrations.ts";
import { runFactorySnapshotMigrations } from "../snapshots/SnapshotMigrations.ts";
import * as SnapshotStore from "../snapshots/SnapshotStore.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:art-store");
const RUN_ID = FactoryRunId.make("run:1");
const STEP_A = FactoryStepId.make("step:a");
const STEP_B = FactoryStepId.make("step:b");
const ATTEMPT_ID = FactoryAttemptId.make("att:1");
const OWNER = SteeringAuthorId.make("environment-owner");
const OUTSIDER = SteeringAuthorId.make("outsider");
const REV_1 = FactoryIntentRevision.make(1);

const testLayer = ArtifactStore.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-art-store-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

const makeBinding = (
  bytes: Uint8Array,
  overrides: Partial<ArtifactBinding> = {},
): ArtifactBinding => ({
  buildId: TrimmedNonEmptyString.make("build-1"),
  headRevision: TrimmedNonEmptyString.make("abcdef123456"),
  attemptId: ATTEMPT_ID,
  criterionId: CriterionId.make("crit:1"),
  toolCallId: TrimmedNonEmptyString.make("tool-1"),
  contentSha256: sha256(bytes),
  intentRevision: REV_1,
  viewers: [OWNER],
  ...overrides,
});

it.effect("withholds proof when the worker lease expires during upload", () =>
  Effect.gen(function* () {
    const store = yield* ArtifactStorePort;
    const backend = makeFakeBlobStorageBackendPort().service;
    const bytes = new TextEncoder().encode("late observation");
    let active = true;
    const recorded = yield* store
      .record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "console_log",
        mimeType: "text/plain",
        binding: makeBinding(bytes),
        bytes,
      })
      .pipe(
        Effect.provideService(LeaseFenceVerifierPort, {
          verifyLeaseForEffect: () => Effect.succeed({ valid: true }),
          verifyWorkerAccessForArtifact: () => Effect.succeed({ valid: active }),
        }),
        Effect.provideService(BlobStorageBackendPort, {
          ...backend,
          putBlob: (key, data) =>
            backend.putBlob(key, data).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  active = false;
                }),
              ),
            ),
        }),
        Effect.result,
      );
    assert.isFalse(active);
    assert.strictEqual(recorded._tag === "Failure" && recorded.failure.reason, "not_permitted");
    assert.deepStrictEqual(yield* store.listByRequest(REQUEST_ID, OWNER), []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["invalidate", "delete"] as const)(
  "rechecks a proof record after blob storage returns during %s",
  (change) =>
    Effect.gen(function* () {
      const store = yield* ArtifactStorePort;
      const backend = makeFakeBlobStorageBackendPort().service;
      const bytes = new TextEncoder().encode("proof in transit");
      const { artifactId } = yield* store
        .record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: "screenshot",
          mimeType: "image/png",
          binding: makeBinding(bytes),
          bytes,
        })
        .pipe(Effect.provideService(BlobStorageBackendPort, backend));
      const read = store.readBytes(artifactId, OWNER).pipe(
        Effect.provideService(BlobStorageBackendPort, {
          ...backend,
          getBlob: (key) =>
            backend.getBlob(key).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (change === "delete") {
                    yield* store.deleteArtifact!({ artifactId, actorId: OWNER, reason: "removed" });
                  } else {
                    yield* store.invalidateForSteps({
                      requestId: REQUEST_ID,
                      stepIds: [STEP_A],
                      commandId: CommandId.make("cmd:change"),
                    });
                  }
                }).pipe(Effect.orDie),
              ),
            ),
        }),
      );
      if (change === "delete") {
        assert.strictEqual((yield* Effect.flip(read)).reason, "not_found");
      } else {
        const historical = yield* read;
        assert.isFalse(historical.artifact.valid);
        assert.strictEqual(historical.artifact.invalidatedByCommandId, "cmd:change");
      }
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "stores content-addressed files under stateDir, enforces viewer ACL, and invalidates scoped steps",
  () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStorePort;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const bytesA = new TextEncoder().encode("png-proof-step-a");
      const bytesB = new TextEncoder().encode("png-proof-step-b");
      const artA = yield* store.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: makeBinding(bytesA),
        bytes: bytesA,
      });
      const artB = yield* store.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_B,
        kind: "dom_snapshot",
        mimeType: "text/html",
        binding: makeBinding(bytesB, { criterionId: CriterionId.make("crit:2") }),
        bytes: bytesB,
      });

      // Content-addressed blob exists under <stateDir>/factory/evidence/<sha256>.
      const blobPath = path.join(config.stateDir, "factory", "evidence", sha256(bytesA));
      assert.isTrue(yield* fs.exists(blobPath));

      // Permitted viewer reads metadata and exact bytes.
      const fetched = yield* store.readBytes(artA.artifactId, OWNER);
      assert.strictEqual(fetched.artifact.artifactId, artA.artifactId);
      assert.deepStrictEqual(fetched.bytes, bytesA);

      // Unauthorized viewer is refused on get and readBytes, and sees empty list.
      const deniedGet = yield* Effect.flip(store.get(artA.artifactId, OUTSIDER));
      assert.strictEqual(deniedGet.reason, "not_permitted");
      const deniedRead = yield* Effect.flip(store.readBytes(artA.artifactId, OUTSIDER));
      assert.strictEqual(deniedRead.reason, "not_permitted");
      assert.deepStrictEqual(yield* store.listByRequest(REQUEST_ID, OUTSIDER), []);
      assert.strictEqual((yield* store.listByRequest(REQUEST_ID, OWNER)).length, 2);

      // Scoped invalidation marks step A invalid while step B stays valid.
      const count = yield* store.invalidateForSteps({
        requestId: REQUEST_ID,
        stepIds: [STEP_A],
        commandId: CommandId.make("cmd:steer-a"),
      });
      assert.strictEqual(count, 1);
      const afterA = Option.getOrThrow(yield* store.get(artA.artifactId, OWNER));
      const afterB = Option.getOrThrow(yield* store.get(artB.artifactId, OWNER));
      assert.isFalse(afterA.valid);
      assert.strictEqual(afterA.invalidatedByCommandId, CommandId.make("cmd:steer-a"));
      assert.isTrue(afterB.valid);

      yield* fs.writeFile(blobPath, new Uint8Array(bytesA.byteLength));
      const corrupt = yield* Effect.flip(store.readBytes(artA.artifactId, OWNER));
      assert.strictEqual(corrupt.reason, "sha256_mismatch");
      const retry = yield* store.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: makeBinding(bytesA, { attemptId: FactoryAttemptId.make("att:2") }),
        bytes: bytesA,
      });
      assert.deepStrictEqual((yield* store.readBytes(retry.artifactId, OWNER)).bytes, bytesA);
      assert.isFalse(Option.getOrThrow(yield* store.get(artA.artifactId, OWNER)).valid);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "rejects every missing/empty § 3.7 binding, SHA-256 mismatch, and ambient SnapshotId",
  () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStorePort;
      const bytes = new TextEncoder().encode("verification-bytes");
      const validBinding = makeBinding(bytes);

      const requiredKeys = [
        "buildId",
        "headRevision",
        "attemptId",
        "criterionId",
        "toolCallId",
        "contentSha256",
        "intentRevision",
        "viewers",
      ] as const;

      for (const key of requiredKeys) {
        const broken = { ...validBinding } as Record<string, unknown>;
        broken[key] = key === "viewers" ? [] : key === "intentRevision" ? -1 : "";
        const err = yield* Effect.flip(
          store.record({
            requestId: REQUEST_ID,
            runId: RUN_ID,
            stepId: STEP_A,
            kind: "screenshot",
            mimeType: "image/png",
            binding: broken as unknown as ArtifactBinding,
            bytes,
          }),
        );
        assert.strictEqual(err.reason, "missing_binding", `Expected missing_binding for ${key}`);
      }

      const badShaFormat = yield* Effect.flip(
        store.record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: "screenshot",
          mimeType: "image/png",
          binding: { ...validBinding, contentSha256: "not-hex" },
          bytes,
        }),
      );
      assert.strictEqual(badShaFormat.reason, "invalid_sha256");

      const shaMismatch = yield* Effect.flip(
        store.record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: "screenshot",
          mimeType: "image/png",
          binding: { ...validBinding, contentSha256: "0".repeat(64) },
          bytes,
        }),
      );
      assert.strictEqual(shaMismatch.reason, "sha256_mismatch");

      const ambientRecord = yield* Effect.flip(
        store.record({
          artifactId: ArtifactId.make("snap:123"),
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: "screenshot",
          mimeType: "image/png",
          binding: validBinding,
          bytes,
        }),
      );
      assert.strictEqual(ambientRecord.reason, "ambient_snapshot_forbidden");

      const ambientGet = yield* Effect.flip(store.get(ArtifactId.make("snap:123"), OWNER));
      assert.strictEqual(ambientGet.reason, "ambient_snapshot_forbidden");
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "S1-02 / S1-10 / S1-15: enforces per-kind MIME allowlist, rejects ambient frame SHA-256, and deletes atomically",
  () => {
    const combinedLayer = Layer.mergeAll(ArtifactStore.layer, SnapshotStore.layer).pipe(
      Layer.provideMerge(
        Layer.effectDiscard(
          Effect.all([runFactoryEvidenceMigrations(), runFactorySnapshotMigrations()]),
        ),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-art-sec-" })),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const store = yield* ArtifactStorePort;
      const snapshots = yield* SnapshotStorePort;

      // S1-02: screenshot rejects text/html and image/svg+xml
      const htmlBytes = new TextEncoder().encode("<html><script>alert(1)</script></html>");
      const badHtml = yield* Effect.flip(
        store.record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: "screenshot",
          mimeType: "text/html",
          binding: makeBinding(htmlBytes),
          bytes: htmlBytes,
        }),
      );
      assert.strictEqual(badHtml.reason, "not_permitted");

      const svgBytes = new TextEncoder().encode("<svg onload='alert(1)'/>");
      const badSvg = yield* Effect.flip(
        store.record({
          requestId: REQUEST_ID,
          runId: RUN_ID,
          stepId: STEP_A,
          kind: "screenshot",
          mimeType: "image/svg+xml",
          binding: makeBinding(svgBytes),
          bytes: svgBytes,
        }),
      );
      assert.strictEqual(badSvg.reason, "not_permitted");

      // S1-10: ambient frame bytes rejected even with a non-ambient artifactId prefix
      const ambientFrameBytes = new TextEncoder().encode("ambient-frame-unique-bytes");
      const recordFrame = snapshots.recordFrame({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        projectId: ProjectId.make("proj:sec"),
        trigger: "interaction",
        sourceIdentity: "window:app",
        mimeType: "image/png",
        bytes: ambientFrameBytes,
      });
      const proof = store.record({
        artifactId: ArtifactId.make("art:disguised-ambient"),
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: makeBinding(ambientFrameBytes),
        bytes: ambientFrameBytes,
      });
      const backend = makeFakeBlobStorageBackendPort().service;
      const interrupted = yield* proof.pipe(
        Effect.provideService(BlobStorageBackendPort, {
          ...backend,
          putBlob: (key, data) =>
            backend.putBlob(key, data).pipe(
              Effect.tap(() =>
                recordFrame.pipe(
                  Effect.orDie,
                  Effect.map((result) => assert.strictEqual(result._tag, "Recorded")),
                ),
              ),
            ),
        }),
        Effect.result,
      );
      assert.strictEqual(
        interrupted._tag === "Failure" && interrupted.failure.reason,
        "ambient_snapshot_forbidden",
      );
      assert.deepStrictEqual(yield* store.listByRequest(REQUEST_ID, OWNER), []);
      assert.strictEqual((yield* Effect.flip(proof)).reason, "ambient_snapshot_forbidden");

      // S1-15: interleaved delete + record of identical bytes preserves readable blob
      const sharedBytes = new TextEncoder().encode("shared-proof-bytes-atomic");
      const first = yield* store.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: makeBinding(sharedBytes, { toolCallId: TrimmedNonEmptyString.make("tool-a") }),
        bytes: sharedBytes,
      });
      const [delResult, second] = yield* Effect.all(
        [
          store.deleteArtifact!({
            artifactId: first.artifactId,
            actorId: OWNER,
            reason: "test-race",
          }),
          store.record({
            requestId: REQUEST_ID,
            runId: RUN_ID,
            stepId: STEP_A,
            kind: "screenshot",
            mimeType: "image/png",
            binding: makeBinding(sharedBytes, { toolCallId: TrimmedNonEmptyString.make("tool-b") }),
            bytes: sharedBytes,
          }),
        ],
        { concurrency: "unbounded" },
      );
      assert.isTrue(delResult.deleted);
      const readAfter = yield* store.readBytes(second.artifactId, OWNER);
      assert.deepStrictEqual(readAfter.bytes, sharedBytes);
    }).pipe(Effect.provide(combinedLayer));
  },
);

const MEMBER = SteeringAuthorId.make("member-at-verification");
const LATE_OWNER = SteeringAuthorId.make("owner-granted-later");

const withRoles = (readers: Set<string>) =>
  ArtifactStore.layer.pipe(
    Layer.provideMerge(
      Layer.mock(ProjectRolePort, {
        canAccessRequest: (actorId, requestId, action) =>
          Effect.succeed(
            requestId === REQUEST_ID && action === "read_artifact" && readers.has(actorId),
          ),
      }),
    ),
    Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-art-roles-" })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );

const recordProof = (text: string, viewersFromProjectRoles?: true) =>
  Effect.gen(function* () {
    const store = yield* ArtifactStorePort;
    const bytes = new TextEncoder().encode(text);
    return yield* store.record({
      requestId: REQUEST_ID,
      runId: RUN_ID,
      stepId: STEP_A,
      kind: "dom_snapshot",
      mimeType: "text/html",
      binding: makeBinding(bytes, { viewers: [OWNER, MEMBER] }),
      bytes,
      ...(viewersFromProjectRoles ? { viewersFromProjectRoles } : {}),
    });
  });

const readsOf = (artifactId: ArtifactId, viewer: SteeringAuthorId) =>
  Effect.gen(function* () {
    const store = yield* ArtifactStorePort;
    const get = yield* Effect.result(store.get(artifactId, viewer));
    const read = yield* Effect.result(store.readBytes(artifactId, viewer));
    const listed = yield* store.listByRequest(REQUEST_ID, viewer);
    return [get._tag, read._tag, listed.length] as const;
  });

it.effect(
  "lets current role holders read role-derived evidence and refuses revoked members",
  () => {
    const readers = new Set<string>([OWNER, MEMBER]);
    return Effect.gen(function* () {
      const artifact = yield* recordProof("role-derived", true);
      assert.deepStrictEqual(yield* readsOf(artifact.artifactId, MEMBER), [
        "Success",
        "Success",
        1,
      ]);
      readers.add(LATE_OWNER);
      readers.delete(MEMBER);
      assert.deepStrictEqual(yield* readsOf(artifact.artifactId, LATE_OWNER), [
        "Success",
        "Success",
        1,
      ]);
      assert.deepStrictEqual(yield* readsOf(artifact.artifactId, MEMBER), [
        "Failure",
        "Failure",
        0,
      ]);
    }).pipe(Effect.provide(withRoles(readers)));
  },
);

it.effect("keeps an explicit viewer list as a restriction on top of the current role", () => {
  const readers = new Set<string>([OWNER, MEMBER, LATE_OWNER]);
  return Effect.gen(function* () {
    const artifact = yield* recordProof("explicit list");
    assert.deepStrictEqual(yield* readsOf(artifact.artifactId, LATE_OWNER), [
      "Failure",
      "Failure",
      0,
    ]);
    assert.deepStrictEqual(yield* readsOf(artifact.artifactId, OWNER), ["Success", "Success", 1]);
    readers.delete(OWNER);
    assert.deepStrictEqual(yield* readsOf(artifact.artifactId, OWNER), ["Failure", "Failure", 0]);
  }).pipe(Effect.provide(withRoles(readers)));
});

it.effect("without a role check, never lets anyone read beyond the recorded viewers", () =>
  Effect.gen(function* () {
    const artifact = yield* recordProof("bare layer", true);
    assert.deepStrictEqual(yield* readsOf(artifact.artifactId, LATE_OWNER), [
      "Failure",
      "Failure",
      0,
    ]);
    assert.deepStrictEqual(yield* readsOf(artifact.artifactId, MEMBER), ["Success", "Success", 1]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the production store refuses a recorded viewer who no longer holds a role", () =>
  Effect.gen(function* () {
    const role = yield* recordProof("production role-derived", true);
    const listed = yield* recordProof("production explicit list");
    assert.deepStrictEqual(yield* readsOf(role.artifactId, MEMBER), ["Failure", "Failure", 0]);
    assert.deepStrictEqual(yield* readsOf(listed.artifactId, OWNER), ["Failure", "Failure", 0]);
  }).pipe(
    Effect.provide(
      ArtifactStore.layerWithRoles.pipe(
        Layer.provideMerge(
          Layer.mock(ProjectRolePort, { canAccessRequest: () => Effect.succeed(false) }),
        ),
        Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-art-prod-" })),
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
