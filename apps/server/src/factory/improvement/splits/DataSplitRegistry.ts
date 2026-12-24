// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 manifest digests and unique manifest IDs.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  type DataSplitRole,
  FactoryImprovementError,
  type SplitEntityKind,
  SplitManifestId,
  type SplitManifestView,
  type SplitMemberEntry,
} from "@t3tools/contracts/factoryImprovement";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type CreateDisjointSplitInput, DataSplitPort } from "./DataSplitPort.ts";

const isImprovementError = Schema.is(FactoryImprovementError);

const sha256Hex = (input: string): Sha256Hex =>
  Sha256Hex.make(NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex"));

export const computeSplitManifestSha256 = (
  projectId: ProjectId,
  members: ReadonlyArray<SplitMemberEntry>,
): Sha256Hex => {
  const canonicalMembers = [...members]
    .toSorted((a, b) =>
      `${a.entityKind}:${a.entityId}:${a.role}`.localeCompare(
        `${b.entityKind}:${b.entityId}:${b.role}`,
      ),
    )
    .map((m) => `${m.entityKind}:${m.entityId}:${m.role}`)
    .join("|");
  return sha256Hex(`${projectId}|${canonicalMembers}`);
};

interface SplitManifestRow {
  readonly manifest_id: string;
  readonly project_id: string;
  readonly manifest_sha256: string;
  readonly created_at_ms: number;
}

interface SplitMemberRow {
  readonly manifest_id: string;
  readonly entity_kind: SplitEntityKind;
  readonly entity_id: string;
  readonly role: DataSplitRole;
}

const isSqliteUniqueViolation = (cause: unknown): boolean => {
  const text = String(cause);
  return text.includes("UNIQUE constraint failed") || text.includes("SQLITE_CONSTRAINT_UNIQUE");
};

const mapSplitStoreError =
  (operation: string, projectId?: ProjectId) =>
  (cause: unknown): FactoryImprovementError => {
    if (isImprovementError(cause)) return cause;
    if (isSqliteUniqueViolation(cause)) {
      return new FactoryImprovementError({
        reason: "split_overlap_rejected",
        ...(projectId !== undefined ? { projectId } : {}),
        message: `Data split rejected due to entity overlap constraint violation during ${operation}.`,
      });
    }
    return new FactoryImprovementError({
      reason: "store",
      ...(projectId !== undefined ? { projectId } : {}),
      message: `${operation} failed: ${String(cause)}`,
    });
  };

const buildManifestView = (
  manifestRow: SplitManifestRow,
  memberRows: ReadonlyArray<SplitMemberRow>,
): SplitManifestView => {
  const proposalFormationRunIds: Array<FactoryRunId> = [];
  const proposalFormationFixtureIds: Array<typeof TrimmedNonEmptyString.Type> = [];
  const heldOutEvalRunIds: Array<FactoryRunId> = [];
  const heldOutEvalFixtureIds: Array<typeof TrimmedNonEmptyString.Type> = [];
  const canaryProjectIds: Array<ProjectId> = [];
  const members: Array<SplitMemberEntry> = [];

  for (const row of memberRows) {
    const entityId = TrimmedNonEmptyString.make(row.entity_id);
    members.push({
      entityKind: row.entity_kind,
      entityId,
      role: row.role,
    });
    if (row.entity_kind === "run" && row.role === "proposal_formation") {
      proposalFormationRunIds.push(FactoryRunId.make(row.entity_id));
    } else if (row.entity_kind === "fixture" && row.role === "proposal_formation") {
      proposalFormationFixtureIds.push(entityId);
    } else if (row.entity_kind === "run" && row.role === "held_out_eval") {
      heldOutEvalRunIds.push(FactoryRunId.make(row.entity_id));
    } else if (row.entity_kind === "fixture" && row.role === "held_out_eval") {
      heldOutEvalFixtureIds.push(entityId);
    } else if (row.entity_kind === "project" && row.role === "canary_project") {
      canaryProjectIds.push(ProjectId.make(row.entity_id));
    }
  }

  return {
    splitManifestId: SplitManifestId.make(manifestRow.manifest_id),
    projectId: ProjectId.make(manifestRow.project_id),
    proposalFormationRunIds,
    proposalFormationFixtureIds,
    heldOutEvalRunIds,
    heldOutEvalFixtureIds,
    canaryProjectIds,
    members,
    manifestSha256: Sha256Hex.make(manifestRow.manifest_sha256),
    createdAtMs: manifestRow.created_at_ms,
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const createDisjointSplit: DataSplitPort["Service"]["createDisjointSplit"] = Effect.fn(
    "DataSplitRegistry.createDisjointSplit",
  )(function* (input: CreateDisjointSplitInput) {
    const projectIdTrimmed = input.projectId.trim();
    if (projectIdTrimmed.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        message: "Data split projectId must be non-empty.",
      });
    }

    if (input.proposalFormationRunIds.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "Data split requires at least one proposal_formation run ID.",
      });
    }

    if (input.heldOutEvalRunIds.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "Data split requires at least one held_out_eval run ID.",
      });
    }

    if (input.canaryProjectIds.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "Data split must designate at least one canary_project ID.",
      });
    }

    const createdAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const formationFixtures = input.proposalFormationFixtureIds ?? [];
    const heldOutFixtures = input.heldOutEvalFixtureIds ?? [];

    const candidateEntries: ReadonlyArray<readonly [SplitEntityKind, string, DataSplitRole]> = [
      ...input.proposalFormationRunIds.map((id) => ["run", id, "proposal_formation"] as const),
      ...formationFixtures.map((id) => ["fixture", id, "proposal_formation"] as const),
      ...input.heldOutEvalRunIds.map((id) => ["run", id, "held_out_eval"] as const),
      ...heldOutFixtures.map((id) => ["fixture", id, "held_out_eval"] as const),
      ...input.canaryProjectIds.map((id) => ["project", id, "canary_project"] as const),
    ];

    const seenRoleByEntity = new Map<string, DataSplitRole>();
    const members: Array<SplitMemberEntry> = [];

    for (const [entityKind, rawEntityId, role] of candidateEntries) {
      const trimmed = rawEntityId.trim();
      if (trimmed.length === 0) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message: `Empty ${entityKind} identifier in ${role}.`,
        });
      }
      // Evaluation outcomes identify cases by ID alone, regardless of run or fixture kind.
      const key = `${entityKind === "project" ? "project" : "case"}:${trimmed}`;
      const existingRole = seenRoleByEntity.get(key);
      if (existingRole !== undefined) {
        return yield* new FactoryImprovementError({
          reason: "split_overlap_rejected",
          projectId: input.projectId,
          message: `Entity ${key} appears in both ${existingRole} and ${role} (3-way splits must be strictly disjoint).`,
        });
      }
      seenRoleByEntity.set(key, role);
      members.push({
        entityKind,
        entityId: TrimmedNonEmptyString.make(trimmed),
        role,
      });
    }

    const manifestSha256 = computeSplitManifestSha256(input.projectId, members);
    const splitManifestId = SplitManifestId.make(
      `split:${manifestSha256.slice(0, 12)}-${NodeCrypto.randomUUID().slice(0, 8)}`,
    );

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // S4-19: Enforce cross-manifest disjointness per project so a held_out_eval run/fixture
          // can never be re-split into proposal_formation (or vice versa) in a later manifest.
          const existingAssignments = yield* sql<{
            readonly entity_kind: SplitEntityKind;
            readonly entity_id: string;
            readonly role: DataSplitRole;
          }>`
            SELECT DISTINCT sm.entity_kind, sm.entity_id, sm.role
            FROM factory_eval_split_members sm
            INNER JOIN factory_eval_split_manifests m ON m.manifest_id = sm.manifest_id
            WHERE m.project_id = ${input.projectId}
              AND sm.entity_kind IN ('run', 'fixture')
          `;
          const priorRoleByEntity = new Map<string, DataSplitRole>();
          for (const row of existingAssignments) {
            priorRoleByEntity.set(row.entity_id, row.role);
          }

          for (const member of members) {
            if (member.entityKind === "project") continue;
            const entityKey = `${member.entityKind}:${member.entityId}`;
            const priorRole = priorRoleByEntity.get(member.entityId);
            if (priorRole !== undefined && priorRole !== member.role) {
              return yield* new FactoryImprovementError({
                reason: "split_overlap_rejected",
                projectId: input.projectId,
                message: `Entity ${entityKey} was previously assigned to ${priorRole} in project ${input.projectId} and cannot be reassigned to ${member.role}.`,
              });
            }
          }

          yield* sql`
            INSERT INTO factory_eval_split_manifests (
              manifest_id, project_id, manifest_sha256, created_at_ms
            ) VALUES (
              ${splitManifestId}, ${input.projectId}, ${manifestSha256}, ${createdAtMs}
            )
          `;

          for (const member of members) {
            yield* sql`
              INSERT INTO factory_eval_split_members (
                manifest_id, entity_kind, entity_id, role
              ) VALUES (
                ${splitManifestId}, ${member.entityKind}, ${member.entityId}, ${member.role}
              )
            `;
          }
        }),
      )
      .pipe(Effect.mapError(mapSplitStoreError("Insert disjoint split manifest", input.projectId)));

    return {
      splitManifestId,
      projectId: input.projectId,
      proposalFormationRunIds: input.proposalFormationRunIds.map((id) =>
        FactoryRunId.make(id.trim()),
      ),
      proposalFormationFixtureIds: formationFixtures.map((id) =>
        TrimmedNonEmptyString.make(id.trim()),
      ),
      heldOutEvalRunIds: input.heldOutEvalRunIds.map((id) => FactoryRunId.make(id.trim())),
      heldOutEvalFixtureIds: heldOutFixtures.map((id) => TrimmedNonEmptyString.make(id.trim())),
      canaryProjectIds: input.canaryProjectIds.map((id) => ProjectId.make(id.trim())),
      members,
      manifestSha256,
      createdAtMs,
    } satisfies SplitManifestView;
  });

  const getSplit: DataSplitPort["Service"]["getSplit"] = Effect.fn("DataSplitRegistry.getSplit")(
    function* (manifestId) {
      const manifestRows = yield* sql<SplitManifestRow>`
        SELECT manifest_id, project_id, manifest_sha256, created_at_ms
        FROM factory_eval_split_manifests
        WHERE manifest_id = ${manifestId}
        LIMIT 1
      `.pipe(Effect.mapError(mapSplitStoreError("Load split manifest")));

      const manifestRow = manifestRows[0];
      if (manifestRow === undefined) {
        return Option.none();
      }

      const memberRows = yield* sql<SplitMemberRow>`
        SELECT manifest_id, entity_kind, entity_id, role
        FROM factory_eval_split_members
        WHERE manifest_id = ${manifestId}
        ORDER BY member_id ASC
      `.pipe(
        Effect.mapError(
          mapSplitStoreError("Load split members", ProjectId.make(manifestRow.project_id)),
        ),
      );

      return Option.some(buildManifestView(manifestRow, memberRows));
    },
  );

  const assertEntityInRole: DataSplitPort["Service"]["assertEntityInRole"] = Effect.fn(
    "DataSplitRegistry.assertEntityInRole",
  )(function* (manifestId, entityKind, entityId, expectedRole) {
    const manifestRows = yield* sql<{ readonly project_id: string }>`
      SELECT project_id
      FROM factory_eval_split_manifests
      WHERE manifest_id = ${manifestId}
      LIMIT 1
    `.pipe(Effect.mapError(mapSplitStoreError("Verify split manifest exists")));

    const manifestRow = manifestRows[0];
    if (manifestRow === undefined) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        message: `Split manifest ${manifestId} not found.`,
      });
    }

    const projectId = ProjectId.make(manifestRow.project_id);
    const trimmedEntityId = entityId.trim();

    const memberRows = yield* sql<{ readonly role: DataSplitRole }>`
      SELECT role
      FROM factory_eval_split_members
      WHERE manifest_id = ${manifestId}
        AND entity_kind = ${entityKind}
        AND entity_id = ${trimmedEntityId}
      LIMIT 1
    `.pipe(Effect.mapError(mapSplitStoreError("Check split entity role", projectId)));

    const foundRole = memberRows[0]?.role;
    if (foundRole === undefined || foundRole !== expectedRole) {
      return yield* new FactoryImprovementError({
        reason: "split_role_mismatch",
        projectId,
        message: `Entity ${entityKind}:${trimmedEntityId} is not assigned to ${expectedRole} in split ${manifestId} (found: ${foundRole ?? "unassigned"}).`,
      });
    }
  });

  return DataSplitPort.of({
    createDisjointSplit,
    getSplit,
    assertEntityInRole,
  });
});

export const layer: Layer.Layer<DataSplitPort, never, SqlClient.SqlClient> = Layer.effect(
  DataSplitPort,
  make,
);
