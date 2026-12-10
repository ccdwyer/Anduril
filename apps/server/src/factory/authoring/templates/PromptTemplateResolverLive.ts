import type { Sha256Hex } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { PromptTemplateStorePort } from "../../d/ports/PromptTemplateStorePort.ts";
import {
  contentHash,
  getRegisteredTemplate,
  listRegisteredTemplates,
  PromptTemplateResolveError,
  PromptTemplateResolverPort,
  type PromptTemplate,
  type ResolvedPromptTemplate,
} from "../../steering/templates/promptTemplates.ts";
import { registerB2PromptTemplates } from "../../verification/templates/b2Templates.ts";
import { sha256Hex } from "../registry/CanonicalSerializer.ts";

const resolveBuiltInLatest = (templateId: PromptTemplate["id"]): PromptTemplate | undefined =>
  listRegisteredTemplates()
    .filter((template) => template.id === templateId)
    .reduce<PromptTemplate | undefined>(
      (best, template) => (best === undefined || template.version > best.version ? template : best),
      undefined,
    );

/**
 * D-2 live `PromptTemplateResolverPort`: resolves project-versioned prompt templates from
 * `PromptTemplateStorePort` while falling back to immutable built-in B1/B2 v1 templates for
 * uncustomized projects.
 */
const make = Effect.gen(function* () {
  // Guarantee B2 built-in v1 templates (`reviewer`, `verifier`, `planner`) are registered.
  registerB2PromptTemplates();

  const store = yield* PromptTemplateStorePort;

  const resolveLatest: PromptTemplateResolverPort["Service"]["resolveLatest"] = Effect.fn(
    "PromptTemplateResolverLive.resolveLatest",
  )(function* (projectId, templateId) {
    const customOpt = yield* store.getLatestVersion(projectId, templateId).pipe(
      Effect.mapError(
        (err) =>
          new PromptTemplateResolveError({
            reason: "store",
            message: `Failed to resolve latest prompt template ${templateId} for project ${projectId}: ${err.message}`,
          }),
      ),
    );
    if (Option.isSome(customOpt)) {
      const record = customOpt.value;
      const computedSha = sha256Hex(record.body);
      if (computedSha !== record.contentSha256) {
        return yield* new PromptTemplateResolveError({
          reason: "store",
          message: `Prompt template ${templateId}@${record.version} content SHA-256 mismatch (expected ${record.contentSha256}, computed ${computedSha}).`,
        });
      }
      const resolved: ResolvedPromptTemplate = {
        id: record.templateId,
        version: record.version,
        body: record.body,
        contentSha256: record.contentSha256,
      };
      return resolved;
    }

    const builtIn = resolveBuiltInLatest(templateId);
    if (builtIn === undefined) {
      return yield* new PromptTemplateResolveError({
        reason: "not_found",
        message: `No prompt template found for ${templateId} in project ${projectId} or built-in catalog.`,
      });
    }
    return {
      id: builtIn.id,
      version: builtIn.version,
      body: builtIn.body,
      contentSha256: contentHash(builtIn) as Sha256Hex,
    };
  });

  const resolveVersion: PromptTemplateResolverPort["Service"]["resolveVersion"] = Effect.fn(
    "PromptTemplateResolverLive.resolveVersion",
  )(function* (projectId, templateId, version) {
    // S3-16: Built-in versions (e.g. @1) are immutable and NEVER shadowed by custom rows.
    const builtIn = getRegisteredTemplate(`${templateId}@${version}`);
    if (builtIn !== undefined) {
      return {
        id: builtIn.id,
        version: builtIn.version,
        body: builtIn.body,
        contentSha256: contentHash(builtIn) as Sha256Hex,
      };
    }

    const customOpt = yield* store.getVersion(projectId, templateId, version).pipe(
      Effect.mapError(
        (err) =>
          new PromptTemplateResolveError({
            reason: "store",
            message: `Failed to resolve prompt template ${templateId}@${version} for project ${projectId}: ${err.message}`,
          }),
      ),
    );
    if (Option.isSome(customOpt)) {
      const record = customOpt.value;
      const computedSha = sha256Hex(record.body);
      if (computedSha !== record.contentSha256) {
        return yield* new PromptTemplateResolveError({
          reason: "store",
          message: `Prompt template ${templateId}@${version} content SHA-256 mismatch (expected ${record.contentSha256}, computed ${computedSha}).`,
        });
      }
      const resolved: ResolvedPromptTemplate = {
        id: record.templateId,
        version: record.version,
        body: record.body,
        contentSha256: record.contentSha256,
      };
      return resolved;
    }

    return yield* new PromptTemplateResolveError({
      reason: "not_found",
      message: `Prompt template ${templateId}@${version} not found for project ${projectId}.`,
    });
  });

  return PromptTemplateResolverPort.of({
    resolveLatest,
    resolveVersion,
  });
});

export const layer: Layer.Layer<PromptTemplateResolverPort, never, PromptTemplateStorePort> =
  Layer.effect(PromptTemplateResolverPort, make);
