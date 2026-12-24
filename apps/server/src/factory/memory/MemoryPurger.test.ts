// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 test digest for artifact integration test.
import * as NodeCrypto from "node:crypto";

import {
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import type { ScopedDecisionItem } from "@t3tools/contracts/factoryMemory";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeAuditLogPort, makeFakeBlobStorageBackendPort } from "../ops/fakes/FakeOpsPorts.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { RetentionDeletionPort } from "../ops/retention/RetentionDeletionPort.ts";
import { runFactoryEvidenceMigrations } from "../evidence/EvidenceMigrations.ts";
import { DecisionRetrievalPort } from "./DecisionRetrievalPort.ts";
import { MemoryDeletionSubscriberPort } from "./MemoryDeletionSubscriberPort.ts";
import { layer as auditLogLayer } from "../ops/audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../ops/audit/ComplianceMigrations.ts";
import {
  deleteDecisionCascade,
  layer as cascadingDeleterLayer,
} from "../ops/retention/CascadingDeleter.ts";
import {
  DecisionMemoryStore,
  makeDecisionMemoryStore,
  layer as memoryStoreLayer,
} from "./DecisionMemoryStore.ts";
import { runMemoryMigrations } from "./MemoryMigrations.ts";
import {
  layer as memoryPurgerLayer,
  layerWith as memoryPurgerLayerWith,
  makeMemoryPurger,
} from "./MemoryPurger.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

const makeDecision = (
  decisionId: string,
  projectId: ProjectId,
  rationale: string,
  scopeKeys: ReadonlyArray<string> = ["architecture"],
): ScopedDecisionItem => ({
  decisionId: SteeringDecisionId.make(decisionId),
  projectId,
  ownerId: SteeringAuthorId.make("owner-alpha"),
  rationale: TrimmedNonEmptyString.make(rationale),
  alternativesConsidered: ["Fallback approach"],
  scopeKeys: [...scopeKeys],
  sourceThreadId: ThreadId.make("thread-001"),
  intentRevision: FactoryIntentRevision.make(1),
  protectionLevel: "project_standard",
  state: "current",
  supersededBy: null,
  conflictGroupKey: null,
  decidedAtMs: NonNegativeInt.make(1_000),
});

describe("MemoryPurger (F-2)", () => {
  it.effect(
    "rejects late artifact references and invalidates independent readers after retention",
    () =>
      Effect.gen(function* () {
        yield* runMemoryMigrations();
        const writer = yield* makeDecisionMemoryStore();
        const reader = yield* makeDecisionMemoryStore();
        const purger = yield* makeMemoryPurger();
        const artifactId = ArtifactId.make("retired-artifact");
        const input = { projectId: PROJECT_ALPHA, actorId: SteeringAuthorId.make("pm") };
        const original = makeDecision("retired", PROJECT_ALPHA, "Sensitive");
        yield* writer.indexDecisionWithArtifacts(original, [artifactId]);
        assert.lengthOf((yield* reader.retrieveForContext(input)).currentDecisions, 1);
        yield* purger.purgeArtifact({
          ...input,
          artifactId,
          deletedAtMs: 2000,
          reason: "Retention",
        });
        assert.lengthOf((yield* reader.retrieveForContext(input)).currentDecisions, 0);
        assert.strictEqual(
          (yield* Effect.flip(writer.indexDecision({ ...original, projectId: PROJECT_BETA })))
            .reason,
          "invalid_input",
        );
        const late = makeDecision("late", PROJECT_ALPHA, "Delayed indexing");
        assert.strictEqual(
          (yield* Effect.flip(writer.indexDecisionWithArtifacts(late, [artifactId]))).reason,
          "invalid_input",
        );
        assert.strictEqual(
          (yield* Effect.flip(writer.indexDecision({ ...late, scopeKeys: [artifactId] }))).reason,
          "invalid_input",
        );
        yield* writer.indexDecision(late);
        assert.strictEqual(
          (yield* Effect.flip(
            writer.linkArtifactToDecision(PROJECT_ALPHA, late.decisionId, artifactId),
          )).reason,
          "invalid_input",
        );
        yield* purger.purgeDecision({
          ...input,
          decisionId: SteeringDecisionId.make("other"),
          deletedAtMs: 3000,
          reason: "Missing",
        });
        yield* writer.indexDecisionWithArtifacts(makeDecision("other", PROJECT_BETA, "Unrelated"), [
          artifactId,
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("blocks an entire linked purge while a decision is on hold", () =>
    Effect.gen(function* () {
      yield* runMemoryMigrations();
      yield* runComplianceMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* makeDecisionMemoryStore();
      const purger = yield* makeMemoryPurger();
      const artifactId = ArtifactId.make("held-artifact");
      const input = {
        projectId: PROJECT_ALPHA,
        actorId: SteeringAuthorId.make("owner"),
        deletedAtMs: 2000,
        reason: "Retention",
      };
      const held = makeDecision("held", PROJECT_ALPHA, "Preserve");
      yield* store.indexDecisionWithArtifacts(held, [artifactId]);
      yield* sql`INSERT INTO factory_legal_holds (hold_id,project_id,target_kind,target_id,owner_id,reason,created_at_ms)
        VALUES ('hold',${PROJECT_ALPHA},'decision','held','owner','Preserve',1)`;
      assert.strictEqual(
        (yield* Effect.flip(purger.purgeArtifact({ ...input, artifactId }))).reason,
        "legal_hold_active",
      );
      assert.strictEqual(
        (yield* Effect.flip(purger.purgeDecision({ ...input, decisionId: held.decisionId })))
          .reason,
        "legal_hold_active",
      );
      assert.lengthOf(yield* sql`SELECT * FROM factory_memory_purge_log`, 0);
      assert.lengthOf((yield* store.retrieveForContext(input)).currentDecisions, 1);
      yield* sql`UPDATE factory_legal_holds SET released_at_ms=2`;
      assert.isTrue((yield* purger.purgeArtifact({ ...input, artifactId })).purged);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "atomically purges decision row, FTS5 entries, and query cache, and writes purge audit log",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const storeLayer = memoryStoreLayer.pipe(Layer.provide(sqlite));
      const purgerLayer = memoryPurgerLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, storeLayer)));
      const testLayer = Layer.mergeAll(sqlite, storeLayer, purgerLayer);

      return Effect.gen(function* () {
        yield* runMemoryMigrations();

        const sql = yield* SqlClient.SqlClient;
        const store = yield* DecisionMemoryStore;
        const retrieval = yield* DecisionRetrievalPort;
        const purger = yield* MemoryDeletionSubscriberPort;

        const targetId = SteeringDecisionId.make("dec-purge-1");
        const keepId = SteeringDecisionId.make("dec-keep-1");

        yield* retrieval.indexDecision(
          makeDecision(targetId, PROJECT_ALPHA, "Unique phrase PURGE_CANARY_PHRASE_4411"),
        );
        yield* retrieval.indexDecision(
          makeDecision(keepId, PROJECT_ALPHA, "Retained decision KEEP_CANARY_PHRASE_4412"),
        );

        // Prime query cache before purge.
        const before = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          actorRoles: ["owner"],
          query: "PURGE_CANARY_PHRASE_4411",
        });
        assert.strictEqual(before.currentDecisions.length, 1);
        assert.isAbove(store.getCacheSize(), 0);

        // Cross-project purge attempt is rejected with project_boundary_violation.
        const crossProjExit = yield* Effect.exit(
          purger.purgeDecision({
            decisionId: targetId,
            projectId: PROJECT_BETA,
            actorId: SteeringAuthorId.make("owner-beta"),
            reason: "Wrong project",
            deletedAtMs: 2_000,
          }),
        );
        assert.isTrue(Exit.isFailure(crossProjExit));

        // Authorized purge removes decision, FTS5 rows, and invalidates cache.
        const purged = yield* purger.purgeDecision({
          decisionId: targetId,
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          reason: "GDPR compliance purge",
          deletedAtMs: 2_500,
        });
        assert.isTrue(purged.purged);
        assert.strictEqual(purged.purgedCount, 2);
        assert.strictEqual(store.getCacheSize(), 0);

        // Raw SQL checks: 0 rows in BOTH factory_memory_decisions AND factory_memory_fts.
        const decisionRows = yield* sql<{ readonly decision_id: string }>`
          SELECT decision_id FROM factory_memory_decisions WHERE decision_id = ${targetId}
        `;
        assert.strictEqual(decisionRows.length, 0);

        const ftsRowsById = yield* sql<{ readonly decision_id: string }>`
          SELECT decision_id FROM factory_memory_fts WHERE decision_id = ${targetId}
        `;
        assert.strictEqual(ftsRowsById.length, 0);

        const ftsMatchRows = yield* sql<{ readonly decision_id: string }>`
          SELECT decision_id FROM factory_memory_fts
          WHERE factory_memory_fts MATCH '"PURGE_CANARY_PHRASE_4411"'
        `;
        assert.strictEqual(ftsMatchRows.length, 0);

        // Retrieval returns 0 matches for purged phrase, while unrelated decision stays intact.
        const afterPurge = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          actorRoles: ["owner"],
          query: "PURGE_CANARY_PHRASE_4411",
        });
        assert.strictEqual(afterPurge.currentDecisions.length, 0);

        const remaining = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          actorRoles: ["owner"],
          query: "KEEP_CANARY_PHRASE_4412",
        });
        assert.strictEqual(remaining.currentDecisions.length, 1);

        // Audit row written in factory_memory_purge_log.
        const auditRows = yield* sql<{
          readonly entity_kind: string;
          readonly entity_id: string;
          readonly purged_row_count: number;
        }>`
          SELECT entity_kind, entity_id, purged_row_count
          FROM factory_memory_purge_log
          WHERE entity_id = ${targetId}
        `;
        assert.deepStrictEqual(auditRows, [
          { entity_kind: "decision", entity_id: targetId, purged_row_count: 2 },
        ]);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "integrates directly with E-11 CascadingDeleter for both decision and artifact deletions",
    () => {
      const blobController = makeFakeBlobStorageBackendPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const auditLayer = auditLogLayer.pipe(Layer.provide(sqlite));
      const storeLayer = memoryStoreLayer.pipe(Layer.provide(sqlite));
      const purgerLayer = memoryPurgerLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, storeLayer)));
      const deleterLayer = cascadingDeleterLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, blobController.layer, auditLayer, purgerLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        blobController.layer,
        auditLayer,
        storeLayer,
        purgerLayer,
        deleterLayer,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* runFactoryEvidenceMigrations();
        yield* runMemoryMigrations();

        const sql = yield* SqlClient.SqlClient;
        const store = yield* DecisionMemoryStore;
        const retention = yield* RetentionDeletionPort;

        const artId = ArtifactId.make("art-cascade-001");
        const decFromArtifact = SteeringDecisionId.make("dec-derived-art");
        const decDirect = SteeringDecisionId.make("dec-direct-cascade");
        const owner = SteeringAuthorId.make("owner-alpha");
        const blobSha = sha256("evidence-blob-bytes");

        yield* blobController.service.putBlob(blobSha, new Uint8Array([9, 8, 7]));
        yield* sql`
          INSERT INTO factory_evidence_artifacts (
            artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
            head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
            kind, mime_type, bytes, rel_path, recorded_at_ms
          ) VALUES (
            ${artId}, 'req-1', 'run-1', 'step-1', 'att-1', 'crit-1', 'b-1',
            'rev-1', 'tc-1', ${blobSha}, 1, '["pm-1"]', 'console_log', 'text/plain',
            3, ${blobSha}, 1000
          )
        `;

        yield* store.indexDecisionWithArtifacts(
          makeDecision(
            decFromArtifact,
            PROJECT_ALPHA,
            "Decision citing ARTIFACT_DERIVED_CANARY_7711",
          ),
          [artId],
        );
        yield* store.indexDecision(
          makeDecision(decDirect, PROJECT_ALPHA, "Decision citing DIRECT_CASCADE_CANARY_7722"),
        );

        // Place legal hold on artifact -> CascadingDeleter blocks deletion and preserves memory.
        const hold = yield* retention.placeLegalHold({
          projectId: PROJECT_ALPHA,
          targetKind: "artifact",
          targetId: artId,
          ownerId: owner,
          reason: "Pending review",
          nowMs: 1_500,
        });
        const blocked = yield* retention.deleteArtifactCascade({
          projectId: PROJECT_ALPHA,
          artifactId: artId,
          actorId: owner,
          reason: "Cleanup",
          nowMs: 1_600,
        });
        assert.isFalse(blocked.deleted);

        // Release legal hold -> CascadingDeleter invokes MemoryPurger.purgeArtifact!
        yield* retention.releaseLegalHold({
          projectId: PROJECT_ALPHA,
          holdId: hold.holdId,
          actorId: owner,
          nowMs: 1_700,
        });
        const artDeleted = yield* retention.deleteArtifactCascade({
          projectId: PROJECT_ALPHA,
          artifactId: artId,
          actorId: owner,
          reason: "Post-hold artifact deletion",
          nowMs: 1_800,
        });
        assert.isTrue(artDeleted.deleted);
        assert.strictEqual(artDeleted.purgedDerivedCount, 2);

        const artFtsRemaining = yield* sql<{ readonly decision_id: string }>`
          SELECT decision_id FROM factory_memory_fts
          WHERE factory_memory_fts MATCH '"ARTIFACT_DERIVED_CANARY_7711"'
        `;
        assert.strictEqual(artFtsRemaining.length, 0);

        // Delete decision via E-11 deleteDecisionCascade -> invokes MemoryPurger.purgeDecision!
        const decDeleted = yield* deleteDecisionCascade({
          projectId: PROJECT_ALPHA,
          decisionId: decDirect,
          actorId: owner,
          reason: "Decision retention expiry",
          nowMs: 2_000,
        });
        assert.isTrue(decDeleted.deleted);
        assert.strictEqual(decDeleted.purgedDerivedCount, 2);

        const decFtsRemaining = yield* sql<{ readonly decision_id: string }>`
          SELECT decision_id FROM factory_memory_fts
          WHERE factory_memory_fts MATCH '"DIRECT_CASCADE_CANARY_7722"'
        `;
        assert.strictEqual(decFtsRemaining.length, 0);

        const purgeLogs = yield* sql<{ readonly entity_kind: string; readonly entity_id: string }>`
          SELECT entity_kind, entity_id FROM factory_memory_purge_log ORDER BY purged_at_ms ASC, entity_kind DESC, entity_id ASC
        `;
        assert.deepStrictEqual(purgeLogs, [
          { entity_kind: "decision", entity_id: decFromArtifact },
          { entity_kind: "artifact", entity_id: artId },
          { entity_kind: "decision", entity_id: decDirect },
        ]);

        // R3-B-04: Decision purged via artifact deletion MUST be refused if re-indexed later.
        const reindexErr = yield* Effect.flip(
          store.indexDecision(
            makeDecision(decFromArtifact, PROJECT_ALPHA, "Attempted re-index after artifact purge"),
          ),
        );
        assert.strictEqual(reindexErr.reason, "invalid_input");
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "supports custom cache invalidation callbacks via layerWith and makeMemoryPurger",
    () => {
      const invalidated: Array<string> = [];
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const purgerLayer = memoryPurgerLayerWith({
        invalidateCache: (decisionId, projectId) => {
          invalidated.push(`${decisionId ?? "*"}:${projectId ?? "*"}`);
        },
      }).pipe(Layer.provide(sqlite));
      const testLayer = Layer.mergeAll(sqlite, purgerLayer);

      return Effect.gen(function* () {
        yield* runMemoryMigrations();
        const purger = yield* MemoryDeletionSubscriberPort;
        yield* purger.purgeDecision({
          decisionId: SteeringDecisionId.make("dec-missing"),
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          reason: "No-op audit check",
          deletedAtMs: 1_000,
        });
        assert.deepStrictEqual(invalidated, ["dec-missing:project-alpha"]);

        const directPurger = yield* makeMemoryPurger();
        const res = yield* directPurger.purgeArtifact({
          artifactId: ArtifactId.make("art-missing"),
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          reason: "No-op artifact check",
          deletedAtMs: 1_100,
        });
        assert.isFalse(res.purged);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "S4-24: purges canary text cleanly from FTS5 shadow tables with secure_delete and FTS5 optimize",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const storeLayer = memoryStoreLayer.pipe(Layer.provide(sqlite));
      const purgerLayer = memoryPurgerLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, storeLayer)));
      const testLayer = Layer.mergeAll(sqlite, storeLayer, purgerLayer);

      return Effect.gen(function* () {
        yield* runMemoryMigrations();
        const sql = yield* SqlClient.SqlClient;
        const store = yield* DecisionMemoryStore;
        const purger = yield* MemoryDeletionSubscriberPort;

        const canary = "SHADOW_PURGE_CANARY_XYZZY_9911";
        const targetId = SteeringDecisionId.make("dec-shadow-purge");
        yield* store.indexDecision(
          makeDecision(targetId, PROJECT_ALPHA, `Sensitive rationale with ${canary}`),
        );

        yield* purger.purgeDecision({
          decisionId: targetId,
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          reason: "Secure delete verification",
          deletedAtMs: 2_000,
        });

        const contentRows = yield* sql<{ readonly c2: string | null }>`
          SELECT c2 FROM factory_memory_fts_content
        `;
        for (const row of contentRows) {
          assert.isFalse((row.c2 ?? "").includes(canary));
        }

        const dataRows = yield* sql<{ readonly block: Uint8Array }>`
          SELECT block FROM factory_memory_fts_data
        `;
        for (const row of dataRows) {
          const text = Buffer.from(row.block).toString("utf8").toLowerCase();
          assert.isFalse(text.includes(canary.toLowerCase()));
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "R2-S4-06 & R2-S4-14: refuses re-indexing any purged decision and appends AuditLogPort record on purge",
    () => {
      const auditLog = makeFakeAuditLogPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const storeLayer = memoryStoreLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, auditLog.layer)),
      );
      const purgerLayer = memoryPurgerLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, storeLayer, auditLog.layer)),
      );
      const testLayer = Layer.mergeAll(sqlite, auditLog.layer, storeLayer, purgerLayer);

      return Effect.gen(function* () {
        yield* runMemoryMigrations();
        const store = yield* DecisionMemoryStore;
        const purger = yield* MemoryDeletionSubscriberPort;
        const audit = yield* AuditLogPort;

        const targetId = SteeringDecisionId.make("dec-never-resurrect");
        yield* store.indexDecision(
          makeDecision(targetId, PROJECT_ALPHA, "Sensitive purged decision rationale"),
        );

        const purged = yield* purger.purgeDecision({
          decisionId: targetId,
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          reason: "GDPR erasure",
          deletedAtMs: 5_000,
        });
        assert.isTrue(purged.purged);

        // R2-S4-06: Attempted re-indexing (e.g., via supersession) MUST be refused!
        const reindexExit = yield* Effect.exit(
          store.indexDecision({
            ...makeDecision(targetId, PROJECT_ALPHA, "Sensitive purged decision rationale"),
            state: "superseded",
            supersededBy: SteeringDecisionId.make("dec-newer"),
          }),
        );
        assert.isTrue(Exit.isFailure(reindexExit));

        const reloaded = yield* store.getDecision(PROJECT_ALPHA, targetId);
        assert.isTrue(Option.isNone(reloaded));

        // R2-S4-14: AuditLogPort recorded the purge event under category "retention".
        const auditEvents = yield* audit.query({
          projectId: PROJECT_ALPHA,
          category: "retention",
        });
        assert.strictEqual(auditEvents.length, 1);
        assert.strictEqual(auditEvents[0]?.entityId, targetId);
      }).pipe(Effect.provide(testLayer));
    },
  );
});
