// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest of a constant template body.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { DecisionRetrievalResult, FactoryMemoryError } from "@t3tools/contracts/factoryMemory";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DecisionRetrievalPort } from "../../memory/DecisionRetrievalPort.ts";
import { BUILDER_V1 } from "./builder.v1.ts";
import { REFINER_V1 } from "./refiner.v1.ts";
import { STEERING_CLASSIFIER_V1 } from "./steeringClassifier.v1.ts";

/**
 * B1-8: versioned prompt templates. A template's body never changes once released: a change is a
 * new version, and every run records the versions it used.
 */
export type PromptTemplateId =
  | "refiner"
  | "builder"
  | "steering-classifier"
  | "reviewer"
  | "verifier"
  | "planner";

export interface PromptTemplate {
  readonly id: PromptTemplateId;
  readonly version: number;
  readonly body: string;
}

export const PROMPT_TEMPLATES: ReadonlyArray<PromptTemplate> = [
  { id: "refiner", version: 1, body: REFINER_V1 },
  { id: "builder", version: 1, body: BUILDER_V1 },
  { id: "steering-classifier", version: 1, body: STEERING_CLASSIFIER_V1 },
];

/** `id@version`, as recorded with a run or a classification. */
export const templateRef = (template: PromptTemplate) => `${template.id}@${template.version}`;

export const contentHash = (template: PromptTemplate) =>
  NodeCrypto.createHash("sha256").update(template.body).digest("hex");

const externalTemplates = new Map<string, PromptTemplate>();

/**
 * Registers external B2 prompt templates (e.g. `reviewer@1`, `verifier@1`, `planner@1`) without
 * mutating the pinned B1 `PROMPT_TEMPLATES` catalog. Re-registering the identical ref/body is
 * idempotent; registering a conflicting body for an existing ref throws.
 */
export const registerExternalTemplates = (templates: ReadonlyArray<PromptTemplate>): void => {
  for (const template of templates) {
    const ref = templateRef(template);
    const builtIn = PROMPT_TEMPLATES.find((candidate) => templateRef(candidate) === ref);
    if (builtIn !== undefined) {
      if (builtIn.body !== template.body) {
        throw new Error(`Cannot overwrite built-in prompt template ${ref}.`);
      }
      continue;
    }
    const existing = externalTemplates.get(ref);
    if (existing !== undefined && existing.body !== template.body) {
      throw new Error(`Conflicting body registered for prompt template ${ref}.`);
    }
    externalTemplates.set(ref, template);
  }
};

export const getRegisteredTemplate = (ref: string): PromptTemplate | undefined =>
  PROMPT_TEMPLATES.find((template) => templateRef(template) === ref) ?? externalTemplates.get(ref);

export const listRegisteredTemplates = (): ReadonlyArray<PromptTemplate> => [
  ...PROMPT_TEMPLATES,
  ...externalTemplates.values(),
];

export const latestTemplate = (id: PromptTemplateId): PromptTemplate => {
  const versions = listRegisteredTemplates().filter((template) => template.id === id);
  const latest = versions.reduce<PromptTemplate | undefined>(
    (best, template) => (best === undefined || template.version > best.version ? template : best),
    undefined,
  );
  if (latest === undefined) throw new Error(`No prompt template ${id}.`);
  return latest;
};

const PLACEHOLDER = /\{\{(\w+)\}\}/g;

// Workflow steps may bind arbitrary own input fields. Leave ordinary JSON braces intact.
export const hasInvalidVariables = (body: string) =>
  /\{\{(?!\w+\}\})|\{\{(?:__proto__|prototype|constructor)\}\}|\{\{\w+\}\}\}/.test(body);

export const placeholders = (template: PromptTemplate) =>
  [...new Set([...template.body.matchAll(PLACEHOLDER)].map((match) => match[1] ?? ""))].sort();

export class PromptTemplateRenderError extends Schema.TaggedError<PromptTemplateRenderError>()(
  "PromptTemplateRenderError",
  {
    template: Schema.String,
    missing: Schema.Array(Schema.String),
    unexpected: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Template ${this.template} needs [${this.missing.join(", ")}] and does not take [${this.unexpected.join(", ")}].`;
  }
}

/** Fills every placeholder; a missing or unexpected variable fails instead of rendering. */
export const renderTemplate = (
  template: PromptTemplate,
  variables: Readonly<Record<string, string>>,
): Effect.Effect<string, PromptTemplateRenderError> => {
  if (hasInvalidVariables(template.body)) {
    return Effect.fail(
      new PromptTemplateRenderError({
        template: templateRef(template),
        missing: [],
        unexpected: ["invalid placeholder"],
      }),
    );
  }
  const needed = placeholders(template);
  const given = Object.keys(variables).sort();
  const missing = needed.filter(
    (name) => !given.includes(name) || typeof variables[name] !== "string",
  );
  const unexpected = given.filter((name) => !needed.includes(name));
  if (missing.length > 0 || unexpected.length > 0) {
    return Effect.fail(
      new PromptTemplateRenderError({ template: templateRef(template), missing, unexpected }),
    );
  }
  // A replacer function keeps `$` sequences in values literal.
  return Effect.succeed(
    template.body.replace(PLACEHOLDER, (_, name: string) => variables[name] ?? ""),
  );
};

export interface ResolvedPromptTemplate {
  readonly id: PromptTemplateId;
  readonly version: number;
  readonly body: string;
  readonly contentSha256: Sha256Hex;
}

export class PromptTemplateResolveError extends Schema.TaggedError<PromptTemplateResolveError>()(
  "PromptTemplateResolveError",
  {
    reason: Schema.Literals(["not_found", "store"]),
    message: Schema.String,
  },
) {}

/**
 * D-2 thin seam for resolving project-versioned prompt templates.
 * Defaults to the built-in immutable v1 catalog (`layerBuiltInPromptTemplateResolver`);
 * Milestone D Wave 2 swaps in `PromptTemplateResolverLive` backed by `PromptTemplateStore`.
 */
export class PromptTemplateResolverPort extends Context.Service<
  PromptTemplateResolverPort,
  {
    readonly resolveLatest: (
      projectId: ProjectId,
      templateId: PromptTemplateId,
    ) => Effect.Effect<ResolvedPromptTemplate, PromptTemplateResolveError>;
    readonly resolveVersion: (
      projectId: ProjectId,
      templateId: PromptTemplateId,
      version: number,
    ) => Effect.Effect<ResolvedPromptTemplate, PromptTemplateResolveError>;
  }
>()("t3/factory/steering/templates/promptTemplates/PromptTemplateResolverPort") {}

export const layerBuiltInPromptTemplateResolver = Layer.succeed(
  PromptTemplateResolverPort,
  PromptTemplateResolverPort.of({
    resolveLatest: Effect.fn("PromptTemplateResolver.resolveLatest")(
      function* (_projectId, templateId) {
        const versions = listRegisteredTemplates().filter((template) => template.id === templateId);
        const latest = versions.reduce<PromptTemplate | undefined>(
          (best, template) =>
            best === undefined || template.version > best.version ? template : best,
          undefined,
        );
        if (latest === undefined) {
          return yield* new PromptTemplateResolveError({
            reason: "not_found",
            message: `No built-in prompt template registered for ${templateId}.`,
          });
        }
        return {
          id: latest.id,
          version: latest.version,
          body: latest.body,
          contentSha256: contentHash(latest) as Sha256Hex,
        };
      },
    ),
    resolveVersion: Effect.fn("PromptTemplateResolver.resolveVersion")(
      function* (_projectId, templateId, version) {
        const found = getRegisteredTemplate(`${templateId}@${version}`);
        if (found === undefined) {
          return yield* new PromptTemplateResolveError({
            reason: "not_found",
            message: `No built-in prompt template registered for ${templateId}@${version}.`,
          });
        }
        return {
          id: found.id,
          version: found.version,
          body: found.body,
          contentSha256: contentHash(found) as Sha256Hex,
        };
      },
    ),
  }),
);

export interface ResolveScopedMemoryContextInput {
  readonly projectId: ProjectId;
  readonly actorId: SteeringAuthorId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly query?: string;
  readonly scopeKeys?: ReadonlyArray<string>;
  readonly limit?: number;
}

/**
 * F-1 thin seam for injecting project-scoped decision memory into refiner/planner prompt context.
 * Defaults to a safe no-op (`retrievalEnabled: false`, empty lists) when `DecisionRetrievalPort`
 * is absent from Effect Context, and enforces strict `(projectId, current-only)` filtering when
 * enabled without modifying built-in template constants.
 */
export const resolveScopedMemoryContext = Effect.fn("promptTemplates.resolveScopedMemoryContext")(
  function* (
    input: ResolveScopedMemoryContextInput,
  ): Effect.fn.Return<DecisionRetrievalResult, FactoryMemoryError> {
    const retrievalPort = yield* Effect.serviceOption(DecisionRetrievalPort);
    if (Option.isNone(retrievalPort)) {
      return {
        projectId: input.projectId,
        currentDecisions: [],
        conflicts: [],
        retrievalEnabled: false,
      };
    }

    const result = yield* retrievalPort.value.retrieveForContext(input);
    if (!result.retrievalEnabled) {
      return {
        projectId: input.projectId,
        currentDecisions: [],
        conflicts: [],
        retrievalEnabled: false,
      };
    }

    const currentDecisions = result.currentDecisions.filter(
      (item) => item.projectId === input.projectId && item.state === "current",
    );
    const conflicts = result.conflicts
      .map((pair) => ({
        ...pair,
        competingDecisions: pair.competingDecisions.filter(
          (item) => item.projectId === input.projectId && item.state === "current",
        ),
      }))
      .filter((pair) => pair.competingDecisions.length >= 2);

    return {
      projectId: input.projectId,
      currentDecisions,
      conflicts,
      retrievalEnabled: true,
    };
  },
);
