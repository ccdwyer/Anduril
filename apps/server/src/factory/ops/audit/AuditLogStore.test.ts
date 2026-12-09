// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import { ProjectId, SteeringAuthorId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import {
  computeAuditRecordHash,
  exportAuditLog,
  formatAuditExportContent,
  layer as auditLogStoreLayer,
} from "./AuditLogStore.ts";
import { runComplianceMigrations } from "./ComplianceMigrations.ts";

const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.mergeAll(sqlite, auditLogStoreLayer.pipe(Layer.provide(sqlite)));
};

describe("AuditLogStore", () => {
  it.effect("appends hash-chained entries, queries by filter, and exports JSON & NDJSON", () =>
    Effect.gen(function* () {
      yield* runComplianceMigrations();
      const audit = yield* AuditLogPort;

      const p1 = ProjectId.make("proj-alpha");
      const p2 = ProjectId.make("proj-beta");
      const actorA = SteeringAuthorId.make("actor-alice");
      const actorB = SteeringAuthorId.make("actor-bob");

      const r1 = yield* audit.append({
        actorId: actorA,
        projectId: p1,
        category: "command",
        entityId: "req-1",
        summary: "Submitted feature request",
        payloadSha256: sha("cmd-1"),
        createdAtMs: 1_000,
      });
      const r2 = yield* audit.append({
        actorId: actorB,
        projectId: p1,
        category: "approval",
        entityId: "dec-1",
        summary: "Approved release gate",
        payloadSha256: sha("app-1"),
        createdAtMs: 2_000,
      });
      const r3 = yield* audit.append({
        actorId: actorA,
        projectId: p2,
        category: "effect",
        entityId: "eff-1",
        summary: "Published build artifact",
        payloadSha256: sha("eff-1"),
        createdAtMs: 3_000,
      });

      assert.strictEqual(r1.seq, 1);
      assert.isNull(r1.prevHash);
      assert.strictEqual(r2.seq, 2);
      assert.strictEqual(r2.prevHash, r1.recordHash);
      assert.strictEqual(r3.seq, 3);
      assert.strictEqual(r3.prevHash, r2.recordHash);
      assert.strictEqual(
        r2.recordHash,
        computeAuditRecordHash({
          seq: r2.seq,
          actorId: r2.actorId,
          projectId: r2.projectId,
          category: r2.category,
          entityId: r2.entityId,
          summary: r2.summary,
          payloadSha256: r2.payloadSha256,
          prevHash: r2.prevHash,
          createdAtMs: r2.createdAtMs,
        }),
      );

      const verified = yield* audit.verifyHashChain();
      assert.isTrue(verified.valid);
      assert.strictEqual(verified.checkedCount, 3);
      assert.isNull(verified.brokenAtSeq);

      const p1Rows = yield* audit.query({ projectId: p1 });
      assert.strictEqual(p1Rows.length, 2);
      const after1 = yield* audit.query({ afterSeq: 1, limit: 1 });
      assert.deepStrictEqual(
        after1.map((row) => row.seq),
        [2],
      );

      const ndjsonExport = yield* exportAuditLog({
        filter: { projectId: p1 },
        format: "ndjson",
        exportedAtMs: 5_000,
      });
      assert.strictEqual(ndjsonExport.format, "ndjson");
      assert.strictEqual(ndjsonExport.eventCount, 2);
      assert.isTrue(ndjsonExport.chainValid);
      assert.strictEqual(ndjsonExport.content.split("\n").length, 2);
      assert.strictEqual(ndjsonExport.digestSha256, sha(ndjsonExport.content));

      const jsonExport = yield* exportAuditLog({
        format: "json",
        exportedAtMs: 5_001,
      });
      assert.strictEqual(jsonExport.format, "json");
      assert.strictEqual(jsonExport.eventCount, 3);
      assert.strictEqual(jsonExport.content, formatAuditExportContent([r1, r2, r3], "json"));
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("detects offline row tampering and broken prev_hash links via verifyHashChain", () =>
    Effect.gen(function* () {
      yield* runComplianceMigrations();
      const sql = yield* SqlClient.SqlClient;
      const audit = yield* AuditLogPort;

      yield* audit.append({
        actorId: SteeringAuthorId.make("actor-1"),
        projectId: ProjectId.make("proj-1"),
        category: "command",
        entityId: "req-1",
        summary: "Original command",
        payloadSha256: sha("p1"),
        createdAtMs: 1_000,
      });
      yield* audit.append({
        actorId: SteeringAuthorId.make("actor-1"),
        projectId: ProjectId.make("proj-1"),
        category: "approval",
        entityId: "dec-1",
        summary: "Original approval",
        payloadSha256: sha("p2"),
        createdAtMs: 2_000,
      });

      // Rejects invalid payload sha256
      const invalidExit = yield* Effect.exit(
        audit.append({
          actorId: SteeringAuthorId.make("actor-1"),
          projectId: null,
          category: "role",
          entityId: "role-1",
          summary: "Bad hash",
          payloadSha256: "not-a-sha",
        }),
      );
      assert.isTrue(Exit.isFailure(invalidExit));

      // Simulate an offline attacker bypassing the append-only trigger to mutate seq=1
      yield* sql`DROP TRIGGER factory_audit_log_no_update`;
      yield* sql`UPDATE factory_audit_log SET summary = 'Rewritten history' WHERE seq = 1`;

      const tampered = yield* audit.verifyHashChain();
      assert.isFalse(tampered.valid);
      assert.strictEqual(tampered.brokenAtSeq, 1);
      assert.include(tampered.reason ?? "", "record_hash mismatch");
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "S3-21: prevents delimiter-shifting collisions and detects tail truncation via HMAC anchor",
    () =>
      Effect.gen(function* () {
        yield* runComplianceMigrations();
        const sql = yield* SqlClient.SqlClient;
        const audit = yield* AuditLogPort;

        // Delimiter shifting must produce distinct hashes
        const h1 = computeAuditRecordHash({
          seq: 1,
          actorId: "actor-1",
          projectId: "proj-1",
          category: "command",
          entityId: "a|b",
          summary: "c",
          payloadSha256: sha("x"),
          prevHash: null,
          createdAtMs: 1_000,
        });
        const h2 = computeAuditRecordHash({
          seq: 1,
          actorId: "actor-1",
          projectId: "proj-1",
          category: "command",
          entityId: "a",
          summary: "b|c",
          payloadSha256: sha("x"),
          prevHash: null,
          createdAtMs: 1_000,
        });
        assert.notStrictEqual(h1, h2);

        yield* audit.append({
          actorId: SteeringAuthorId.make("actor-1"),
          projectId: ProjectId.make("proj-1"),
          category: "command",
          entityId: "req-1",
          summary: "Event 1",
          payloadSha256: sha("t1"),
          createdAtMs: 1_000,
        });
        yield* audit.append({
          actorId: SteeringAuthorId.make("actor-1"),
          projectId: ProjectId.make("proj-1"),
          category: "approval",
          entityId: "dec-2",
          summary: "Event 2",
          payloadSha256: sha("t2"),
          createdAtMs: 2_000,
        });

        // Simulate attacker deleting the tail row
        yield* sql`DROP TRIGGER factory_audit_log_no_delete`;
        yield* sql`DELETE FROM factory_audit_log WHERE seq = 2`;

        const truncated = yield* audit.verifyHashChain();
        assert.isFalse(truncated.valid);
        assert.strictEqual(truncated.brokenAtSeq, 2);
        assert.include(truncated.reason ?? "", "Tail truncation");
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
