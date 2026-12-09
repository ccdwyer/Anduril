// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic SHA-256 hash chaining & export digests.
import * as NodeCrypto from "node:crypto";

import {
  AuditEventId,
  AuditEventRecord,
  type AuditEventCategory,
  type AuditExportFormat,
  type FactoryComplianceExportAuditLogResult,
  ProjectId,
  type Sha256Hex,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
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
} from "../../e/ports/AuditLogPort.ts";

const SHA256_RE = /^[a-f0-9]{64}$/;

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const encodeAuditRecordJson = Schema.encodeSync(Schema.fromJsonString(AuditEventRecord));
const encodeAuditRecordArrayJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(AuditEventRecord)),
);

export const computeAuditRecordHash = (record: {
  readonly seq: number;
  readonly actorId: string;
  readonly projectId: string | null;
  readonly category: string;
  readonly entityId: string;
  readonly summary: string;
  readonly payloadSha256: string;
  readonly prevHash: string | null;
  readonly createdAtMs: number;
}): Sha256Hex =>
  sha256Hex(
    [
      String(record.seq),
      record.actorId,
      record.projectId ?? "",
      record.category,
      record.entityId,
      record.summary,
      record.payloadSha256,
      record.prevHash ?? "GENESIS",
      String(record.createdAtMs),
    ].join("|"),
  );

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

/**
 * Live SQLite-backed implementation of `AuditLogPort` (`E-11`).
 * Persists every audit entry in `factory_audit_log` with monotonic `seq`, `payload_sha256`,
 * `prev_hash`, and `record_hash` forming a tamper-evident hash chain.
 */
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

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

    return yield* sql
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
          const recordHash = computeAuditRecordHash({
            seq,
            actorId: input.actorId,
            projectId: input.projectId,
            category: input.category,
            entityId,
            summary,
            payloadSha256: input.payloadSha256,
            prevHash,
            createdAtMs,
          });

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
  });

  const query: AuditLogPort["Service"]["query"] = Effect.fn("AuditLogStore.query")(function* (
    filter?: QueryAuditLogFilter,
  ) {
    const projectId = filter?.projectId ?? null;
    const actorId = filter?.actorId ?? null;
    const category = filter?.category ?? null;
    const entityId = filter?.entityId ?? null;
    const sinceMs = filter?.sinceMs ?? null;
    const untilMs = filter?.untilMs ?? null;
    const afterSeq = filter?.afterSeq ?? null;
    const limit = filter?.limit ?? null;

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
        AND (${actorId} IS NULL OR actor_id = ${actorId})
        AND (${category} IS NULL OR category = ${category})
        AND (${entityId} IS NULL OR entity_id = ${entityId})
        AND (${sinceMs} IS NULL OR created_at_ms >= ${sinceMs})
        AND (${untilMs} IS NULL OR created_at_ms <= ${untilMs})
        AND (${afterSeq} IS NULL OR seq > ${afterSeq})
      ORDER BY seq ASC
    `.pipe(Effect.mapError(storeError));

    const mapped = rows.map(rowToRecord);
    return limit !== null ? mapped.slice(0, limit) : mapped;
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
      const computed = computeAuditRecordHash({
        seq: row.seq,
        actorId: row.actor_id,
        projectId: row.project_id,
        category: row.category,
        entityId: row.entity_id,
        summary: row.summary,
        payloadSha256: row.payload_sha256,
        prevHash: row.prev_hash,
        createdAtMs: row.created_at_ms,
      });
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

export const layer: Layer.Layer<AuditLogPort, never, SqlClient.SqlClient> = Layer.effect(
  AuditLogPort,
  make,
);
