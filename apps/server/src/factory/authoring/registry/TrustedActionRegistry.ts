import {
  FactoryAuthoringError,
  type Sha256Hex,
  type TrustedActionDescriptor,
  TrustedActionId,
  TrimmedNonEmptyString,
  type WorkflowDefinitionV1,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { TrustedActionRegistryPort } from "../../d/ports/TrustedActionRegistryPort.ts";

const isAuthoringError = Schema.is(FactoryAuthoringError);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/** Keys forbidden anywhere in declarative workflow metadata to prevent inline code smuggling (N13 / D-4). */
export const FORBIDDEN_INLINE_CODE_KEYS: ReadonlySet<string> = new Set([
  "inlineCode",
  "inlineScript",
  "scriptSource",
  "scriptBody",
  "eval",
  "jsCode",
  "tsCode",
  "code",
  "sourceCode",
]);

/** Patterns that indicate inline script source rather than a repository-relative script path. */
const INLINE_SCRIPT_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /[\r\n\0]/,
  /^\s*(?:data|javascript|file):/i,
  /[;{}()=`$]/,
  /\b(?:function|import|export|eval|return|const|let|var)\s/,
  /=>/,
];

const isValidScriptRelPath = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    return false;
  }
  if (trimmed.includes("\\")) return false;
  for (const pattern of INLINE_SCRIPT_PATH_PATTERNS) {
    if (pattern.test(trimmed)) return false;
  }
  const segments = trimmed.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
};

/** Walks arbitrary JSON metadata and returns any key paths attempting to embed inline code. */
export const findForbiddenInlineCodePaths = (
  value: unknown,
  prefix = "",
): ReadonlyArray<string> => {
  const found: Array<string> = [];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      found.push(...findForbiddenInlineCodePaths(value[i], `${prefix}[${i}]`));
    }
    return found;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = prefix.length > 0 ? `${prefix}.${key}` : key;
      if (FORBIDDEN_INLINE_CODE_KEYS.has(key)) {
        found.push(nextPath);
      }
      found.push(...findForbiddenInlineCodePaths(entry, nextPath));
    }
  }
  return found;
};

/**
 * Verifies that a declarative workflow definition contains zero inline script source and that
 * every `trusted_action` node matches an operator-approved `(actionId, version, contentSha256)`
 * entry in `TrustedActionRegistryPort` (N13 / D-4).
 */
export const verifyDefinitionTrustedActions = Effect.fn(
  "TrustedActionRegistry.verifyDefinitionTrustedActions",
)(function* (definition: WorkflowDefinitionV1, registry: TrustedActionRegistryPort["Service"]) {
  const inlinePaths: Array<string> = [];
  if (definition.extensions !== undefined) {
    inlinePaths.push(...findForbiddenInlineCodePaths(definition.extensions, "extensions"));
  }
  for (const node of definition.nodes) {
    if (node.extensions !== undefined) {
      inlinePaths.push(
        ...findForbiddenInlineCodePaths(node.extensions, `nodes[${node.nodeId}].extensions`),
      );
    }
  }
  for (const edge of definition.edges) {
    if (edge.extensions !== undefined) {
      inlinePaths.push(
        ...findForbiddenInlineCodePaths(edge.extensions, `edges[${edge.edgeId}].extensions`),
      );
    }
  }
  if (inlinePaths.length > 0) {
    return yield* new FactoryAuthoringError({
      reason: "trusted_action_mismatch",
      message: `Inline script source is forbidden in declarative workflows (N13/D-4): ${inlinePaths.join(", ")}.`,
    });
  }

  for (const node of definition.nodes) {
    if (node.kind !== "trusted_action") continue;
    const ref = node.trustedAction;
    if (ref.editable !== false) {
      return yield* new FactoryAuthoringError({
        reason: "trusted_action_mismatch",
        message: `Trusted action node ${node.nodeId} must be opaque (editable: false).`,
      });
    }
    const descriptor = yield* registry.resolveVerified(ref.actionId, ref.contentSha256).pipe(
      Effect.mapError((err) =>
        err.reason === "not_found"
          ? new FactoryAuthoringError({
              reason: "trusted_action_mismatch",
              message: `Node ${node.nodeId} references unregistered trusted action ${ref.actionId}@${ref.version}.`,
            })
          : err,
      ),
    );
    if (descriptor.version !== ref.version) {
      return yield* new FactoryAuthoringError({
        reason: "trusted_action_mismatch",
        message: `Node ${node.nodeId} references ${ref.actionId}@${ref.version}, but verified SHA-256 ${ref.contentSha256} belongs to version ${descriptor.version}.`,
      });
    }
  }
});

export interface TrustedActionRegistryOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

interface TrustedActionRow {
  readonly action_id: string;
  readonly content_sha256: string;
  readonly version: number;
  readonly script_rel_path: string;
  readonly display_label: string;
  readonly description: string;
  readonly registered_at_ms: number;
}

const rowToDescriptor = (row: TrustedActionRow): TrustedActionDescriptor => ({
  actionId: TrustedActionId.make(row.action_id),
  version: row.version,
  scriptRelPath: TrimmedNonEmptyString.make(row.script_rel_path),
  contentSha256: row.content_sha256 as Sha256Hex,
  displayLabel: TrimmedNonEmptyString.make(row.display_label),
  description: row.description,
  registeredAtMs: row.registered_at_ms,
});

const mapRegistryError =
  (operation: string) =>
  (cause: unknown): FactoryAuthoringError =>
    isAuthoringError(cause)
      ? cause
      : new FactoryAuthoringError({
          reason: "store",
          message: `${operation} failed: ${String(cause)}`,
        });

const make = Effect.fn("TrustedActionRegistry.make")(function* (
  options: TrustedActionRegistryOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const register: TrustedActionRegistryPort["Service"]["register"] = Effect.fn(
    "TrustedActionRegistry.register",
  )(function* (input) {
    const actionId = input.actionId.trim();
    const scriptRelPath = input.scriptRelPath.trim();
    const displayLabel = input.displayLabel.trim();
    const description = input.description ?? "";

    if (actionId.length === 0 || displayLabel.length === 0) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "Trusted action actionId and displayLabel must be non-empty.",
      });
    }
    if (!Number.isSafeInteger(input.version) || input.version < 1) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: `Trusted action version must be a positive integer; received ${input.version}.`,
      });
    }
    if (!isValidScriptRelPath(scriptRelPath)) {
      return yield* new FactoryAuthoringError({
        reason: "trusted_action_mismatch",
        message: `Trusted action ${actionId} scriptRelPath must be a clean repository-relative path and never inline script source.`,
      });
    }
    if (!SHA256_HEX_RE.test(input.contentSha256)) {
      return yield* new FactoryAuthoringError({
        reason: "trusted_action_mismatch",
        message: `Trusted action ${actionId} contentSha256 must be a lowercase 64-character hex SHA-256 digest.`,
      });
    }

    const registeredAtMs = yield* currentTimeMs(input.nowMs);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existingByHash = yield* sql<TrustedActionRow>`
            SELECT action_id, content_sha256, version, script_rel_path, display_label, description, registered_at_ms
            FROM factory_trusted_actions
            WHERE action_id = ${actionId} AND content_sha256 = ${input.contentSha256}
          `;
          if (existingByHash[0] !== undefined) {
            const existing = existingByHash[0];
            if (existing.version !== input.version || existing.script_rel_path !== scriptRelPath) {
              return yield* new FactoryAuthoringError({
                reason: "trusted_action_mismatch",
                message: `Trusted action ${actionId} with SHA-256 ${input.contentSha256} is already registered at version ${existing.version} (${existing.script_rel_path}).`,
              });
            }
            return rowToDescriptor(existing);
          }

          const existingByVersion = yield* sql<TrustedActionRow>`
            SELECT action_id, content_sha256, version, script_rel_path, display_label, description, registered_at_ms
            FROM factory_trusted_actions
            WHERE action_id = ${actionId} AND version = ${input.version}
          `;
          if (existingByVersion[0] !== undefined) {
            return yield* new FactoryAuthoringError({
              reason: "trusted_action_mismatch",
              message: `Trusted action ${actionId}@${input.version} is already registered with a different SHA-256 (${existingByVersion[0].content_sha256}).`,
            });
          }

          yield* sql`
            INSERT INTO factory_trusted_actions (
              action_id, content_sha256, version, script_rel_path, display_label, description, registered_at_ms
            ) VALUES (
              ${actionId}, ${input.contentSha256}, ${input.version}, ${scriptRelPath}, ${displayLabel}, ${description}, ${registeredAtMs}
            )
          `;

          return {
            actionId: TrustedActionId.make(actionId),
            version: input.version,
            scriptRelPath: TrimmedNonEmptyString.make(scriptRelPath),
            contentSha256: input.contentSha256,
            displayLabel: TrimmedNonEmptyString.make(displayLabel),
            description,
            registeredAtMs,
          };
        }),
      )
      .pipe(Effect.mapError(mapRegistryError("Register trusted action")));
  });

  const resolveVerified: TrustedActionRegistryPort["Service"]["resolveVerified"] = Effect.fn(
    "TrustedActionRegistry.resolveVerified",
  )(function* (actionId, contentSha256) {
    if (!SHA256_HEX_RE.test(contentSha256)) {
      return yield* new FactoryAuthoringError({
        reason: "trusted_action_mismatch",
        message: `Trusted action ${actionId} supplied invalid SHA-256 digest.`,
      });
    }

    const exactRows = yield* sql<TrustedActionRow>`
      SELECT action_id, content_sha256, version, script_rel_path, display_label, description, registered_at_ms
      FROM factory_trusted_actions
      WHERE action_id = ${actionId} AND content_sha256 = ${contentSha256}
      LIMIT 1
    `.pipe(Effect.mapError(mapRegistryError("Resolve verified trusted action")));

    if (exactRows[0] !== undefined) {
      return rowToDescriptor(exactRows[0]);
    }

    const anyRows = yield* sql<{ readonly action_id: string }>`
      SELECT action_id
      FROM factory_trusted_actions
      WHERE action_id = ${actionId}
      LIMIT 1
    `.pipe(Effect.mapError(mapRegistryError("Check trusted action registration")));

    if (anyRows.length === 0) {
      return yield* new FactoryAuthoringError({
        reason: "not_found",
        message: `Trusted action ${actionId} is not registered.`,
      });
    }

    return yield* new FactoryAuthoringError({
      reason: "trusted_action_mismatch",
      message: `Trusted action ${actionId} SHA-256 ${contentSha256} does not match any operator-approved script version.`,
    });
  });

  const list: TrustedActionRegistryPort["Service"]["list"] = Effect.fn(
    "TrustedActionRegistry.list",
  )(function* () {
    const rows = yield* sql<TrustedActionRow>`
      SELECT action_id, content_sha256, version, script_rel_path, display_label, description, registered_at_ms
      FROM factory_trusted_actions
      ORDER BY action_id ASC, version ASC
    `.pipe(Effect.mapError(mapRegistryError("List trusted actions")));
    return rows.map(rowToDescriptor);
  });

  return TrustedActionRegistryPort.of({
    register,
    resolveVerified,
    list,
  });
});

export const layerWith = (
  options?: TrustedActionRegistryOptions,
): Layer.Layer<TrustedActionRegistryPort, never, SqlClient.SqlClient> =>
  Layer.effect(TrustedActionRegistryPort, make(options));

export const layer: Layer.Layer<TrustedActionRegistryPort, never, SqlClient.SqlClient> =
  layerWith();
