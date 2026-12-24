import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  PreviewBinaryProvenance,
  PreviewCard,
  PreviewCardId,
  type PreviewArtifactKind,
  type PreviewEdgeState,
} from "@t3tools/contracts/factoryPreview";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import {
  type MarkPreviewEdgeStateInput,
  PreviewStoreError,
  PreviewStorePort,
} from "./PreviewStorePort.ts";

interface PreviewCardRow {
  readonly card_id: string;
  readonly request_id: string;
  readonly run_id: string;
  readonly step_id: string;
  readonly intent_revision: number;
  readonly artifact_kind: PreviewArtifactKind;
  readonly artifact_identity: string;
  readonly tested_head: string;
  readonly build_id: string;
  readonly binary_provenance_json: string;
  readonly effect_key: string;
  readonly state: PreviewEdgeState;
  readonly remote_ref: string | null;
  readonly preview_url: string | null;
  readonly expires_at_ms: number | null;
  readonly edge_detail: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

const provenanceJson = Schema.fromJsonString(PreviewBinaryProvenance);
const encodeProvenanceJson = Schema.encodeSync(provenanceJson);
const decodeProvenanceJson = Schema.decodeSync(provenanceJson);
const decodePreviewCard = Schema.decodeUnknownSync(PreviewCard);
const isPreviewStoreError = Schema.is(PreviewStoreError);

const mapSqlError = (error: unknown): PreviewStoreError =>
  isPreviewStoreError(error)
    ? error
    : new PreviewStoreError({
        reason: "store",
        message: SqlError.isSqlError(error) ? error.message : String(error),
      });

const rowToCard = (row: PreviewCardRow): PreviewCard => ({
  cardId: PreviewCardId.make(row.card_id),
  requestId: FactoryRequestId.make(row.request_id),
  runId: FactoryRunId.make(row.run_id),
  stepId: FactoryStepId.make(row.step_id),
  intentRevision: FactoryIntentRevision.make(row.intent_revision),
  artifactKind: row.artifact_kind,
  artifactIdentity: TrimmedNonEmptyString.make(row.artifact_identity),
  testedHead: TrimmedNonEmptyString.make(row.tested_head),
  buildId: TrimmedNonEmptyString.make(row.build_id),
  binaryProvenance: decodeProvenanceJson(row.binary_provenance_json),
  effectKey: SteeringEffectKey.make(row.effect_key),
  state: row.state,
  remoteRef: row.remote_ref === null ? null : TrimmedNonEmptyString.make(row.remote_ref),
  previewUrl: row.preview_url === null ? null : TrimmedNonEmptyString.make(row.preview_url),
  expiresAtMs: row.expires_at_ms,
  edgeDetail: row.edge_detail,
  createdAtMs: row.created_at_ms,
  updatedAtMs: row.updated_at_ms,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const upsertCard: PreviewStorePort["Service"]["upsertCard"] = Effect.fn(
    "PreviewStore.upsertCard",
  )(function* (input) {
    const card = yield* Effect.try({
      try: () => decodePreviewCard(input),
      catch: (cause) =>
        new PreviewStoreError({
          reason: "invalid_card",
          message: `Invalid preview card payload: ${String(cause)}`,
        }),
    });
    const serializedProvenance = encodeProvenanceJson(card.binaryProvenance);
    const [persisted] = yield* sql<{ readonly created_at_ms: number }>`
      INSERT INTO factory_preview_cards (
        card_id, request_id, run_id, step_id, intent_revision,
        artifact_kind, artifact_identity, tested_head, build_id,
        binary_provenance_json, effect_key, state,
        remote_ref, preview_url, expires_at_ms, edge_detail,
        created_at_ms, updated_at_ms
      ) VALUES (
        ${card.cardId}, ${card.requestId}, ${card.runId}, ${card.stepId}, ${card.intentRevision},
        ${card.artifactKind}, ${card.artifactIdentity}, ${card.testedHead}, ${card.buildId},
        ${serializedProvenance}, ${card.effectKey}, ${card.state},
        ${card.remoteRef}, ${card.previewUrl}, ${card.expiresAtMs}, ${card.edgeDetail},
        ${card.createdAtMs}, ${card.updatedAtMs}
      )
      ON CONFLICT (card_id) DO UPDATE SET
        artifact_identity = excluded.artifact_identity,
        binary_provenance_json = excluded.binary_provenance_json,
        state = excluded.state,
        remote_ref = excluded.remote_ref,
        preview_url = excluded.preview_url,
        expires_at_ms = excluded.expires_at_ms,
        edge_detail = excluded.edge_detail,
        updated_at_ms = excluded.updated_at_ms
      WHERE request_id = excluded.request_id AND run_id = excluded.run_id
        AND step_id = excluded.step_id AND intent_revision = excluded.intent_revision
        AND artifact_kind = excluded.artifact_kind AND effect_key = excluded.effect_key
        AND tested_head = excluded.tested_head AND build_id = excluded.build_id
      RETURNING created_at_ms
    `.pipe(Effect.mapError(mapSqlError));
    if (!persisted) {
      return yield* new PreviewStoreError({
        reason: "invalid_card",
        message: `Preview card ${card.cardId} belongs to another candidate or effect.`,
      });
    }
    return { ...card, createdAtMs: persisted.created_at_ms };
  });

  const listByRequest: PreviewStorePort["Service"]["listByRequest"] = Effect.fn(
    "PreviewStore.listByRequest",
  )(function* (requestId) {
    const rows = yield* sql<PreviewCardRow>`
      SELECT
        card_id, request_id, run_id, step_id, intent_revision,
        artifact_kind, artifact_identity, tested_head, build_id,
        binary_provenance_json, effect_key, state,
        remote_ref, preview_url, expires_at_ms, edge_detail,
        created_at_ms, updated_at_ms
      FROM factory_preview_cards
      WHERE request_id = ${requestId}
      ORDER BY created_at_ms ASC, card_id ASC
    `.pipe(Effect.mapError(mapSqlError));
    return yield* Effect.try({
      try: () => rows.map(rowToCard),
      catch: mapSqlError,
    });
  });

  const getCard: PreviewStorePort["Service"]["getCard"] = Effect.fn("PreviewStore.getCard")(
    function* (cardId) {
      const [row] = yield* sql<PreviewCardRow>`
        SELECT
          card_id, request_id, run_id, step_id, intent_revision,
          artifact_kind, artifact_identity, tested_head, build_id,
          binary_provenance_json, effect_key, state,
          remote_ref, preview_url, expires_at_ms, edge_detail,
          created_at_ms, updated_at_ms
        FROM factory_preview_cards
        WHERE card_id = ${cardId}
        LIMIT 1
      `.pipe(Effect.mapError(mapSqlError));
      if (row === undefined) return Option.none();
      return yield* Effect.try({
        try: () => Option.some(rowToCard(row)),
        catch: mapSqlError,
      });
    },
  );

  const markEdgeState: PreviewStorePort["Service"]["markEdgeState"] = Effect.fn(
    "PreviewStore.markEdgeState",
  )(function* (input: MarkPreviewEdgeStateInput) {
    const existingOpt = yield* getCard(input.cardId);
    if (Option.isNone(existingOpt)) {
      return yield* new PreviewStoreError({
        reason: "not_found",
        message: `Preview card ${input.cardId} not found.`,
      });
    }
    const existing = existingOpt.value;
    const nowMs = input.updatedAtMs ?? (yield* Clock.currentTimeMillis);
    const updated: PreviewCard = {
      ...existing,
      state: input.state,
      edgeDetail: input.detail,
      remoteRef:
        input.remoteRef === undefined
          ? existing.remoteRef
          : input.remoteRef === null
            ? null
            : TrimmedNonEmptyString.make(input.remoteRef),
      previewUrl:
        input.previewUrl === undefined
          ? existing.previewUrl
          : input.previewUrl === null
            ? null
            : TrimmedNonEmptyString.make(input.previewUrl),
      expiresAtMs: input.expiresAtMs === undefined ? existing.expiresAtMs : input.expiresAtMs,
      updatedAtMs: nowMs,
    };
    return yield* upsertCard(updated);
  });

  return PreviewStorePort.of({
    upsertCard,
    listByRequest,
    getCard,
    markEdgeState,
  });
});

/** Live SQLite-backed implementation of Wave 0 `PreviewStorePort`. */
export const layer: Layer.Layer<PreviewStorePort, never, SqlClient.SqlClient> = Layer.effect(
  PreviewStorePort,
  make,
);
