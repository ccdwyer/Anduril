// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto/fs/path for bounded scratch directory scanning and SHA-256 hashing.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type {
  CriterionId,
  Sha256Hex,
  VerificationArtifact,
  VerificationArtifactKind,
} from "@t3tools/contracts/factoryEvidence";
import type { WorkerId } from "@t3tools/contracts/factoryFleet";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";

const DEFAULT_MAX_ARTIFACT_FILES = 500;
const DEFAULT_MAX_ARTIFACT_FILE_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_ARTIFACT_TOTAL_BYTES = 100 * 1024 * 1024;
const DEFAULT_STABILITY_WAIT_MS = 10;

export type ArtifactSkipReason =
  | "symlink_escape"
  | "non_regular_file"
  | "file_too_large"
  | "total_bytes_exceeded"
  | "unstable_file"
  | "read_error"
  | "ingest_error";

export interface ArtifactFinalizerSkip {
  readonly relativePath: string;
  readonly reason: ArtifactSkipReason;
  readonly detail: string;
}

export class ArtifactFinalizerError extends Schema.TaggedError<ArtifactFinalizerError>()(
  "ArtifactFinalizerError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "scratch_not_found",
      "required_artifact_failed",
      "ingest_failed",
    ]),
    message: Schema.String,
    missingRequiredPaths: Schema.optional(Schema.Array(Schema.String)),
  },
) {}

export interface FinalizeScratchArtifactsInput {
  readonly scratchDir: string;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly buildId: string;
  readonly headRevision: string;
  readonly criterionId: CriterionId;
  readonly toolCallId: string;
  readonly intentRevision: FactoryIntentRevision;
  readonly viewers: readonly [SteeringAuthorId, ...SteeringAuthorId[]];
  readonly projectId?: ProjectId;
  readonly workerId?: WorkerId;
  readonly leaseFence?: FactoryLeaseFence;
  readonly requiredRelativePaths?: ReadonlyArray<string>;
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly stabilityWaitMs?: number;
  readonly cleanupScratchOnSuccess?: boolean;
  /** Optional test hook executed between stat1 and stat2 to simulate mid-write instability. */
  readonly onBeforeStabilityRecheck?: (relativePath: string) => void;
}

export interface FinalizeScratchArtifactsResult {
  readonly ingested: ReadonlyArray<{
    readonly relativePath: string;
    readonly sha256: Sha256Hex;
    readonly bytes: number;
    readonly artifact: VerificationArtifact;
  }>;
  readonly skips: ReadonlyArray<ArtifactFinalizerSkip>;
  readonly scanTruncated: boolean;
  readonly scratchCleaned: boolean;
}

export class BoundedArtifactFinalizer extends Context.Service<
  BoundedArtifactFinalizer,
  {
    readonly finalizeScratchArtifacts: (
      input: FinalizeScratchArtifactsInput,
    ) => Effect.Effect<FinalizeScratchArtifactsResult, ArtifactFinalizerError>;
  }
>()("t3/factory/execution/BoundedArtifactFinalizer") {}

const compareByteOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const inferArtifactMeta = (
  relativePath: string,
): { readonly kind: VerificationArtifactKind; readonly mimeType: string } => {
  const ext = NodePath.extname(relativePath).toLowerCase();
  switch (ext) {
    case ".png":
      return { kind: "screenshot", mimeType: "image/png" };
    case ".jpg":
    case ".jpeg":
      return { kind: "screenshot", mimeType: "image/jpeg" };
    case ".webp":
      return { kind: "screenshot", mimeType: "image/webp" };
    case ".html":
    case ".htm":
      return { kind: "dom_snapshot", mimeType: "text/html" };
    case ".log":
    case ".txt":
      return { kind: "console_log", mimeType: "text/plain" };
    case ".json":
      return { kind: "other", mimeType: "application/json" };
    case ".har":
      return { kind: "network_trace", mimeType: "application/json" };
    default:
      return { kind: "other", mimeType: "application/octet-stream" };
  }
};

interface EnumeratedEntry {
  readonly relativePath: string;
  readonly absolutePath: string;
}

const enumerateBounded = (
  realRoot: string,
  maxFiles: number,
): {
  readonly entries: ReadonlyArray<EnumeratedEntry>;
  readonly skips: ReadonlyArray<ArtifactFinalizerSkip>;
  readonly scanTruncated: boolean;
} => {
  const entries: Array<EnumeratedEntry> = [];
  const skips: Array<ArtifactFinalizerSkip> = [];
  let scanTruncated = false;

  const walk = (currentDir: string, relPrefix: string) => {
    if (scanTruncated) return;
    const names = NodeFS.readdirSync(currentDir).toSorted(compareByteOrder);
    for (const name of names) {
      if (entries.length >= maxFiles) {
        scanTruncated = true;
        return;
      }
      const childAbs = NodePath.join(currentDir, name);
      const childRel = relPrefix.length === 0 ? name : `${relPrefix}/${name}`;
      let lstat: NodeFS.Stats;
      try {
        lstat = NodeFS.lstatSync(childAbs);
      } catch (err) {
        skips.push({
          relativePath: childRel,
          reason: "read_error",
          detail: `lstat failed: ${String(err)}`,
        });
        continue;
      }

      if (lstat.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = NodeFS.realpathSync(childAbs);
        } catch {
          skips.push({
            relativePath: childRel,
            reason: "symlink_escape",
            detail: "dangling or unreadable symlink",
          });
          continue;
        }
        if (resolved !== realRoot && !resolved.startsWith(`${realRoot}${NodePath.sep}`)) {
          skips.push({
            relativePath: childRel,
            reason: "symlink_escape",
            detail: "symlink target escapes scratchDir",
          });
          continue;
        }
        const targetStat = NodeFS.statSync(resolved);
        if (targetStat.isDirectory()) {
          // Do not follow directory symlinks to prevent cycles
          skips.push({
            relativePath: childRel,
            reason: "symlink_escape",
            detail: "directory symlinks are not traversed",
          });
          continue;
        }
        if (!targetStat.isFile()) {
          skips.push({
            relativePath: childRel,
            reason: "non_regular_file",
            detail: "symlink target is not a regular file",
          });
          continue;
        }
        entries.push({ relativePath: childRel, absolutePath: resolved });
        continue;
      }

      if (lstat.isDirectory()) {
        walk(childAbs, childRel);
        continue;
      }

      if (!lstat.isFile()) {
        skips.push({
          relativePath: childRel,
          reason: "non_regular_file",
          detail: "not a regular file",
        });
        continue;
      }

      entries.push({ relativePath: childRel, absolutePath: childAbs });
    }
  };

  walk(realRoot, "");
  return { entries, skips, scanTruncated };
};

const normalizeRelPath = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\/+/, "");

const make = Effect.gen(function* () {
  const artifactStore = yield* ArtifactStorePort;

  const finalizeScratchArtifacts: BoundedArtifactFinalizer["Service"]["finalizeScratchArtifacts"] =
    Effect.fn("BoundedArtifactFinalizer.finalizeScratchArtifacts")(function* (input) {
      if (input.scratchDir.trim().length === 0) {
        return yield* new ArtifactFinalizerError({
          reason: "invalid_input",
          message: "scratchDir must be non-empty.",
        });
      }

      const requiredSet = new Set(
        (input.requiredRelativePaths ?? []).map(normalizeRelPath).filter((p) => p.length > 0),
      );

      if (!NodeFS.existsSync(input.scratchDir)) {
        if (requiredSet.size > 0) {
          return yield* new ArtifactFinalizerError({
            reason: "required_artifact_failed",
            message: `Scratch directory "${input.scratchDir}" does not exist, missing required artifacts: ${[...requiredSet].join(", ")}`,
            missingRequiredPaths: [...requiredSet],
          });
        }
        return {
          ingested: [],
          skips: [],
          scanTruncated: false,
          scratchCleaned: false,
        };
      }

      const realRoot = yield* Effect.try({
        try: () => NodeFS.realpathSync(NodePath.resolve(input.scratchDir)),
        catch: (cause) =>
          new ArtifactFinalizerError({
            reason: "scratch_not_found",
            message: `Failed resolving scratchDir: ${String(cause)}`,
          }),
      });

      const maxFiles = Math.max(1, input.maxFiles ?? DEFAULT_MAX_ARTIFACT_FILES);
      const maxFileBytes = Math.max(1, input.maxFileBytes ?? DEFAULT_MAX_ARTIFACT_FILE_BYTES);
      const maxTotalBytes = Math.max(1, input.maxTotalBytes ?? DEFAULT_MAX_ARTIFACT_TOTAL_BYTES);
      const stabilityWaitMs = Math.max(0, input.stabilityWaitMs ?? DEFAULT_STABILITY_WAIT_MS);

      const scan = yield* Effect.try({
        try: () => enumerateBounded(realRoot, maxFiles),
        catch: (cause) =>
          new ArtifactFinalizerError({
            reason: "ingest_failed",
            message: `Failed scanning scratchDir: ${String(cause)}`,
          }),
      });

      const skips: Array<ArtifactFinalizerSkip> = [...scan.skips];
      const ingested: Array<{
        readonly relativePath: string;
        readonly sha256: Sha256Hex;
        readonly bytes: number;
        readonly artifact: VerificationArtifact;
      }> = [];
      let totalBytes = 0;

      const safeStatSync = (
        absPath: string,
      ):
        | { readonly ok: true; readonly stat: NodeFS.Stats }
        | { readonly ok: false; readonly err: unknown } => {
        try {
          const stat = NodeFS.lstatSync(absPath);
          if (!stat.isFile() || stat.nlink !== 1 || NodeFS.realpathSync(absPath) !== absPath) {
            return { ok: false, err: "Artifact must be a regular, unshared file inside scratch." };
          }
          return { ok: true, stat };
        } catch (err) {
          return { ok: false, err };
        }
      };

      const safeReadAndStatSync = (
        absPath: string,
        expected: NodeFS.Stats,
      ):
        | { readonly ok: true; readonly bytes: Uint8Array; readonly stat: NodeFS.Stats }
        | { readonly ok: false; readonly err: unknown } => {
        try {
          const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
          const fd = NodeFS.openSync(absPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
          try {
            const opened = NodeFS.fstatSync(fd);
            if (
              !opened.isFile() ||
              opened.dev !== expected.dev ||
              opened.ino !== expected.ino ||
              opened.nlink !== 1 ||
              NodeFS.realpathSync(absPath) !== absPath
            ) {
              return { ok: false, err: "Artifact identity changed before read." };
            }
            // Never allocate or read beyond the size admitted against both budgets.
            const bytes = new Uint8Array(expected.size);
            let offset = 0;
            while (offset < bytes.length) {
              const count = NodeFS.readSync(fd, bytes, offset, bytes.length - offset, offset);
              if (count === 0) break;
              offset += count;
            }
            return { ok: true, bytes: bytes.subarray(0, offset), stat: NodeFS.fstatSync(fd) };
          } finally {
            NodeFS.closeSync(fd);
          }
        } catch (err) {
          return { ok: false, err };
        }
      };

      for (const entry of scan.entries) {
        const stat1Res = safeStatSync(entry.absolutePath);
        if (!stat1Res.ok) {
          skips.push({
            relativePath: entry.relativePath,
            reason: "read_error",
            detail: `stat1 failed: ${String(stat1Res.err)}`,
          });
          continue;
        }
        const stat1 = stat1Res.stat;

        if (stat1.size > maxFileBytes) {
          skips.push({
            relativePath: entry.relativePath,
            reason: "file_too_large",
            detail: `${stat1.size} bytes exceeds maxFileBytes (${maxFileBytes})`,
          });
          continue;
        }
        if (totalBytes + stat1.size > maxTotalBytes) {
          skips.push({
            relativePath: entry.relativePath,
            reason: "total_bytes_exceeded",
            detail: `total bytes would exceed maxTotalBytes (${maxTotalBytes})`,
          });
          continue;
        }

        if (stabilityWaitMs > 0) {
          yield* Effect.sleep(Duration.millis(stabilityWaitMs));
        }
        if (input.onBeforeStabilityRecheck !== undefined) {
          input.onBeforeStabilityRecheck(entry.relativePath);
        }

        const read2Res = safeReadAndStatSync(entry.absolutePath, stat1);
        if (!read2Res.ok) {
          skips.push({
            relativePath: entry.relativePath,
            reason: "read_error",
            detail: `read/stat2 failed: ${String(read2Res.err)}`,
          });
          continue;
        }
        const { bytes, stat: stat2 } = read2Res;

        if (
          stat2.ctimeMs !== stat1.ctimeMs ||
          stat2.size !== stat1.size ||
          stat2.mtimeMs !== stat1.mtimeMs ||
          bytes.byteLength !== stat2.size
        ) {
          skips.push({
            relativePath: entry.relativePath,
            reason: "unstable_file",
            detail: `file size/mtime changed during read (${stat1.size}@${stat1.mtimeMs} -> ${stat2.size}@${stat2.mtimeMs})`,
          });
          continue;
        }

        const contentSha256 = NodeCrypto.createHash("sha256")
          .update(bytes)
          .digest("hex") as Sha256Hex;
        const meta = inferArtifactMeta(entry.relativePath);

        const recordedExit = yield* Effect.exit(
          artifactStore.record({
            requestId: input.requestId,
            runId: input.runId,
            stepId: input.stepId,
            kind: meta.kind,
            mimeType: meta.mimeType,
            bytes,
            binding: {
              buildId: TrimmedNonEmptyString.make(input.buildId),
              headRevision: TrimmedNonEmptyString.make(input.headRevision),
              attemptId: input.attemptId,
              criterionId: input.criterionId,
              toolCallId: TrimmedNonEmptyString.make(input.toolCallId),
              contentSha256,
              intentRevision: input.intentRevision,
              viewers: input.viewers,
            },
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            ...(input.workerId !== undefined ? { workerId: input.workerId } : {}),
            ...(input.leaseFence !== undefined ? { leaseFence: input.leaseFence } : {}),
          }),
        );

        if (recordedExit._tag === "Failure") {
          skips.push({
            relativePath: entry.relativePath,
            reason: "ingest_error",
            detail: String(recordedExit.cause),
          });
          continue;
        }

        totalBytes += bytes.byteLength;
        ingested.push({
          relativePath: entry.relativePath,
          sha256: contentSha256,
          bytes: bytes.byteLength,
          artifact: recordedExit.value,
        });
      }

      // Fail closed if any required evidence file was not ingested (retain scratchDir intact!)
      const ingestedPaths = new Set(ingested.map((item) => normalizeRelPath(item.relativePath)));
      const missingRequired = [...requiredSet].filter((reqPath) => !ingestedPaths.has(reqPath));
      if (missingRequired.length > 0) {
        return yield* new ArtifactFinalizerError({
          reason: "required_artifact_failed",
          message: `Failed to finalize required evidence file(s): ${missingRequired.join(", ")}. Scratch directory retained.`,
          missingRequiredPaths: missingRequired,
        });
      }

      let scratchCleaned = false;
      if (input.cleanupScratchOnSuccess === true && skips.length === 0 && !scan.scanTruncated) {
        yield* Effect.try({
          try: () => {
            NodeFS.rmSync(realRoot, { recursive: true, force: true });
          },
          catch: () => undefined,
        }).pipe(Effect.ignore);
        scratchCleaned = !NodeFS.existsSync(realRoot);
      }

      return {
        ingested,
        skips,
        scanTruncated: scan.scanTruncated,
        scratchCleaned,
      };
    });

  return BoundedArtifactFinalizer.of({
    finalizeScratchArtifacts,
  });
});

export const layer: Layer.Layer<BoundedArtifactFinalizer, never, ArtifactStorePort> = Layer.effect(
  BoundedArtifactFinalizer,
  make,
);
