import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryTemplateError,
  type ManagedPromptTemplateId,
  type PromptRunPin,
  PromptTemplateVersionRecord,
} from "@t3tools/contracts/factoryPromptTemplates";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PromptTemplateStorePort } from "./PromptTemplateStorePort.ts";
import { CanaryVersionOverridePort } from "../../improvement/canary/CanaryVersionOverridePort.ts";
import {
  contentHash,
  getRegisteredTemplate,
  hasInvalidVariables,
  listRegisteredTemplates,
} from "../../steering/templates/promptTemplates.ts";
import { registerB2PromptTemplates } from "../../verification/templates/b2Templates.ts";
import { sha256Hex } from "../registry/CanonicalSerializer.ts";

const maxBuiltInVersionFor = (templateId: ManagedPromptTemplateId): number =>
  listRegisteredTemplates()
    .filter((template) => template.id === templateId)
    .reduce((max, template) => Math.max(max, template.version), 0);

const isTemplateError = Schema.is(FactoryTemplateError);

export interface PromptTemplateStoreOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

interface TemplateVersionRow {
  readonly project_id: string;
  readonly template_id: ManagedPromptTemplateId;
  readonly version: number;
  readonly body: string;
  readonly content_sha256: string;
  readonly author_id: string;
  readonly note: string | null;
  readonly created_at_ms: number;
}

interface RunPinRow {
  readonly run_id: string;
  readonly project_id: string;
  readonly template_id: ManagedPromptTemplateId;
  readonly version: number;
  readonly content_sha256: string;
  readonly pinned_at_ms: number;
}

const isTemplateRecord = Schema.is(PromptTemplateVersionRecord);
const rowToTemplateRecord = (row: TemplateVersionRow) => {
  const record = {
    projectId: row.project_id,
    templateId: row.template_id,
    version: row.version,
    body: row.body,
    contentSha256: row.content_sha256,
    authorId: row.author_id,
    createdAtMs: row.created_at_ms,
    ...(row.note !== null ? { note: row.note } : {}),
  };
  if (
    !isTemplateRecord(record) ||
    sha256Hex(record.body) !== record.contentSha256 ||
    hasInvalidVariables(record.body)
  ) {
    return Effect.fail(
      new FactoryTemplateError({
        reason: "version_conflict",
        message: `Cannot verify ${row.template_id}@${row.version}. Review its content and variables before pinning.`,
      }),
    );
  }
  return Effect.succeed(record);
};

const rowToRunPin = (row: RunPinRow): PromptRunPin => ({
  runId: FactoryRunId.make(row.run_id),
  projectId: ProjectId.make(row.project_id),
  templateId: row.template_id,
  version: row.version,
  contentSha256: row.content_sha256 as Sha256Hex,
  pinnedAtMs: row.pinned_at_ms,
});

const mapTemplateStoreError =
  (operation: string) =>
  (cause: unknown): FactoryTemplateError => {
    if (isTemplateError(cause)) return cause;
    const text = String(cause);
    if (
      text.includes("UNIQUE constraint failed") ||
      text.includes("PRIMARY KEY constraint failed")
    ) {
      return new FactoryTemplateError({
        reason: "version_conflict",
        message: `${operation} conflicted with an existing immutable template version.`,
      });
    }
    return new FactoryTemplateError({
      reason: "store",
      message: `${operation} failed. Check the template store and retry.`,
    });
  };

const make = Effect.fn("PromptTemplateStore.make")(function* (
  options: PromptTemplateStoreOptions = {},
) {
  // Ensure built-in B2 templates (`reviewer`, `verifier`, `planner`) are registered alongside B1.
  registerB2PromptTemplates();

  const sql = yield* SqlClient.SqlClient;
  const constructedCanaryOverride = yield* Effect.serviceOption(CanaryVersionOverridePort);

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const listVersions: PromptTemplateStorePort["Service"]["listVersions"] = Effect.fn(
    "PromptTemplateStore.listVersions",
  )(
    function* (projectId, templateId) {
      const rows =
        templateId === undefined
          ? yield* sql<TemplateVersionRow>`
            SELECT project_id, template_id, version, body, content_sha256, author_id, note, created_at_ms
            FROM factory_prompt_template_versions
            WHERE project_id = ${projectId}
            ORDER BY template_id ASC, version ASC
          `
          : yield* sql<TemplateVersionRow>`
            SELECT project_id, template_id, version, body, content_sha256, author_id, note, created_at_ms
            FROM factory_prompt_template_versions
            WHERE project_id = ${projectId} AND template_id = ${templateId}
            ORDER BY version ASC
          `;

      return yield* Effect.forEach(rows, rowToTemplateRecord);
    },
    Effect.mapError(mapTemplateStoreError("List prompt template versions")),
  );

  const getVersion: PromptTemplateStorePort["Service"]["getVersion"] = Effect.fn(
    "PromptTemplateStore.getVersion",
  )(function* (projectId, templateId, version) {
    const rows = yield* sql<TemplateVersionRow>`
      SELECT project_id, template_id, version, body, content_sha256, author_id, note, created_at_ms
      FROM factory_prompt_template_versions
      WHERE project_id = ${projectId}
        AND template_id = ${templateId}
        AND version = ${version}
      LIMIT 1
    `.pipe(Effect.mapError(mapTemplateStoreError("Get prompt template version")));

    return rows[0] !== undefined ? Option.some(yield* rowToTemplateRecord(rows[0])) : Option.none();
  });

  const getLatestVersion: PromptTemplateStorePort["Service"]["getLatestVersion"] = Effect.fn(
    "PromptTemplateStore.getLatestVersion",
  )(function* (projectId, templateId) {
    // F-9 thin canary hook: route ONLY the canary project to the candidate version and instantly
    // revert to `rollbackPointer.previousVersion` on auto/manual rollback.
    const canaryPort = Option.orElse(
      yield* Effect.serviceOption(CanaryVersionOverridePort),
      () => constructedCanaryOverride,
    );
    if (Option.isSome(canaryPort)) {
      const overrideOpt = yield* canaryPort.value
        .resolveOverride(projectId, "prompt_template", templateId)
        .pipe(Effect.mapError(mapTemplateStoreError("Resolve canary prompt template override")));
      if (Option.isSome(overrideOpt)) {
        const override = overrideOpt.value;
        const builtIn = getRegisteredTemplate(`${templateId}@${override.version}`);
        const custom = builtIn
          ? Option.none()
          : yield* getVersion(projectId, templateId, override.version);
        const digest = builtIn
          ? contentHash(builtIn)
          : Option.isSome(custom)
            ? custom.value.contentSha256
            : undefined;
        if (
          override.canaryProjectId !== projectId ||
          override.targetKind !== "prompt_template" ||
          override.targetRef !== templateId ||
          digest !== override.contentSha256
        ) {
          return yield* new FactoryTemplateError({
            reason: "version_conflict",
            message: `Cannot verify the canary pin for ${templateId}@${override.version}. Review the rollout before retrying.`,
          });
        }
        return custom;
      }
    }

    const rows = yield* sql<TemplateVersionRow>`
      SELECT project_id, template_id, version, body, content_sha256, author_id, note, created_at_ms
      FROM factory_prompt_template_versions
      WHERE project_id = ${projectId} AND template_id = ${templateId}
      ORDER BY version DESC
      LIMIT 1
    `.pipe(Effect.mapError(mapTemplateStoreError("Get latest prompt template version")));

    return rows[0] !== undefined ? Option.some(yield* rowToTemplateRecord(rows[0])) : Option.none();
  });

  const createVersion: PromptTemplateStorePort["Service"]["createVersion"] = Effect.fn(
    "PromptTemplateStore.createVersion",
  )(function* (input) {
    const body = input.body.trim();
    if (body.length === 0) {
      return yield* new FactoryTemplateError({
        reason: "invalid_input",
        message: "Prompt template body must be non-empty.",
      });
    }

    if (hasInvalidVariables(body)) {
      return yield* new FactoryTemplateError({
        reason: "invalid_input",
        message: "Use {{name}} with letters, digits or underscores. Prototype keys are reserved.",
      });
    }

    const createdAtMs = yield* currentTimeMs(input.nowMs);
    const digest = sha256Hex(body);
    const note = input.note ?? null;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const latestRows = yield* sql<{ readonly max_version: number | null }>`
            SELECT MAX(version) AS max_version
            FROM factory_prompt_template_versions
            WHERE project_id = ${input.projectId} AND template_id = ${input.templateId}
          `;
          // S3-16: Start custom template versions at max(builtInVersion) + 1 so built-in @1 is NEVER shadowed!
          const builtInFloor = maxBuiltInVersionFor(input.templateId);
          const latest = Math.max(latestRows[0]?.max_version ?? 0, builtInFloor);
          if (input.expectedBaseVersion !== undefined && input.expectedBaseVersion !== latest) {
            if (input.expectedBaseVersion + 1 === latest) {
              const current = yield* getVersion(input.projectId, input.templateId, latest);
              if (
                Option.isSome(current) &&
                current.value.authorId === input.authorId &&
                current.value.contentSha256 === digest &&
                current.value.note === input.note
              )
                return current.value;
            }
            return yield* new FactoryTemplateError({
              reason: "version_conflict",
              message:
                "The template changed. Compare your edits with the latest version before saving.",
            });
          }
          const nextVersion = latest + 1;

          yield* sql`
            INSERT INTO factory_prompt_template_versions (
              project_id, template_id, version, body, content_sha256, author_id, note, created_at_ms
            ) VALUES (
              ${input.projectId}, ${input.templateId}, ${nextVersion}, ${body},
              ${digest}, ${input.authorId}, ${note}, ${createdAtMs}
            )
          `;

          const record: PromptTemplateVersionRecord = {
            projectId: input.projectId,
            templateId: input.templateId,
            version: nextVersion,
            body: TrimmedNonEmptyString.make(body),
            contentSha256: digest,
            authorId: input.authorId,
            createdAtMs,
            ...(note !== null ? { note } : {}),
          };
          return record;
        }),
      )
      .pipe(Effect.mapError(mapTemplateStoreError("Create prompt template version")));
  });

  const pinForRun: PromptTemplateStorePort["Service"]["pinForRun"] = Effect.fn(
    "PromptTemplateStore.pinForRun",
  )(function* (input) {
    const pinnedAtMs = yield* currentTimeMs(input.nowMs);

    // Reject conflicting duplicate templateIds in a single pin request.
    const requestedByTemplate = new Map<ManagedPromptTemplateId, number>();
    for (const spec of input.templateVersions) {
      if (!Number.isSafeInteger(spec.version) || spec.version < 1) {
        return yield* new FactoryTemplateError({
          reason: "invalid_input",
          message: `Template ${spec.templateId} version must be a positive integer; received ${spec.version}.`,
        });
      }
      const prev = requestedByTemplate.get(spec.templateId);
      if (prev !== undefined && prev !== spec.version) {
        return yield* new FactoryTemplateError({
          reason: "invalid_input",
          message: `Conflicting versions (${prev} vs ${spec.version}) requested for template ${spec.templateId} on run ${input.runId}.`,
        });
      }
      requestedByTemplate.set(spec.templateId, spec.version);
    }

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRows = yield* sql<RunPinRow>`
            SELECT run_id, project_id, template_id, version, content_sha256, pinned_at_ms
            FROM factory_prompt_run_pins
            WHERE run_id = ${input.runId}
            ORDER BY template_id ASC
          `;
          if (existingRows.length > 0) {
            if (
              existingRows.length !== requestedByTemplate.size ||
              existingRows.some(
                (row) =>
                  row.project_id !== input.projectId ||
                  requestedByTemplate.get(row.template_id) !== row.version,
              )
            ) {
              return yield* new FactoryTemplateError({
                reason: "version_conflict",
                message: "This run already has different prompt pins. Reload the original run.",
              });
            }
          }

          const pins: Array<PromptRunPin> = [];
          const sortedSpecs = [...requestedByTemplate.entries()].sort(([a], [b]) =>
            a.localeCompare(b),
          );

          for (const [templateId, version] of sortedSpecs) {
            const builtIn = getRegisteredTemplate(`${templateId}@${version}`);
            let resolvedSha: Sha256Hex | undefined =
              builtIn !== undefined ? (contentHash(builtIn) as Sha256Hex) : undefined;

            if (resolvedSha === undefined) {
              const custom = yield* getVersion(input.projectId, templateId, version);
              if (Option.isSome(custom)) resolvedSha = custom.value.contentSha256;
            }

            if (resolvedSha === undefined) {
              return yield* new FactoryTemplateError({
                reason: "not_found",
                message: `Prompt template ${templateId}@${version} not found in project ${input.projectId}.`,
              });
            }

            if (existingRows.length > 0) {
              if (
                existingRows.find((row) => row.template_id === templateId)?.content_sha256 !==
                resolvedSha
              ) {
                return yield* new FactoryTemplateError({
                  reason: "version_conflict",
                  message: `The recorded digest for ${templateId}@${version} has changed. Stop this run and review the pin.`,
                });
              }
              continue;
            }

            yield* sql`
              INSERT INTO factory_prompt_run_pins (
                run_id, project_id, template_id, version, content_sha256, pinned_at_ms
              ) VALUES (
                ${input.runId}, ${input.projectId}, ${templateId}, ${version},
                ${resolvedSha}, ${pinnedAtMs}
              )
            `;

            pins.push({
              runId: input.runId,
              projectId: input.projectId,
              templateId,
              version,
              contentSha256: resolvedSha,
              pinnedAtMs,
            });
          }

          return existingRows.length > 0 ? existingRows.map(rowToRunPin) : pins;
        }),
      )
      .pipe(Effect.mapError(mapTemplateStoreError("Pin prompt templates for run")));
  });

  const getRunPins: PromptTemplateStorePort["Service"]["getRunPins"] = Effect.fn(
    "PromptTemplateStore.getRunPins",
  )(function* (runId) {
    const rows = yield* sql<RunPinRow>`
      SELECT run_id, project_id, template_id, version, content_sha256, pinned_at_ms
      FROM factory_prompt_run_pins
      WHERE run_id = ${runId}
      ORDER BY template_id ASC
    `.pipe(Effect.mapError(mapTemplateStoreError("Get prompt template run pins")));

    return rows.map(rowToRunPin);
  });

  return PromptTemplateStorePort.of({
    listVersions,
    getVersion,
    getLatestVersion,
    createVersion,
    pinForRun,
    getRunPins,
  });
});

export const layerWith = (
  options?: PromptTemplateStoreOptions,
): Layer.Layer<PromptTemplateStorePort, never, SqlClient.SqlClient> =>
  Layer.effect(PromptTemplateStorePort, make(options));

export const layer: Layer.Layer<PromptTemplateStorePort, never, SqlClient.SqlClient> = layerWith();
