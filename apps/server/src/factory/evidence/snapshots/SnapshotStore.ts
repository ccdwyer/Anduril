// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 content addressing & UUIDs.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  DEFAULT_SNAPSHOT_BOUNDS,
  SnapshotId,
  type AmbientSnapshot,
  type SnapshotPauseReason,
  type SnapshotProjectConfig,
  type SnapshotRunUsage,
  type SnapshotTrigger,
} from "@t3tools/contracts/factorySnapshots";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../../config.ts";
import {
  SnapshotStoreError,
  SnapshotStorePort,
  type RecordSnapshotFrameOutcome,
} from "./SnapshotStorePort.ts";

const DAY_MS = 86_400_000;

const DEFAULT_SENSITIVE_PATTERNS: ReadonlyArray<typeof TrimmedNonEmptyString.Type> = [
  TrimmedNonEmptyString.make("Keychain"),
  TrimmedNonEmptyString.make("1Password"),
  TrimmedNonEmptyString.make("OAuth"),
  TrimmedNonEmptyString.make(".env"),
  TrimmedNonEmptyString.make("login"),
];

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const patternsJsonSchema = Schema.fromJsonString(Schema.Array(TrimmedNonEmptyString));
const encodePatternsJson = Schema.encodeSync(patternsJsonSchema);
const decodePatternsJson = Schema.decodeSync(patternsJsonSchema);
const isSnapshotStoreError = Schema.is(SnapshotStoreError);

interface SnapshotRow {
  readonly snapshot_id: string;
  readonly request_id: string;
  readonly run_id: string;
  readonly project_id: string;
  readonly captured_at_ms: number;
  readonly trigger: SnapshotTrigger;
  readonly source_identity: string;
  readonly frame_sha256: string;
  readonly bytes: number;
  readonly mime_type: string;
  readonly rel_path: string;
  readonly expires_at_ms: number;
}

interface UsageRow {
  readonly run_id: string;
  readonly project_id: string | null;
  readonly frames: number;
  readonly bytes: number;
  readonly last_frame_sha256: string | null;
  readonly paused_reason: SnapshotPauseReason | null;
  readonly updated_at_ms: number;
}

interface ConfigRow {
  readonly project_id: string;
  readonly enabled: number;
  readonly max_frames: number;
  readonly max_bytes: number;
  readonly retention_days: number;
  readonly sampler_interval_ms: number;
  readonly sensitive_patterns_json: string;
  readonly updated_at_ms: number;
}

const sanitizeRunDir = (runId: string): string => {
  const cleaned = runId.replace(/[^A-Za-z0-9._-]/g, "_");
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") {
    return sha256Hex(new TextEncoder().encode(runId)).slice(0, 16);
  }
  return cleaned;
};

const snapshotOfRow = (row: SnapshotRow): AmbientSnapshot => {
  const snapshotId = SnapshotId.make(row.snapshot_id);
  return {
    snapshotId,
    requestId: FactoryRequestId.make(row.request_id),
    runId: FactoryRunId.make(row.run_id),
    projectId: ProjectId.make(row.project_id),
    store: "ambient",
    capturedAtMs: row.captured_at_ms,
    trigger: row.trigger,
    sourceIdentity: TrimmedNonEmptyString.make(row.source_identity),
    frameSha256: row.frame_sha256,
    bytes: row.bytes,
    mimeType: TrimmedNonEmptyString.make(row.mime_type),
    expiresAtMs: row.expires_at_ms,
    contentPath: TrimmedNonEmptyString.make(
      `/api/factory/snapshots/${encodeURIComponent(snapshotId)}/content`,
    ),
  };
};

const usageOfRow = (row: UsageRow): SnapshotRunUsage => ({
  runId: FactoryRunId.make(row.run_id),
  frames: row.frames,
  bytes: row.bytes,
  pausedReason: row.paused_reason,
  updatedAtMs: row.updated_at_ms,
});

const configOfRow = (row: ConfigRow): SnapshotProjectConfig => ({
  projectId: ProjectId.make(row.project_id),
  enabled: row.enabled === 1,
  bounds: {
    maxFrames: row.max_frames,
    maxBytes: row.max_bytes,
    retentionDays: row.retention_days,
    samplerIntervalMs: row.sampler_interval_ms,
  },
  sensitivePatterns: decodePatternsJson(row.sensitive_patterns_json),
  updatedAtMs: row.updated_at_ms,
});

const defaultProjectConfig = (projectId: ProjectId, nowMs: number): SnapshotProjectConfig => ({
  projectId,
  enabled: true,
  bounds: { ...DEFAULT_SNAPSHOT_BOUNDS },
  sensitivePatterns: [...DEFAULT_SENSITIVE_PATTERNS],
  updatedAtMs: nowMs,
});

export const matchesSensitivePattern = (text: string, patterns: ReadonlyArray<string>): boolean => {
  const lower = text.toLowerCase();
  return patterns.some((pattern) => {
    const trimmed = pattern.trim().toLowerCase();
    return trimmed.length > 0 && lower.includes(trimmed);
  });
};

export interface SnapshotStoreOptions {
  readonly snapshotsDir: string;
}

const makeWith = Effect.fn("SnapshotStore.make")(function* (options: SnapshotStoreOptions) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const snapshotsDir = path.resolve(options.snapshotsDir);

  const storeError = (cause: unknown): SnapshotStoreError =>
    isSnapshotStoreError(cause)
      ? cause
      : new SnapshotStoreError({
          reason: "store",
          message: `Snapshot store failed: ${String(cause)}`,
        });

  const resolveSnapshotPath = (relPath: string): string => {
    const resolved = path.resolve(snapshotsDir, relPath);
    if (!resolved.startsWith(`${snapshotsDir}${path.sep}`)) {
      throw new SnapshotStoreError({
        reason: "store",
        message: `Unsafe snapshot relative path: ${relPath}`,
      });
    }
    return resolved;
  };

  const readConfig = (projectId: ProjectId, fallbackNowMs: number) =>
    sql<ConfigRow>`
      SELECT project_id, enabled, max_frames, max_bytes, retention_days, sampler_interval_ms,
             sensitive_patterns_json, updated_at_ms
      FROM factory_snapshot_project_config
      WHERE project_id = ${projectId}
    `.pipe(
      Effect.map(([row]) =>
        row === undefined ? defaultProjectConfig(projectId, fallbackNowMs) : configOfRow(row),
      ),
    );

  const readUsageRow = (runId: FactoryRunId) =>
    sql<UsageRow>`
      SELECT run_id, project_id, frames, bytes, last_frame_sha256, paused_reason, updated_at_ms
      FROM factory_snapshot_run_usage
      WHERE run_id = ${runId}
    `.pipe(Effect.map(([row]) => row));

  const upsertPausedUsage = (
    runId: FactoryRunId,
    projectId: ProjectId | null,
    reason: SnapshotPauseReason | null,
    at: number,
  ) =>
    sql<UsageRow>`
      INSERT INTO factory_snapshot_run_usage (
        run_id, project_id, frames, bytes, last_frame_sha256, paused_reason, updated_at_ms
      ) VALUES (
        ${runId}, ${projectId}, 0, 0, NULL, ${reason}, ${at}
      )
      ON CONFLICT (run_id) DO UPDATE SET
        project_id = COALESCE(excluded.project_id, factory_snapshot_run_usage.project_id),
        paused_reason = excluded.paused_reason,
        updated_at_ms = excluded.updated_at_ms
      RETURNING run_id, project_id, frames, bytes, last_frame_sha256, paused_reason, updated_at_ms
    `.pipe(Effect.map(([row]) => row!));

  const writeFrameFile = Effect.fn("SnapshotStore.writeFrameFile")(function* (
    relPath: string,
    bytes: Uint8Array,
  ) {
    const destPath = resolveSnapshotPath(relPath);
    yield* fs.makeDirectory(path.dirname(destPath), { recursive: true });
    if (yield* fs.exists(destPath)) return;
    const tmpPath = `${destPath}.tmp-${NodeCrypto.randomUUID()}`;
    yield* fs.writeFile(tmpPath, bytes);
    yield* fs.rename(tmpPath, destPath).pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          yield* fs.remove(tmpPath, { force: true }).pipe(Effect.ignore);
          if (!(yield* fs.exists(destPath))) {
            yield* fs.writeFile(destPath, bytes);
          }
        }),
      ),
    );
  });

  const recordFrame: SnapshotStorePort["Service"]["recordFrame"] = Effect.fn(
    "SnapshotStore.recordFrame",
  )(function* (input) {
    const at = input.capturedAtMs ?? (yield* Clock.currentTimeMillis);
    const frameSha256 = sha256Hex(input.bytes);
    const frameBytes = input.bytes.byteLength;
    const relPath = path.join(sanitizeRunDir(input.runId), `${frameSha256}.png`);

    const decision = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const config = yield* readConfig(input.projectId, at);
          const usage = yield* readUsageRow(input.runId);
          if (usage?.project_id != null && usage.project_id !== input.projectId) {
            return yield* new SnapshotStoreError({
              reason: "invalid_config",
              message: "Snapshot run belongs to a different project.",
            });
          }
          const currentFrames = usage?.frames ?? 0;
          const currentBytes = usage?.bytes ?? 0;

          if (!config.enabled) {
            yield* upsertPausedUsage(input.runId, input.projectId, "capture_disabled", at);
            return { _tag: "Skipped", reason: "capture_disabled" } as const;
          }
          if (input.sourceIdentity.trim().length === 0) {
            yield* upsertPausedUsage(input.runId, input.projectId, "unknown_source", at);
            return { _tag: "Skipped", reason: "unknown_source" } as const;
          }
          if (matchesSensitivePattern(input.sourceIdentity, config.sensitivePatterns)) {
            yield* upsertPausedUsage(input.runId, input.projectId, "sensitive_surface", at);
            return { _tag: "Skipped", reason: "sensitive_surface" } as const;
          }

          // Retention can expire the last frame before the next sweep.
          if (usage?.last_frame_sha256 === frameSha256) {
            const [live] = yield* sql<{ snapshot_id: string }>`
              SELECT snapshot_id FROM factory_snapshots
              WHERE run_id = ${input.runId} AND project_id = ${input.projectId}
                AND frame_sha256 = ${frameSha256} AND expires_at_ms > ${at}
              LIMIT 1
            `;
            if (live) {
              if (usage.paused_reason !== null && usage.paused_reason !== "bounds_reached") {
                yield* upsertPausedUsage(input.runId, input.projectId, null, at);
              }
              return { _tag: "Duplicate", frameSha256 } as const;
            }
          }

          // Atomic bounds check (default 200 frames / 50 MiB).
          if (
            currentFrames + 1 > config.bounds.maxFrames ||
            currentBytes + frameBytes > config.bounds.maxBytes
          ) {
            yield* upsertPausedUsage(input.runId, input.projectId, "bounds_reached", at);
            return { _tag: "Skipped", reason: "bounds_reached" } as const;
          }

          const snapshotId = input.snapshotId ?? SnapshotId.make(`snap:${NodeCrypto.randomUUID()}`);
          const expiresAtMs = at + config.bounds.retentionDays * DAY_MS;
          const sourceIdentity = TrimmedNonEmptyString.make(input.sourceIdentity.trim());
          const mimeType = TrimmedNonEmptyString.make(input.mimeType.trim() || "image/png");

          // Write file before finalizing DB commit so a file write error rolls back usage cleanly.
          yield* writeFrameFile(relPath, input.bytes);

          yield* sql`
            INSERT INTO factory_snapshots (
              snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
              source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
            ) VALUES (
              ${snapshotId}, ${input.requestId}, ${input.runId}, ${input.projectId}, ${at},
              ${input.trigger}, ${sourceIdentity}, ${frameSha256}, ${frameBytes}, ${mimeType},
              ${relPath}, ${expiresAtMs}
            )
          `;

          yield* sql`
            INSERT INTO factory_snapshot_run_usage (
              run_id, project_id, frames, bytes, last_frame_sha256, paused_reason, updated_at_ms
            ) VALUES (
              ${input.runId}, ${input.projectId}, 1, ${frameBytes}, ${frameSha256}, NULL, ${at}
            )
            ON CONFLICT (run_id) DO UPDATE SET
              project_id = excluded.project_id,
              frames = factory_snapshot_run_usage.frames + 1,
              bytes = factory_snapshot_run_usage.bytes + excluded.bytes,
              last_frame_sha256 = excluded.last_frame_sha256,
              paused_reason = NULL,
              updated_at_ms = excluded.updated_at_ms
          `;

          const snapshot: AmbientSnapshot = {
            snapshotId,
            requestId: input.requestId,
            runId: input.runId,
            projectId: input.projectId,
            store: "ambient",
            capturedAtMs: at,
            trigger: input.trigger,
            sourceIdentity,
            frameSha256,
            bytes: frameBytes,
            mimeType,
            expiresAtMs,
            contentPath: TrimmedNonEmptyString.make(
              `/api/factory/snapshots/${encodeURIComponent(snapshotId)}/content`,
            ),
          };
          return { _tag: "Recorded", snapshot } as const satisfies RecordSnapshotFrameOutcome;
        }),
      )
      .pipe(Effect.mapError(storeError));

    return decision;
  });

  const listByRun: SnapshotStorePort["Service"]["listByRun"] = Effect.fn("SnapshotStore.listByRun")(
    function* (runId, opts) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const rows =
          opts?.limit === undefined
            ? yield* sql<SnapshotRow>`
              SELECT snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
                     source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
              FROM factory_snapshots
              WHERE run_id = ${runId} AND expires_at_ms > ${nowMs}
              ORDER BY captured_at_ms ASC, snapshot_id ASC
            `
            : yield* sql<SnapshotRow>`
              SELECT snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
                     source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
              FROM (
                SELECT snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
                       source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
                FROM factory_snapshots
                WHERE run_id = ${runId} AND expires_at_ms > ${nowMs}
                ORDER BY captured_at_ms DESC, snapshot_id DESC
                LIMIT ${opts.limit}
              )
              ORDER BY captured_at_ms ASC, snapshot_id ASC
            `;
        const usageRow = yield* readUsageRow(runId);
        const usage: SnapshotRunUsage =
          usageRow === undefined
            ? { runId, frames: 0, bytes: 0, pausedReason: null, updatedAtMs: nowMs }
            : usageOfRow(usageRow);
        const projectId =
          usageRow?.project_id !== null && usageRow?.project_id !== undefined
            ? ProjectId.make(usageRow.project_id)
            : rows[0] !== undefined
              ? ProjectId.make(rows[0].project_id)
              : (opts?.fallbackProjectId ?? ProjectId.make("project:default"));
        const config = yield* readConfig(projectId, nowMs);
        return {
          snapshots: rows.map(snapshotOfRow),
          usage,
          config,
        };
      }).pipe(Effect.mapError(storeError));
    },
  );

  const readBytes: SnapshotStorePort["Service"]["readBytes"] = Effect.fn("SnapshotStore.readBytes")(
    function* (snapshotId) {
      const nowMs = yield* Clock.currentTimeMillis;
      const [row] = yield* sql<SnapshotRow>`
      SELECT snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
             source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
      FROM factory_snapshots
      WHERE snapshot_id = ${snapshotId} AND expires_at_ms > ${nowMs}
    `.pipe(Effect.mapError(storeError));
      if (row === undefined) {
        return yield* new SnapshotStoreError({
          reason: "not_found",
          message: `Ambient snapshot ${snapshotId} not found.`,
        });
      }
      const filePath = yield* Effect.try({
        try: () => resolveSnapshotPath(row.rel_path),
        catch: storeError,
      });
      const bytes = yield* fs.readFile(filePath).pipe(Effect.mapError(storeError));
      if (
        bytes.byteLength !== row.bytes ||
        sha256Hex(bytes) !== row.frame_sha256 ||
        row.expires_at_ms <= (yield* Clock.currentTimeMillis)
      ) {
        return yield* new SnapshotStoreError({
          reason: "not_found",
          message: "Snapshot unavailable or expired.",
        });
      }
      return {
        snapshot: snapshotOfRow(row),
        bytes,
      };
    },
  );

  const getStatus: SnapshotStorePort["Service"]["getStatus"] = Effect.fn("SnapshotStore.getStatus")(
    function* (runId, projectId) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const usageRow = yield* readUsageRow(runId);
        const usage: SnapshotRunUsage =
          usageRow === undefined
            ? { runId, frames: 0, bytes: 0, pausedReason: null, updatedAtMs: nowMs }
            : usageOfRow(usageRow);
        const resolvedProject =
          projectId ??
          (usageRow?.project_id !== null && usageRow?.project_id !== undefined
            ? ProjectId.make(usageRow.project_id)
            : ProjectId.make("project:default"));
        const config = yield* readConfig(resolvedProject, nowMs);
        return {
          runId,
          usage,
          config,
          active: config.enabled && usage.pausedReason === null,
        };
      }).pipe(Effect.mapError(storeError));
    },
  );

  const setProjectCaptureEnabled: SnapshotStorePort["Service"]["setProjectCaptureEnabled"] =
    Effect.fn("SnapshotStore.setProjectCaptureEnabled")(function* (input) {
      const nowMs = yield* Clock.currentTimeMillis;
      if (
        (input.maxFrames !== undefined && input.maxFrames <= 0) ||
        (input.maxBytes !== undefined && input.maxBytes <= 0) ||
        (input.retentionDays !== undefined && input.retentionDays <= 0) ||
        (input.samplerIntervalMs !== undefined && input.samplerIntervalMs <= 0)
      ) {
        return yield* new SnapshotStoreError({
          reason: "invalid_config",
          message: "Snapshot bounds must be positive integers.",
        });
      }
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const prev = yield* readConfig(input.projectId, nowMs);
            const next: SnapshotProjectConfig = {
              projectId: input.projectId,
              enabled: input.enabled,
              bounds: {
                maxFrames: input.maxFrames ?? prev.bounds.maxFrames,
                maxBytes: input.maxBytes ?? prev.bounds.maxBytes,
                retentionDays: input.retentionDays ?? prev.bounds.retentionDays,
                samplerIntervalMs: input.samplerIntervalMs ?? prev.bounds.samplerIntervalMs,
              },
              sensitivePatterns:
                input.sensitivePatterns !== undefined
                  ? input.sensitivePatterns
                      .map((p) => p.trim())
                      .filter((p) => p.length > 0)
                      .map((p) => TrimmedNonEmptyString.make(p))
                  : prev.sensitivePatterns,
              updatedAtMs: nowMs,
            };
            yield* sql`
              INSERT INTO factory_snapshot_project_config (
                project_id, enabled, max_frames, max_bytes, retention_days, sampler_interval_ms,
                sensitive_patterns_json, updated_at_ms
              ) VALUES (
                ${next.projectId}, ${next.enabled ? 1 : 0}, ${next.bounds.maxFrames},
                ${next.bounds.maxBytes}, ${next.bounds.retentionDays},
                ${next.bounds.samplerIntervalMs}, ${encodePatternsJson(next.sensitivePatterns)},
                ${next.updatedAtMs}
              )
              ON CONFLICT (project_id) DO UPDATE SET
                enabled = excluded.enabled,
                max_frames = excluded.max_frames,
                max_bytes = excluded.max_bytes,
                retention_days = excluded.retention_days,
                sampler_interval_ms = excluded.sampler_interval_ms,
                sensitive_patterns_json = excluded.sensitive_patterns_json,
                updated_at_ms = excluded.updated_at_ms
            `;
            return next;
          }),
        )
        .pipe(Effect.mapError(storeError));
    });

  const pauseForSensitiveSurface: SnapshotStorePort["Service"]["pauseForSensitiveSurface"] =
    Effect.fn("SnapshotStore.pauseForSensitiveSurface")(function* (runId, reason) {
      const nowMs = yield* Clock.currentTimeMillis;
      const row = yield* upsertPausedUsage(runId, null, reason, nowMs).pipe(
        Effect.mapError(storeError),
      );
      return usageOfRow(row);
    });

  const resumeCapture: SnapshotStorePort["Service"]["resumeCapture"] = Effect.fn(
    "SnapshotStore.resumeCapture",
  )(function* (runId) {
    const nowMs = yield* Clock.currentTimeMillis;
    const row = yield* upsertPausedUsage(runId, null, null, nowMs).pipe(
      Effect.mapError(storeError),
    );
    return usageOfRow(row);
  });

  const sweepExpired: SnapshotStorePort["Service"]["sweepExpired"] = Effect.fn(
    "SnapshotStore.sweepExpired",
  )(function* (nowMs) {
    const expired = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly snapshot_id: string;
            readonly run_id: string;
            readonly rel_path: string;
            readonly bytes: number;
          }>`
            SELECT snapshot_id, run_id, rel_path, bytes
            FROM factory_snapshots
            WHERE expires_at_ms <= ${nowMs}
          `;
          if (rows.length === 0) return { rows: [], unreferencedPaths: [] as Array<string> };

          yield* sql`
            DELETE FROM factory_snapshots
            WHERE expires_at_ms <= ${nowMs}
          `;

          for (const runId of new Set(rows.map((row) => row.run_id))) {
            yield* sql`
              UPDATE factory_snapshot_run_usage
              SET (frames, bytes) = (
                    SELECT COUNT(*), COALESCE(SUM(bytes), 0)
                    FROM factory_snapshots WHERE run_id = ${runId}
                  ),
                  last_frame_sha256 = (
                    SELECT frame_sha256 FROM factory_snapshots WHERE run_id = ${runId}
                    ORDER BY captured_at_ms DESC, snapshot_id DESC LIMIT 1
                  ),
                  paused_reason = CASE
                    WHEN paused_reason = 'bounds_reached' THEN NULL
                    ELSE paused_reason
                  END,
                  updated_at_ms = ${nowMs}
              WHERE run_id = ${runId}
            `;
          }

          const candidatePaths = [...new Set(rows.map((r) => r.rel_path))];
          const stillReferenced = yield* sql<{ readonly rel_path: string }>`
            SELECT DISTINCT rel_path FROM factory_snapshots
            WHERE rel_path IN ${sql.in(candidatePaths)}
          `;
          const referencedSet = new Set(stillReferenced.map((r) => r.rel_path));
          const unreferencedPaths = candidatePaths.filter((p) => !referencedSet.has(p));
          return { rows, unreferencedPaths };
        }),
      )
      .pipe(Effect.mapError(storeError));

    for (const relPath of expired.unreferencedPaths) {
      const filePathOpt = yield* Effect.try({
        try: () => resolveSnapshotPath(relPath),
        catch: storeError,
      }).pipe(Effect.option);
      if (filePathOpt._tag === "Some") {
        yield* fs.remove(filePathOpt.value, { force: true }).pipe(Effect.ignore);
      }
    }

    const freedBytes = expired.rows.reduce((sum, row) => sum + row.bytes, 0);
    return {
      deletedSnapshots: expired.rows.length,
      freedBytes,
    };
  });

  return SnapshotStorePort.of({
    recordFrame,
    listByRun,
    readBytes,
    getStatus,
    setProjectCaptureEnabled,
    pauseForSensitiveSurface,
    resumeCapture,
    sweepExpired,
  });
});

export const layer = Layer.effect(
  SnapshotStorePort,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeWith({ snapshotsDir: path.join(config.stateDir, "factory", "snapshots") });
  }),
);
