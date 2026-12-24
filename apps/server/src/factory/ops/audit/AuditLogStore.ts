import { serverValue } from "../../ServerEnvironment.ts";
// oxlint-disable effecttsgo/node-builtin-import -- Deterministic HMAC-SHA256 hash chaining, optional anchor file, & export digests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  AuditEventId,
  AuditEventRecord,
  type AuditEventCategory,
  type AuditExportFormat,
  type FactoryComplianceExportAuditLogResult,
} from "@t3tools/contracts/factoryCompliance";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type AppendAuditEventInput,
  AuditLogPort,
  AuditLogPortError,
  type AuditHashChainVerification,
  type QueryAuditLogFilter,
} from "./AuditLogPort.ts";

const SHA256_RE = /^[a-f0-9]{64}$/;
// R2-S3-09: Per-process ephemeral fallback key (never a static public constant) when no env var
// or durable stateDir key is configured. Production deployments persist a 0600 key in stateDir
// or supply T3_FACTORY_AUDIT_HMAC_KEY.
const EPHEMERAL_PROCESS_AUDIT_HMAC_KEY = NodeCrypto.randomBytes(32).toString("hex");

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const resolveDefaultAuditHmacKey = (): string =>
  serverValue("T3_FACTORY_AUDIT_HMAC_KEY")?.trim() || EPHEMERAL_PROCESS_AUDIT_HMAC_KEY;

const loadOrCreateAuditKeyFile = (keyFilePath: string): string => {
  if (NodeFS.existsSync(keyFilePath)) {
    const existing = NodeFS.readFileSync(keyFilePath, "utf8").trim();
    if (existing.length > 0) return existing;
  }
  NodeFS.mkdirSync(NodePath.dirname(keyFilePath), { recursive: true, mode: 0o700 });
  const generated = NodeCrypto.randomBytes(32).toString("hex");
  const tmpPath = `${keyFilePath}.tmp.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}`;
  const fd = NodeFS.openSync(tmpPath, "w", 0o600);
  try {
    NodeFS.writeFileSync(fd, generated, "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.renameSync(tmpPath, keyFilePath);
  return generated;
};

const resolveStoreAuditHmacKey = (options: AuditLogStoreOptions): string | Uint8Array => {
  if (options.hmacKey !== undefined) {
    return options.hmacKey;
  }
  const envKey = serverValue("T3_FACTORY_AUDIT_HMAC_KEY")?.trim();
  if (envKey !== undefined && envKey.length > 0) {
    return envKey;
  }
  if (options.stateDir !== undefined) {
    return loadOrCreateAuditKeyFile(NodePath.join(options.stateDir, "factory-audit-hmac.key"));
  }
  if (options.anchorFilePath !== undefined) {
    return loadOrCreateAuditKeyFile(
      NodePath.join(NodePath.dirname(options.anchorFilePath), "factory-audit-hmac.key"),
    );
  }
  return EPHEMERAL_PROCESS_AUDIT_HMAC_KEY;
};

const lengthPrefixField = (value: string): string => `${Buffer.byteLength(value, "utf8")}:${value}`;

const encodeAuditRecordJson = Schema.encodeSync(Schema.fromJsonString(AuditEventRecord));
const encodeAuditRecordArrayJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(AuditEventRecord)),
);

export interface AuditLogStoreOptions {
  readonly hmacKey?: string | Uint8Array;
  readonly anchorFilePath?: string;
  /**
   * Optional durable state directory. When set, persists/loads a mode-0600 deployment HMAC key
   * at `<stateDir>/factory-audit-hmac.key` (unless `hmacKey` or `T3_FACTORY_AUDIT_HMAC_KEY` is set)
   * and defaults `anchorFilePath` to `<stateDir>/factory-audit-anchor.json`.
   */
  readonly stateDir?: string;
}

export const computeAuditRecordHash = (
  record: {
    readonly seq: number;
    readonly actorId: string;
    readonly projectId: string | null;
    readonly category: string;
    readonly entityId: string;
    readonly summary: string;
    readonly payloadSha256: string;
    readonly prevHash: string | null;
    readonly createdAtMs: number;
  },
  hmacKey: string | Uint8Array = resolveDefaultAuditHmacKey(),
): Sha256Hex => {
  const canonicalPayload = [
    lengthPrefixField(String(record.seq)),
    lengthPrefixField(record.actorId),
    lengthPrefixField(record.projectId === null ? "NULL" : `PROJ:${record.projectId}`),
    lengthPrefixField(record.category),
    lengthPrefixField(record.entityId),
    lengthPrefixField(record.summary),
    lengthPrefixField(record.payloadSha256),
    lengthPrefixField(record.prevHash ?? "GENESIS"),
    lengthPrefixField(String(record.createdAtMs)),
  ].join("\n");
  return NodeCrypto.createHmac("sha256", hmacKey).update(canonicalPayload, "utf8").digest("hex");
};

interface AuditRow {
  readonly seq: number;
  readonly audit_id: string;
  readonly actor_id: string;
  readonly project_id: string | null;
  readonly category: AuditEventCategory;
  readonly entity_id: string;
  readonly summary: string;
  readonly payload_sha256: string;
  readonly prev_hash: string | null;
  readonly record_hash: string;
  readonly created_at_ms: number;
}

const rowToRecord = (row: AuditRow): AuditEventRecord => ({
  auditId: AuditEventId.make(row.audit_id),
  seq: row.seq,
  actorId: SteeringAuthorId.make(row.actor_id),
  projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
  category: row.category,
  entityId: TrimmedNonEmptyString.make(row.entity_id),
  summary: TrimmedNonEmptyString.make(row.summary),
  payloadSha256: row.payload_sha256,
  prevHash: row.prev_hash,
  recordHash: row.record_hash,
  createdAtMs: row.created_at_ms,
});

const storeError = (cause: unknown): AuditLogPortError =>
  new AuditLogPortError({
    reason: "store",
    message: `AuditLogStore SQLite error: ${String(cause)}`,
  });

export const formatAuditExportContent = (
  events: ReadonlyArray<AuditEventRecord>,
  format: AuditExportFormat,
): string => {
  if (format === "ndjson") {
    return events.map((event) => encodeAuditRecordJson(event)).join("\n");
  }
  return encodeAuditRecordArrayJson([...events]);
};

export interface ExportAuditLogInput {
  readonly filter?: QueryAuditLogFilter;
  readonly format?: AuditExportFormat;
  readonly exportedAtMs?: number;
}

/**
 * Exports matching audit events in canonical `json` or `ndjson` (JSONL) format along with
 * full-ledger hash-chain validity and a SHA-256 export digest.
 */
export const exportAuditLog = Effect.fn("AuditLogStore.exportAuditLog")(function* (
  input: ExportAuditLogInput = {},
): Effect.fn.Return<FactoryComplianceExportAuditLogResult, AuditLogPortError, AuditLogPort> {
  const audit = yield* AuditLogPort;
  const format: AuditExportFormat = input.format ?? "ndjson";
  const events = yield* audit.query(input.filter);
  const verification = yield* audit.verifyHashChain();
  const content = formatAuditExportContent(events, format);
  const exportedAtMs = input.exportedAtMs ?? (yield* Clock.currentTimeMillis);
  return {
    format,
    content,
    eventCount: events.length,
    chainValid: verification.valid,
    digestSha256: sha256Hex(content),
    exportedAtMs,
  };
});

interface AuditAnchor {
  readonly seq: number;
  readonly recordHash: Sha256Hex;
}

const readAnchorFile = (anchorFilePath: string): AuditAnchor | null => {
  if (!NodeFS.existsSync(anchorFilePath)) return null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(anchorFilePath, "utf8")) as {
      readonly seq?: unknown;
      readonly recordHash?: unknown;
    };
    if (
      typeof parsed.seq === "number" &&
      Number.isInteger(parsed.seq) &&
      parsed.seq >= 1 &&
      typeof parsed.recordHash === "string" &&
      SHA256_RE.test(parsed.recordHash)
    ) {
      return { seq: parsed.seq, recordHash: parsed.recordHash };
    }
    return null;
  } catch {
    return null;
  }
};

const writeAnchorFile = (anchorFilePath: string, anchor: AuditAnchor): void => {
  NodeFS.mkdirSync(NodePath.dirname(anchorFilePath), { recursive: true, mode: 0o700 });
  const tmp = `${anchorFilePath}.tmp.${process.pid}.${NodeCrypto.randomUUID()}`;
  const fd = NodeFS.openSync(tmp, "w", 0o600);
  try {
    NodeFS.writeFileSync(fd, JSON.stringify(anchor), "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.renameSync(tmp, anchorFilePath);
};

const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Live SQLite-backed implementation of `AuditLogPort` (`E-11`).
 * Persists every audit entry in `factory_audit_log` with monotonic `seq`, `payload_sha256`,
 * `prev_hash`, and HMAC-SHA256 length-prefixed `record_hash` forming a tamper-evident hash chain.
 */
const makeWith = Effect.fn("AuditLogStore.makeWith")(function* (
  options: AuditLogStoreOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const hmacKey = resolveStoreAuditHmacKey(options);
  const anchorFilePath =
    options.anchorFilePath ??
    (options.stateDir !== undefined
      ? NodePath.join(options.stateDir, "factory-audit-anchor.json")
      : undefined);
  let highWaterAnchor: AuditAnchor | null =
    anchorFilePath !== undefined ? readAnchorFile(anchorFilePath) : null;

  const updateAnchor = (seq: number, recordHash: Sha256Hex): void => {
    if (highWaterAnchor === null || seq >= highWaterAnchor.seq) {
      highWaterAnchor = { seq, recordHash };
      if (anchorFilePath !== undefined) {
        writeAnchorFile(anchorFilePath, highWaterAnchor);
      }
    }
  };

  const append: AuditLogPort["Service"]["append"] = Effect.fn("AuditLogStore.append")(function* (
    input: AppendAuditEventInput,
  ) {
    if (!SHA256_RE.test(input.payloadSha256)) {
      return yield* new AuditLogPortError({
        reason: "invalid_input",
        message: `Invalid payloadSha256: ${input.payloadSha256}`,
      });
    }
    const entityId = input.entityId.trim();
    const summary = input.summary.trim();
    if (entityId.length === 0 || summary.length === 0) {
      return yield* new AuditLogPortError({
        reason: "invalid_input",
        message: "Audit event entityId and summary must be non-empty.",
      });
    }
    const createdAtMs = input.createdAtMs ?? (yield* Clock.currentTimeMillis);

    const record = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [tail] = yield* sql<{
            readonly seq: number;
            readonly record_hash: string;
          }>`
              SELECT seq, record_hash
              FROM factory_audit_log
              ORDER BY seq DESC
              LIMIT 1
            `;
          const seq = (tail?.seq ?? 0) + 1;
          const prevHash: Sha256Hex | null = tail?.record_hash ?? null;
          const auditId = AuditEventId.make(`audit:${seq}`);
          const recordHash = computeAuditRecordHash(
            {
              seq,
              actorId: input.actorId,
              projectId: input.projectId,
              category: input.category,
              entityId,
              summary,
              payloadSha256: input.payloadSha256,
              prevHash,
              createdAtMs,
            },
            hmacKey,
          );

          yield* sql`
              INSERT INTO factory_audit_log (
                seq,
                audit_id,
                actor_id,
                project_id,
                category,
                entity_id,
                summary,
                payload_sha256,
                prev_hash,
                record_hash,
                created_at_ms
              ) VALUES (
                ${seq},
                ${auditId},
                ${input.actorId},
                ${input.projectId},
                ${input.category},
                ${entityId},
                ${summary},
                ${input.payloadSha256},
                ${prevHash},
                ${recordHash},
                ${createdAtMs}
              )
            `;
          // A caller's outer transaction may still roll this row back.
          yield* sql.afterCommit(Effect.sync(() => updateAnchor(seq, recordHash)));

          return {
            auditId,
            seq,
            actorId: input.actorId,
            projectId: input.projectId,
            category: input.category,
            entityId: TrimmedNonEmptyString.make(entityId),
            summary: TrimmedNonEmptyString.make(summary),
            payloadSha256: input.payloadSha256,
            prevHash,
            recordHash,
            createdAtMs,
          } satisfies AuditEventRecord;
        }),
      )
      .pipe(Effect.mapError(storeError));

    return record;
  });

  const query: AuditLogPort["Service"]["query"] = Effect.fn("AuditLogStore.query")(function* (
    filter?: QueryAuditLogFilter,
  ) {
    if (filter?.allowedProjectIds !== undefined && filter.allowedProjectIds.length === 0) {
      return [];
    }
    const projectId = filter?.projectId ?? null;
    const allowedProjectsJson =
      filter?.allowedProjectIds !== undefined
        ? encodeStringArrayJson(filter.allowedProjectIds)
        : null;
    const actorId = filter?.actorId ?? null;
    const category = filter?.category ?? null;
    const entityId = filter?.entityId ?? null;
    const sinceMs = filter?.sinceMs ?? null;
    const untilMs = filter?.untilMs ?? null;
    const afterSeq = filter?.afterSeq ?? null;
    const sqlLimit = filter?.limit !== undefined ? Math.max(0, Math.trunc(filter.limit)) : -1;

    const rows = yield* sql<AuditRow>`
        SELECT
          seq,
          audit_id,
          actor_id,
          project_id,
          category,
          entity_id,
          summary,
          payload_sha256,
          prev_hash,
          record_hash,
          created_at_ms
        FROM factory_audit_log
        WHERE (${projectId} IS NULL OR project_id = ${projectId})
          AND (
            ${allowedProjectsJson} IS NULL
            OR (
              project_id IS NOT NULL
              AND project_id IN (SELECT value FROM json_each(${allowedProjectsJson}))
            )
          )
          AND (${actorId} IS NULL OR actor_id = ${actorId})
          AND (${category} IS NULL OR category = ${category})
          AND (${entityId} IS NULL OR entity_id = ${entityId})
          AND (${sinceMs} IS NULL OR created_at_ms >= ${sinceMs})
          AND (${untilMs} IS NULL OR created_at_ms <= ${untilMs})
          AND (${afterSeq} IS NULL OR seq > ${afterSeq})
        ORDER BY seq ASC
        LIMIT ${sqlLimit}
      `.pipe(Effect.mapError(storeError));

    return rows.map(rowToRecord);
  });

  const verifyHashChain: AuditLogPort["Service"]["verifyHashChain"] = Effect.fn(
    "AuditLogStore.verifyHashChain",
  )(function* (): Effect.fn.Return<AuditHashChainVerification, AuditLogPortError> {
    const rows = yield* sql<AuditRow>`
        SELECT
          seq,
          audit_id,
          actor_id,
          project_id,
          category,
          entity_id,
          summary,
          payload_sha256,
          prev_hash,
          record_hash,
          created_at_ms
        FROM factory_audit_log
        ORDER BY seq ASC
      `.pipe(Effect.mapError(storeError));

    let expectedPrevHash: Sha256Hex | null = null;
    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx]!;
      const expectedSeq = idx + 1;
      if (row.seq !== expectedSeq) {
        return {
          valid: false,
          checkedCount: idx + 1,
          brokenAtSeq: row.seq,
          reason: `Gap or out-of-order seq: expected ${expectedSeq}, found ${row.seq}.`,
        };
      }
      if (row.prev_hash !== expectedPrevHash) {
        return {
          valid: false,
          checkedCount: idx + 1,
          brokenAtSeq: row.seq,
          reason: `Broken prev_hash link at seq ${row.seq}.`,
        };
      }
      const computed = computeAuditRecordHash(
        {
          seq: row.seq,
          actorId: row.actor_id,
          projectId: row.project_id,
          category: row.category,
          entityId: row.entity_id,
          summary: row.summary,
          payloadSha256: row.payload_sha256,
          prevHash: row.prev_hash,
          createdAtMs: row.created_at_ms,
        },
        hmacKey,
      );
      if (row.record_hash !== computed) {
        return {
          valid: false,
          checkedCount: idx + 1,
          brokenAtSeq: row.seq,
          reason: `Tampered audit row detected: record_hash mismatch at seq ${row.seq}.`,
        };
      }
      expectedPrevHash = computed;
    }

    const persistedAnchor =
      anchorFilePath !== undefined
        ? (readAnchorFile(anchorFilePath) ?? highWaterAnchor)
        : highWaterAnchor;

    if (persistedAnchor !== null) {
      const lastRow = rows.at(-1);
      if (lastRow === undefined || lastRow.seq < persistedAnchor.seq) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtSeq: persistedAnchor.seq,
          reason: `Tail truncation detected: ledger ends at seq ${lastRow?.seq ?? 0}, anchor expects >= seq ${persistedAnchor.seq}.`,
        };
      }
      const anchorRow = rows[persistedAnchor.seq - 1];
      if (anchorRow === undefined || anchorRow.record_hash !== persistedAnchor.recordHash) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtSeq: persistedAnchor.seq,
          reason: `Audit log rewrite detected: hash at anchor seq ${persistedAnchor.seq} does not match anchored digest.`,
        };
      }
    }

    return {
      valid: true,
      checkedCount: rows.length,
      brokenAtSeq: null,
      reason: null,
    };
  });

  return AuditLogPort.of({
    append,
    query,
    verifyHashChain,
  });
});

export const layerWith = (
  options: AuditLogStoreOptions = {},
): Layer.Layer<AuditLogPort, never, SqlClient.SqlClient> =>
  Layer.effect(AuditLogPort, makeWith(options));

export const layer: Layer.Layer<AuditLogPort, never, SqlClient.SqlClient> = layerWith();
