import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { contentHash, type PromptTemplate, type PromptTemplateId } from "./promptTemplates.ts";

export class SteeringTemplateUseConflict extends Schema.TaggedError<SteeringTemplateUseConflict>()(
  "SteeringTemplateUseConflict",
  { runId: Schema.String, templateId: Schema.String },
) {
  override get message(): string {
    return `Run ${this.runId} already recorded a different version of ${this.templateId}.`;
  }
}

export class SteeringTemplateUseStoreError extends Schema.TaggedError<SteeringTemplateUseStoreError>()(
  "SteeringTemplateUseStoreError",
  { runId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Template use store failed for run ${this.runId}.`;
  }
}

export interface TemplateUse {
  readonly templateId: PromptTemplateId;
  readonly version: number;
  readonly contentHash: string;
}

/** B1-8: which template versions a run used, recorded before the run's prompt is sent. */
export class SteeringTemplateUses extends Context.Service<
  SteeringTemplateUses,
  {
    readonly record: (input: {
      readonly runId: string;
      readonly template: PromptTemplate;
    }) => Effect.Effect<void, SteeringTemplateUseConflict | SteeringTemplateUseStoreError>;
    readonly usedBy: (
      runId: string,
    ) => Effect.Effect<ReadonlyArray<TemplateUse>, SteeringTemplateUseStoreError>;
  }
>()("t3/factory/steering/templates/SteeringTemplateUses") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const record: SteeringTemplateUses["Service"]["record"] = Effect.fn(
    "SteeringTemplateUses.record",
  )(function* ({ runId, template }) {
    const hash = contentHash(template);
    const now = DateTime.formatIso(yield* DateTime.now);
    const [row] = yield* sql<{ readonly version: number; readonly content_hash: string }>`
      INSERT INTO factory_steering_template_uses
        (run_id, template_id, version, content_hash, recorded_at)
      VALUES (${runId}, ${template.id}, ${template.version}, ${hash}, ${now})
      ON CONFLICT (run_id, template_id) DO UPDATE SET run_id = excluded.run_id
      RETURNING version, content_hash
    `.pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(new SteeringTemplateUseStoreError({ runId, cause })),
      }),
    );
    if (row === undefined || row.version !== template.version || row.content_hash !== hash) {
      return yield* new SteeringTemplateUseConflict({ runId, templateId: template.id });
    }
  });

  const usedBy: SteeringTemplateUses["Service"]["usedBy"] = Effect.fn(
    "SteeringTemplateUses.usedBy",
  )(function* (runId) {
    const rows = yield* sql<{
      readonly template_id: PromptTemplateId;
      readonly version: number;
      readonly content_hash: string;
    }>`
      SELECT template_id, version, content_hash FROM factory_steering_template_uses
      WHERE run_id = ${runId} ORDER BY template_id
    `.pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(new SteeringTemplateUseStoreError({ runId, cause })),
      }),
    );
    return rows.map((row) => ({
      templateId: row.template_id,
      version: row.version,
      contentHash: row.content_hash,
    }));
  });

  return SteeringTemplateUses.of({ record, usedBy });
});

export const layer = Layer.effect(SteeringTemplateUses, make);
