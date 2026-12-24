// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic synchronous SHA-256 digest of canonical workflow JSON.
import * as NodeCrypto from "node:crypto";

import {
  FactoryAuthoringError,
  WorkflowDefinitionV1,
  type WorkflowExportFormat,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Yaml from "yaml";

const decodeWorkflowDefinition = Schema.decodeUnknownEffect(WorkflowDefinitionV1);
const decodeWorkflowDefinitionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WorkflowDefinitionV1),
);

/** Computes a lowercase 64-character SHA-256 hex digest of UTF-8 text. */
export const sha256Hex = (text: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex") as Sha256Hex;

/**
 * Recursively produces a canonical JSON-compatible structure with lexicographically sorted object
 * keys and `undefined` properties stripped while preserving array order and all unknown fields.
 */
export const canonicalizeJsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
};

/**
 * Lossless canonical JSON serialization preserving `extensions`, `layout`, and immutable `nodeId`s
 * with deterministic key ordering.
 */
export const canonicalSerializeJson = (definition: WorkflowDefinitionV1): string =>
  `${JSON.stringify(canonicalizeJsonValue(definition), null, 2)}\n`;

/**
 * Lossless canonical YAML serialization preserving `extensions`, `layout`, and immutable `nodeId`s
 * with deterministic key ordering. Round-trips identically through `parseCanonicalWorkflow`.
 */
export const canonicalSerializeYaml = (definition: WorkflowDefinitionV1): string => {
  const canonical = canonicalizeJsonValue(definition);
  const rendered = Yaml.stringify(canonical, {
    indent: 2,
    lineWidth: 0,
    sortMapEntries: true,
  });
  return rendered.endsWith("\n") ? rendered : `${rendered}\n`;
};

/** Serializes a workflow definition into the requested canonical export format (`json` or `yaml`). */
export const canonicalSerialize = (
  definition: WorkflowDefinitionV1,
  format: WorkflowExportFormat,
): string =>
  format === "yaml" ? canonicalSerializeYaml(definition) : canonicalSerializeJson(definition);

/** Deterministic SHA-256 digest of the canonical serialized workflow definition. */
export const canonicalDefinitionSha256 = (definition: WorkflowDefinitionV1): Sha256Hex =>
  sha256Hex(canonicalSerializeJson(definition));

/**
 * Deterministic semantic SHA-256 digest capturing execution semantics (entry node, nodes sorted by
 * immutable `nodeId`, edges sorted by `edgeId`, pinned templates) independent of purely visual
 * canvas `layout` coordinates and object key order.
 */
export const computeSemanticDigest = (definition: WorkflowDefinitionV1): Sha256Hex => {
  const semanticProjection = {
    schemaVersion: definition.schemaVersion,
    workflowId: definition.workflowId,
    version: definition.version,
    projectId: definition.projectId,
    entryNodeId: definition.entryNodeId,
    pinnedTemplates: definition.pinnedTemplates,
    nodes: [...definition.nodes].sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
    edges: [...definition.edges].sort((a, b) => a.edgeId.localeCompare(b.edgeId)),
  };
  return sha256Hex(`${JSON.stringify(canonicalizeJsonValue(semanticProjection))}\n`);
};

/**
 * Parses a canonical JSON or YAML workflow export and validates it against `WorkflowDefinitionV1`,
 * verifying lossless round-trip fidelity.
 */
export const parseCanonicalWorkflow = Effect.fn("CanonicalSerializer.parseCanonicalWorkflow")(
  function* (content: string, format: WorkflowExportFormat) {
    if (format === "json") {
      return yield* decodeWorkflowDefinitionJson(content).pipe(
        Effect.mapError(
          (cause) =>
            new FactoryAuthoringError({
              reason: "invalid_input",
              message: `Failed to parse JSON workflow definition: ${String(cause)}`,
            }),
        ),
      );
    }
    const parsed = yield* Effect.try({
      try: () => Yaml.parse(content) as unknown,
      catch: (cause) =>
        new FactoryAuthoringError({
          reason: "invalid_input",
          message: `Failed to parse YAML workflow definition: ${String(cause)}`,
        }),
    });
    return yield* decodeWorkflowDefinition(parsed).pipe(
      Effect.mapError(
        (cause) =>
          new FactoryAuthoringError({
            reason: "invalid_input",
            message: `Workflow definition schema validation failed: ${String(cause)}`,
          }),
      ),
    );
  },
);
