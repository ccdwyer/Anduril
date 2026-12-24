import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { AuditEventCategory, AuditEventRecord } from "@t3tools/contracts/factoryCompliance";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class AuditLogPortError extends Schema.TaggedError<AuditLogPortError>()(
  "AuditLogPortError",
  {
    reason: Schema.Literals(["invalid_input", "hash_chain_broken", "store"]),
    message: Schema.String,
  },
) {}

export interface AppendAuditEventInput {
  readonly actorId: SteeringAuthorId;
  readonly projectId: ProjectId | null;
  readonly category: AuditEventCategory;
  readonly entityId: string;
  readonly summary: string;
  readonly payloadSha256: Sha256Hex;
  readonly createdAtMs?: number;
}

export interface QueryAuditLogFilter {
  readonly projectId?: ProjectId;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId>;
  readonly actorId?: SteeringAuthorId;
  readonly category?: AuditEventCategory;
  readonly entityId?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly afterSeq?: number;
  readonly limit?: number;
}

export interface AuditHashChainVerification {
  readonly valid: boolean;
  readonly checkedCount: number;
  readonly brokenAtSeq: number | null;
  readonly reason: string | null;
}

/**
 * E-11 port: append-only, tamper-evident hash-chained compliance audit ledger.
 */
export class AuditLogPort extends Context.Service<
  AuditLogPort,
  {
    readonly append: (
      event: AppendAuditEventInput,
    ) => Effect.Effect<AuditEventRecord, AuditLogPortError>;
    readonly query: (
      filter?: QueryAuditLogFilter,
    ) => Effect.Effect<ReadonlyArray<AuditEventRecord>, AuditLogPortError>;
    readonly verifyHashChain: () => Effect.Effect<AuditHashChainVerification, AuditLogPortError>;
  }
>()("t3/factory/ops/audit/AuditLogPort") {}
