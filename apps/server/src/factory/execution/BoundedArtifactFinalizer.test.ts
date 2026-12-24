// oxlint-disable effecttsgo/node-builtin-import -- Test creates real scratch directories for artifact finalization checks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  ArtifactId,
  CriterionId,
  type VerificationArtifact,
} from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  ArtifactStorePort,
  type RecordArtifactInput,
} from "../evidence/artifacts/ArtifactStorePort.ts";
import * as BoundedArtifactFinalizer from "./BoundedArtifactFinalizer.ts";

const makeInMemoryArtifactStore = () => {
  const stored = new Map<string, { artifact: VerificationArtifact; bytes: Uint8Array }>();
  let seq = 0;

  const layer = Layer.succeed(
    ArtifactStorePort,
    ArtifactStorePort.of({
      record: (input: RecordArtifactInput) =>
        Effect.sync(() => {
          seq += 1;
          const id = input.artifactId ?? ArtifactId.make(`art-${seq}`);
          const artifact: VerificationArtifact = {
            artifactId: id,
            requestId: input.requestId,
            runId: input.runId,
            stepId: input.stepId,
            store: "verification",
            kind: input.kind,
            mimeType: TrimmedNonEmptyString.make(input.mimeType),
            bytes: input.bytes.byteLength,
            binding: input.binding,
            recordedAtMs: 1_000,
            invalidatedAtMs: null,
            invalidatedByCommandId: null,
            valid: true,
          };
          stored.set(id, { artifact, bytes: input.bytes });
          return artifact;
        }),
      get: (id) => Effect.succeed(Option.fromUndefinedOr(stored.get(id)?.artifact)),
      listByRequest: (reqId) =>
        Effect.succeed(
          [...stored.values()].map((s) => s.artifact).filter((a) => a.requestId === reqId),
        ),
      readBytes: (id) => {
        const hit = stored.get(id);
        return hit ? Effect.succeed(hit) : Effect.die("not found");
      },
      invalidateForSteps: () => Effect.succeed(0),
    }),
  );

  return { layer, stored };
};

describe("BoundedArtifactFinalizer", () => {
  it.live(
    "ingests bounded files with SHA-256, skips escaping symlinks & unstable files, and fails closed on required files",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-art-test-"));
        try {
          const outsideFile = NodePath.join(tempDir, "secret-outside.txt");
          NodeFS.writeFileSync(outsideFile, "secret outside content");

          const scratchDir = NodePath.join(tempDir, "scratch");
          NodeFS.mkdirSync(NodePath.join(scratchDir, "nested"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(scratchDir, "proof.png"),
            Buffer.from([137, 80, 78, 71]),
          );
          NodeFS.writeFileSync(NodePath.join(scratchDir, "nested/console.log"), "all good\n");
          NodeFS.writeFileSync(NodePath.join(scratchDir, "mutating.txt"), "v1");
          NodeFS.linkSync(outsideFile, NodePath.join(scratchDir, "shared.txt"));
          NodeFS.writeFileSync(NodePath.join(scratchDir, "swap.txt"), "secret outside content");
          NodeFS.symlinkSync(outsideFile, NodePath.join(scratchDir, "escape-link.txt"));

          const { layer: storeLayer, stored } = makeInMemoryArtifactStore();
          const finLayer = BoundedArtifactFinalizer.layer.pipe(Layer.provide(storeLayer));

          yield* Effect.gen(function* () {
            const finalizer = yield* BoundedArtifactFinalizer.BoundedArtifactFinalizer;

            // 1. Optional files: skips symlink escape and unstable file, ingests valid ones
            const res = yield* finalizer.finalizeScratchArtifacts({
              scratchDir,
              requestId: FactoryRequestId.make("req-1"),
              runId: FactoryRunId.make("run-1"),
              stepId: FactoryStepId.make("step-verify"),
              attemptId: FactoryAttemptId.make("att-1"),
              buildId: "build-1",
              headRevision: "head-1",
              criterionId: CriterionId.make("crit-1"),
              toolCallId: "tool-1",
              intentRevision: FactoryIntentRevision.make(1),
              viewers: [SteeringAuthorId.make("pm-1")],
              stabilityWaitMs: 0,
              requiredRelativePaths: ["proof.png"],
              onBeforeStabilityRecheck: (relPath) => {
                if (relPath === "swap.txt") {
                  const path = NodePath.join(scratchDir, relPath);
                  NodeFS.unlinkSync(path);
                  NodeFS.symlinkSync(outsideFile, path);
                }
                if (relPath === "mutating.txt") {
                  NodeFS.writeFileSync(
                    NodePath.join(scratchDir, "mutating.txt"),
                    "v2-longer-content",
                  );
                }
              },
            });

            assert.strictEqual(res.ingested.length, 2);
            assert.deepStrictEqual(
              res.ingested.map((i) => i.relativePath),
              ["nested/console.log", "proof.png"],
            );
            assert.strictEqual(res.skips.length, 4);
            assert.isTrue(
              res.skips.some((s) => s.relativePath === "swap.txt" && s.reason === "read_error"),
            );
            assert.isTrue(res.skips.some((s) => s.reason === "symlink_escape"));
            assert.isTrue(res.skips.some((s) => s.reason === "unstable_file"));
            assert.strictEqual(stored.size, 2);

            // 2. Fail closed when a required evidence file is missing or skipped — scratch retained!
            const failExit = yield* Effect.exit(
              finalizer.finalizeScratchArtifacts({
                scratchDir,
                requestId: FactoryRequestId.make("req-1"),
                runId: FactoryRunId.make("run-1"),
                stepId: FactoryStepId.make("step-verify"),
                attemptId: FactoryAttemptId.make("att-1"),
                buildId: "build-1",
                headRevision: "head-1",
                criterionId: CriterionId.make("crit-1"),
                toolCallId: "tool-1",
                intentRevision: FactoryIntentRevision.make(1),
                viewers: [SteeringAuthorId.make("pm-1")],
                stabilityWaitMs: 0,
                requiredRelativePaths: ["proof.png", "escape-link.txt"],
                cleanupScratchOnSuccess: true,
              }),
            );
            assert.isTrue(Exit.isFailure(failExit));
            assert.isTrue(NodeFS.existsSync(scratchDir));
          }).pipe(Effect.provide(Layer.mergeAll(storeLayer, finLayer)));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );
});
