// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generates unique proposal IDs.
import * as NodeCrypto from "node:crypto";

import {
  FactoryImprovementError,
  FactoryRunId,
  FailureClusterId,
  type ImprovementProposal,
  ProjectId,
  type PromotionScope,
  ProposalId,
  type ProposalTargetKind,
  Sha256Hex,
  SplitManifestId,
  type SplitManifestView,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { DataSplitPort } from "../../f/ports/DataSplitPort.ts";
import { FailureMiningPort } from "../../f/ports/FailureMiningPort.ts";
import { type CreateProposalInput, ProposalStorePort } from "../../f/ports/ProposalStorePort.ts";
import { collectJsonStringLeaves, verifyProposalSanitization } from "./ProposalSanitizer.ts";

const isImprovementError = Schema.is(FactoryImprovementError);

const CandidatePatchJsonCodec = Schema.fromJsonString(Schema.Json);
const encodeCandidatePatchJson = Schema.encodeEffect(CandidatePatchJsonCodec);
const decodeCandidatePatchJson = Schema.decodeUnknownEffect(CandidatePatchJsonCodec);

const SourceRunIdsJsonCodec = Schema.fromJsonString(Schema.Array(FactoryRunId));
const encodeSourceRunIdsJson = Schema.encodeEffect(SourceRunIdsJsonCodec);
const decodeSourceRunIdsJson = Schema.decodeUnknownEffect(SourceRunIdsJsonCodec);

const SELF_BLESSING_EVALUATOR_PATTERNS: ReadonlyArray<RegExp> = [
  /verifier[._/\s-]?evaluator/i,
  /offline[._/\s-]?eval(?:uator)?/i,
  /verdict[._/\s-]?engine/i,
  /eval[._/\s-]?grader/i,
  /grading[._/\s-]?(?:mode|rubric|logic|engine|policy)/i,
  /(?:eval|verifier|grading|scoring)[._/\s-]?rubric/i,
  /rubric\.json/i,
  /(?:eval|verifier)[._/\s-]?scoring/i,
  /self[._/\s-]?eval/i,
  /held[._/\s-]?out(?:[._/\s-]?eval)?/i,
  /judg(?:e|ing)[._/\s-]?fixture/i,
];

/** Built-in evaluator/reviewer prompt templates that cannot be rewritten by automated improvement proposals (S4-10). */
const PROTECTED_EVALUATOR_TEMPLATE_REF_PATTERN =
  /^(?:(?:prompts|templates|factory)[/._:-])*(?:verifier|reviewer)(?:[/._:-].*)?$/i;

const escapeRegExp = (literal: string): string => literal.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

const matchesIdentifierBoundary = (text: string, identifier: string): boolean => {
  const normalizedText = text.normalize("NFKC");
  const trimmed = identifier.normalize("NFKC").trim();
  if (trimmed.length === 0) return false;
  if (normalizedText.toLowerCase() === trimmed.toLowerCase()) return true;
  const boundaryPattern = new RegExp(
    `(?:^|[^A-Za-z0-9_-])${escapeRegExp(trimmed)}(?:$|[^A-Za-z0-9_-])`,
    "i",
  );
  return boundaryPattern.test(normalizedText);
};

/**
 * Hard anti-self-blessing guard (`F-6`, `S4-10`): blocks held-out run/fixture leakage across all
 * patch leaves (NFKC case-insensitive), built-in verifier/reviewer templates, and evaluator logic.
 */
const detectSelfBlessingViolation = (params: {
  readonly targetKind: ProposalTargetKind;
  readonly targetRef: string;
  readonly title?: string;
  readonly rationale?: string;
  readonly candidatePatchJson: Schema.Json;
  readonly manifest: SplitManifestView;
}): string | null => {
  const targetRef = params.targetRef.normalize("NFKC").trim();

  // Guard 0: Refuse proposals targeting built-in verifier or reviewer prompt templates.
  if (
    params.targetKind === "prompt_template" &&
    PROTECTED_EVALUATOR_TEMPLATE_REF_PATTERN.test(targetRef)
  ) {
    return `Proposal targetRef '${targetRef}' targets protected built-in verifier/reviewer prompt template.`;
  }

  const heldOutFixtureIds = new Set<string>([
    ...params.manifest.heldOutEvalFixtureIds,
    ...params.manifest.members
      .filter((member) => member.role === "held_out_eval" && member.entityKind === "fixture")
      .map((member) => member.entityId),
  ]);

  const heldOutRunIds = new Set<string>([
    ...params.manifest.heldOutEvalRunIds,
    ...params.manifest.members
      .filter((member) => member.role === "held_out_eval" && member.entityKind === "run")
      .map((member) => member.entityId),
  ]);

  const patchLeaves = collectJsonStringLeaves(params.candidatePatchJson, "candidatePatchJson");
  const allTextFields = [
    ...(params.title !== undefined ? [{ location: "title", text: params.title }] : []),
    ...(params.rationale !== undefined ? [{ location: "rationale", text: params.rationale }] : []),
    ...patchLeaves,
  ];

  // Guard 1: Targeting or referencing ANY held-out fixture OR held-out run across ALL targetKinds.
  for (const fixtureId of heldOutFixtureIds) {
    if (matchesIdentifierBoundary(targetRef, fixtureId)) {
      return `Proposal targetRef '${targetRef}' targets held_out_eval fixture '${fixtureId}'.`;
    }
    for (const field of allTextFields) {
      if (matchesIdentifierBoundary(field.text, fixtureId)) {
        return `Proposal ${field.location} references held_out_eval fixture '${fixtureId}'.`;
      }
    }
  }

  for (const runId of heldOutRunIds) {
    if (matchesIdentifierBoundary(targetRef, runId)) {
      return `Proposal targetRef '${targetRef}' targets held_out_eval run '${runId}'.`;
    }
    for (const field of allTextFields) {
      if (matchesIdentifierBoundary(field.text, runId)) {
        return `Proposal ${field.location} references held_out_eval run '${runId}'.`;
      }
    }
  }

  // Guard 2: Targeting verifier evaluator / grading / scoring / rubric / verdict engine / self-eval logic
  // via either targetRef or candidatePatchJson.
  for (const pattern of SELF_BLESSING_EVALUATOR_PATTERNS) {
    if (pattern.test(targetRef)) {
      return `Proposal targetRef '${targetRef}' targets restricted verifier evaluator/grading logic.`;
    }
    for (const leaf of patchLeaves) {
      const normalizedLeaf = leaf.text.normalize("NFKC");
      if (pattern.test(normalizedLeaf)) {
        return `Proposal candidatePatchJson at ${leaf.location} targets restricted verifier evaluator/grading logic.`;
      }
    }
  }

  return null;
};

interface ProposalRow {
  readonly proposal_id: string;
  readonly project_id: string;
  readonly cluster_id: string;
  readonly split_manifest_id: string;
  readonly target_kind: ProposalTargetKind;
  readonly target_ref: string;
  readonly title: string | null;
  readonly rationale: string | null;
  readonly candidate_patch_json: string;
  readonly source_run_ids_json: string;
  readonly requested_scope: PromotionScope;
  readonly sanitization_verified: number;
  readonly sanitization_digest_sha256: string;
  readonly created_by: string;
  readonly created_at_ms: number;
}

const mapProposalStoreError =
  (operation: string, projectId?: ProjectId) =>
  (cause: unknown): FactoryImprovementError =>
    isImprovementError(cause)
      ? cause
      : new FactoryImprovementError({
          reason: "store",
          ...(projectId !== undefined ? { projectId } : {}),
          message: `${operation} failed: ${String(cause)}`,
        });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const dataSplit = yield* DataSplitPort;
  const failureMining = yield* FailureMiningPort;

  const rowToProposal = Effect.fn("ProposalService.rowToProposal")(function* (row: ProposalRow) {
    const projectId = ProjectId.make(row.project_id);
    const candidatePatchJson = yield* decodeCandidatePatchJson(row.candidate_patch_json).pipe(
      Effect.mapError(
        mapProposalStoreError(`Decode candidatePatchJson for ${row.proposal_id}`, projectId),
      ),
    );
    const sourceRunIds = yield* decodeSourceRunIdsJson(row.source_run_ids_json).pipe(
      Effect.mapError(
        mapProposalStoreError(`Decode sourceRunIds for ${row.proposal_id}`, projectId),
      ),
    );

    if (row.sanitization_verified !== 1) {
      return yield* new FactoryImprovementError({
        reason: "sanitization_failed",
        projectId,
        message: `Persisted proposal ${row.proposal_id} is not marked sanitization_verified=1.`,
      });
    }

    return {
      proposalId: ProposalId.make(row.proposal_id),
      projectId,
      clusterId: FailureClusterId.make(row.cluster_id),
      splitManifestId: SplitManifestId.make(row.split_manifest_id),
      targetKind: row.target_kind,
      targetRef: TrimmedNonEmptyString.make(row.target_ref),
      ...(row.title !== null && row.title.trim().length > 0
        ? { title: TrimmedNonEmptyString.make(row.title) }
        : {}),
      ...(row.rationale !== null ? { rationale: row.rationale } : {}),
      candidatePatchJson,
      sourceRunIds: [...sourceRunIds],
      requestedScope: row.requested_scope,
      sanitizationVerified: true as const,
      sanitizationDigestSha256: Sha256Hex.make(row.sanitization_digest_sha256),
      createdBy: SteeringAuthorId.make(row.created_by),
      createdAtMs: row.created_at_ms,
    } satisfies ImprovementProposal;
  });

  const createProposal: ProposalStorePort["Service"]["createProposal"] = Effect.fn(
    "ProposalService.createProposal",
  )(function* (input: CreateProposalInput) {
    const createdAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const targetRef = input.targetRef.trim();

    if (targetRef.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "Proposal targetRef must be non-empty.",
      });
    }

    if (input.sourceRunIds.length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "Proposal must cite at least one sourceRunId from proposal_formation.",
      });
    }

    if (input.createdBy.trim().length === 0) {
      return yield* new FactoryImprovementError({
        reason: "invalid_input",
        projectId: input.projectId,
        message: "Proposal createdBy must be non-empty.",
      });
    }

    // 1. Validate cluster exists inside input.projectId and load its member run IDs.
    const clusterResult = yield* failureMining.getClusterRuns(input.projectId, input.clusterId);
    const clusterRunIds = new Set<string>([
      ...clusterResult.cluster.sourceRunIds,
      ...clusterResult.runs.map((run) => run.runId),
    ]);

    // 2. Validate split manifest exists and belongs to input.projectId.
    const manifestOpt = yield* dataSplit.getSplit(input.splitManifestId);
    if (Option.isNone(manifestOpt) || manifestOpt.value.projectId !== input.projectId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Split manifest ${input.splitManifestId} not found in project ${input.projectId}.`,
      });
    }
    const manifest = manifestOpt.value;

    const trimmedTitle =
      input.title !== undefined && input.title.trim().length > 0 ? input.title.trim() : undefined;

    // 3. Hard anti-self-blessing guard (F-6, S4-10).
    const selfBlessingViolation = detectSelfBlessingViolation({
      targetKind: input.targetKind,
      targetRef,
      ...(trimmedTitle !== undefined ? { title: trimmedTitle } : {}),
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      candidatePatchJson: input.candidatePatchJson,
      manifest,
    });
    if (selfBlessingViolation !== null) {
      return yield* new FactoryImprovementError({
        reason: "self_blessing_refused",
        projectId: input.projectId,
        message: `Anti-self-blessing guard refused proposal: ${selfBlessingViolation}`,
      });
    }

    // 4. Validate EVERY sourceRunId belongs strictly to `proposal_formation` AND is a member of the cluster.
    for (const runId of input.sourceRunIds) {
      yield* dataSplit.assertEntityInRole(
        input.splitManifestId,
        "run",
        runId,
        "proposal_formation",
      );
      if (!clusterRunIds.has(runId)) {
        return yield* new FactoryImprovementError({
          reason: "self_blessing_refused",
          projectId: input.projectId,
          message: `Proposal sourceRunId '${runId}' is not a member of failure cluster ${input.clusterId}.`,
        });
      }
    }

    // 5. Run mandatory PII/secret/local-path/project-ID sanitization before persistence.
    const sanitization = yield* verifyProposalSanitization({
      projectId: input.projectId,
      requestedScope: input.requestedScope,
      targetRef,
      ...(trimmedTitle !== undefined ? { title: trimmedTitle } : {}),
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      candidatePatchJson: input.candidatePatchJson,
    });

    if (sanitization.sanitized !== true) {
      return yield* new FactoryImprovementError({
        reason: "sanitization_failed",
        projectId: input.projectId,
        message: "Proposal sanitization did not complete cleanly.",
      });
    }
    const sanitizationVerified = true as const;
    const sanitizationFlag = 1;

    const proposalId = ProposalId.make(
      `prop:${sanitization.digestSha256.slice(0, 12)}-${NodeCrypto.randomUUID().slice(0, 8)}`,
    );

    const encodedPatchJson = yield* encodeCandidatePatchJson(input.candidatePatchJson).pipe(
      Effect.mapError(mapProposalStoreError("Encode candidatePatchJson", input.projectId)),
    );
    const encodedSourceRunIdsJson = yield* encodeSourceRunIdsJson([...input.sourceRunIds]).pipe(
      Effect.mapError(mapProposalStoreError("Encode sourceRunIds", input.projectId)),
    );

    yield* sql`
      INSERT INTO factory_improvement_proposals (
        proposal_id, project_id, cluster_id, split_manifest_id, target_kind, target_ref,
        title, rationale, candidate_patch_json, source_run_ids_json, requested_scope,
        sanitization_verified, sanitization_digest_sha256, created_by, created_at_ms
      ) VALUES (
        ${proposalId}, ${input.projectId}, ${input.clusterId}, ${input.splitManifestId},
        ${input.targetKind}, ${targetRef}, ${trimmedTitle ?? null}, ${input.rationale ?? null},
        ${encodedPatchJson}, ${encodedSourceRunIdsJson}, ${input.requestedScope},
        ${sanitizationFlag}, ${sanitization.digestSha256}, ${input.createdBy}, ${createdAtMs}
      )
    `.pipe(Effect.mapError(mapProposalStoreError("Insert improvement proposal", input.projectId)));

    return {
      proposalId,
      projectId: input.projectId,
      clusterId: input.clusterId,
      splitManifestId: input.splitManifestId,
      targetKind: input.targetKind,
      targetRef: TrimmedNonEmptyString.make(targetRef),
      ...(trimmedTitle !== undefined ? { title: TrimmedNonEmptyString.make(trimmedTitle) } : {}),
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      candidatePatchJson: input.candidatePatchJson,
      sourceRunIds: [...input.sourceRunIds],
      requestedScope: input.requestedScope,
      sanitizationVerified,
      sanitizationDigestSha256: sanitization.digestSha256,
      createdBy: input.createdBy,
      createdAtMs,
    } satisfies ImprovementProposal;
  });

  const getProposal: ProposalStorePort["Service"]["getProposal"] = Effect.fn(
    "ProposalService.getProposal",
  )(function* (proposalId) {
    const rows = yield* sql<ProposalRow>`
      SELECT proposal_id, project_id, cluster_id, split_manifest_id, target_kind, target_ref,
             title, rationale, candidate_patch_json, source_run_ids_json, requested_scope,
             sanitization_verified, sanitization_digest_sha256, created_by, created_at_ms
      FROM factory_improvement_proposals
      WHERE proposal_id = ${proposalId}
      LIMIT 1
    `.pipe(Effect.mapError(mapProposalStoreError("Load improvement proposal")));

    const row = rows[0];
    if (row === undefined) {
      return Option.none();
    }
    return Option.some(yield* rowToProposal(row));
  });

  const listProposals: ProposalStorePort["Service"]["listProposals"] = Effect.fn(
    "ProposalService.listProposals",
  )(function* (projectId, clusterId) {
    const clusterFilter = clusterId ?? null;
    const rows = yield* sql<ProposalRow>`
      SELECT proposal_id, project_id, cluster_id, split_manifest_id, target_kind, target_ref,
             title, rationale, candidate_patch_json, source_run_ids_json, requested_scope,
             sanitization_verified, sanitization_digest_sha256, created_by, created_at_ms
      FROM factory_improvement_proposals
      WHERE project_id = ${projectId}
        AND (${clusterFilter} IS NULL OR cluster_id = ${clusterFilter})
      ORDER BY created_at_ms ASC, proposal_id ASC
    `.pipe(Effect.mapError(mapProposalStoreError("List improvement proposals", projectId)));

    const proposals: Array<ImprovementProposal> = [];
    for (const row of rows) {
      proposals.push(yield* rowToProposal(row));
    }
    return proposals;
  });

  return ProposalStorePort.of({
    createProposal,
    getProposal,
    listProposals,
  });
});

export const layer: Layer.Layer<
  ProposalStorePort,
  never,
  SqlClient.SqlClient | DataSplitPort | FailureMiningPort
> = Layer.effect(ProposalStorePort, make);
