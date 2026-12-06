// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest of a constant template body.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { BUILDER_V1 } from "./builder.v1.ts";
import { REFINER_V1 } from "./refiner.v1.ts";
import { STEERING_CLASSIFIER_V1 } from "./steeringClassifier.v1.ts";

/**
 * B1-8: versioned prompt templates. A template's body never changes once released: a change is a
 * new version, and every run records the versions it used.
 */
export type PromptTemplateId = "refiner" | "builder" | "steering-classifier";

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

export const latestTemplate = (id: PromptTemplateId): PromptTemplate => {
  const versions = PROMPT_TEMPLATES.filter((template) => template.id === id);
  const latest = versions.reduce<PromptTemplate | undefined>(
    (best, template) => (best === undefined || template.version > best.version ? template : best),
    undefined,
  );
  if (latest === undefined) throw new Error(`No prompt template ${id}.`);
  return latest;
};

const PLACEHOLDER = /\{\{(\w+)\}\}/g;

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
  const needed = placeholders(template);
  const given = Object.keys(variables).sort();
  const missing = needed.filter((name) => !given.includes(name));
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
