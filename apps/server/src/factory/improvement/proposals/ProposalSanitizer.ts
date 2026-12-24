// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 sanitization digests.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryImprovementError,
  type PromotionScope,
} from "@t3tools/contracts/factoryImprovement";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

export type SanitizationFindingCode =
  | "pii_email"
  | "secret_api_key"
  | "secret_github_token"
  | "secret_aws_key"
  | "secret_bearer_token"
  | "secret_jwt_token"
  | "secret_private_key"
  | "secret_provider_token"
  | "secret_url_credentials"
  | "local_path_macos"
  | "local_path_linux"
  | "local_path_windows"
  | "private_ip_address"
  | "private_host_identifier"
  | "cross_project_raw_project_id";

export interface SanitizationFinding {
  readonly code: SanitizationFindingCode;
  readonly location: string;
}

export interface SanitizeProposalInput {
  readonly projectId: ProjectId;
  readonly requestedScope: PromotionScope;
  readonly targetRef: string;
  readonly title?: string;
  readonly rationale?: string;
  readonly candidatePatchJson: Schema.Json;
  readonly additionalForbiddenIdentifiers?: ReadonlyArray<string>;
}

export interface SanitizationResult {
  readonly sanitized: true;
  readonly digestSha256: Sha256Hex;
}

interface PatternRule {
  readonly code: Exclude<SanitizationFindingCode, "cross_project_raw_project_id">;
  readonly pattern: RegExp;
}

const SANITIZATION_PATTERN_RULES: ReadonlyArray<PatternRule> = [
  {
    code: "pii_email",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  },
  {
    code: "secret_api_key",
    pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b/,
  },
  {
    code: "secret_github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/,
  },
  {
    code: "secret_aws_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    code: "secret_bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  },
  {
    code: "secret_jwt_token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    code: "secret_private_key",
    pattern: /BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|DSA\s+)?PRIVATE\s+KEY/,
  },
  {
    code: "secret_provider_token",
    pattern: /\b(?:xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{20,})\b/,
  },
  {
    code: "secret_url_credentials",
    pattern: /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/i,
  },
  {
    code: "local_path_macos",
    pattern: /(?:^|[\s"'`(=:]|file:\/\/)\/[Uu]sers\/[^\s"'`<>|]+/,
  },
  {
    code: "local_path_linux",
    pattern: /(?:^|[\s"'`(=:]|file:\/\/)\/home\/[^\s"'`<>|]+/,
  },
  {
    code: "local_path_windows",
    pattern: /(?:^|[\s"'`(=:]|file:\/\/\/?)[A-Za-z]:(?:\\+|\/+)[Uu]sers(?:\\+|\/+)[^\s"'`<>|]+/i,
  },
  {
    code: "private_ip_address",
    pattern:
      /\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  },
  {
    code: "private_host_identifier",
    pattern: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|corp|lan|local)\b/i,
  },
];

const sha256Hex = (input: string): Sha256Hex =>
  Sha256Hex.make(NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex"));

const serializeJsonDeterministic = (value: Schema.Json): string => {
  if (value === null) return "null";
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeJsonDeterministic(item)).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter((entry): entry is [string, Schema.Json] => entry[1] !== undefined)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serializeJsonDeterministic(v)}`).join(",")}}`;
};

const keyHash8 = (key: string): string =>
  NodeCrypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 8);

export interface JsonStringLeaf {
  readonly location: string;
  readonly text: string;
}

export const collectJsonStringLeaves = (
  value: Schema.Json,
  prefix = "candidatePatchJson",
): ReadonlyArray<JsonStringLeaf> => {
  const out: Array<JsonStringLeaf> = [];

  const visit = (node: Schema.Json, path: string): void => {
    if (node === null || typeof node === "number" || typeof node === "boolean") {
      return;
    }
    if (typeof node === "string") {
      out.push({ location: path, text: node });
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const element = node[i];
        if (element !== undefined) {
          visit(element, `${path}[${i}]`);
        }
      }
      return;
    }
    const entries = Object.entries(node).toSorted(([a], [b]) => a.localeCompare(b));
    for (const [key, child] of entries) {
      // R2-S4-20: Never echo raw JSON key names in error locations (secrets/PII can appear in keys).
      const redactedKey = `keyHash:${keyHash8(key)}`;
      out.push({ location: `${path}.<${redactedKey}>`, text: key });
      if (child !== undefined) {
        visit(child, `${path}.${redactedKey}`);
      }
    }
  };

  visit(value, prefix);
  return out;
};

const escapeRegExp = (literal: string): string => literal.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

const matchesProjectIdBoundary = (text: string, identifier: string): boolean => {
  const normalizedText = text.normalize("NFKC");
  const normalizedId = identifier.normalize("NFKC").trim();
  if (normalizedId.length === 0) return false;
  const boundaryPattern = new RegExp(
    `(?:^|[^A-Za-z0-9_-])${escapeRegExp(normalizedId)}(?:$|[^A-Za-z0-9_-])`,
    "i",
  );
  return boundaryPattern.test(normalizedText);
};

/**
 * Deterministic scanner returning exact finding codes and field locations without ever echoing raw
 * secret values or PII bytes.
 */
export const scanProposalForSanitizationFindings = (
  input: SanitizeProposalInput,
): ReadonlyArray<SanitizationFinding> => {
  const fields: Array<JsonStringLeaf> = [
    { location: "targetRef", text: input.targetRef },
    ...(input.title !== undefined ? [{ location: "title", text: input.title }] : []),
    ...(input.rationale !== undefined ? [{ location: "rationale", text: input.rationale }] : []),
    ...collectJsonStringLeaves(input.candidatePatchJson, "candidatePatchJson"),
  ];

  const findings: Array<SanitizationFinding> = [];
  const dedupeKeys = new Set<string>();

  const recordFinding = (code: SanitizationFindingCode, location: string): void => {
    const key = `${code}@${location}`;
    if (!dedupeKeys.has(key)) {
      dedupeKeys.add(key);
      findings.push({ code, location });
    }
  };

  // S4-20: Scan raw project IDs on BOTH single_project and cross_project_sanitized scopes
  // using identifier-boundary matching to avoid false positives on benign words.
  const forbiddenIdentifiers: ReadonlyArray<string> = [
    input.projectId,
    ...(input.additionalForbiddenIdentifiers ?? []),
  ]
    .map((item) => item.normalize("NFKC").trim())
    .filter((item) => item.length > 0);

  for (const field of fields) {
    const normalizedText = field.text.normalize("NFKC");
    for (const rule of SANITIZATION_PATTERN_RULES) {
      if (rule.pattern.test(normalizedText)) {
        recordFinding(rule.code, field.location);
      }
    }

    for (const forbidden of forbiddenIdentifiers) {
      if (matchesProjectIdBoundary(normalizedText, forbidden)) {
        recordFinding("cross_project_raw_project_id", field.location);
        break;
      }
    }
  }

  return findings;
};

const computeSanitizationDigest = (input: SanitizeProposalInput): Sha256Hex => {
  const canonicalPayload = [
    `scope=${input.requestedScope}`,
    `targetRef=${input.targetRef.trim()}`,
    `title=${input.title?.trim() ?? ""}`,
    `rationale=${input.rationale ?? ""}`,
    `patch=${serializeJsonDeterministic(input.candidatePatchJson)}`,
  ].join("\n");
  return sha256Hex(canonicalPayload);
};

/**
 * Verifies a proposal payload against all PII, secret, local-path, private-host, and cross-project
 * project-identifier rules. Never echoes raw secret strings in failure messages.
 */
export const verifyProposalSanitization = Effect.fn("ProposalSanitizer.verifyProposalSanitization")(
  function* (
    input: SanitizeProposalInput,
  ): Effect.fn.Return<SanitizationResult, FactoryImprovementError> {
    const findings = scanProposalForSanitizationFindings(input);
    if (findings.length > 0) {
      const uniqueCodes = [...new Set(findings.map((finding) => finding.code))].toSorted();
      const locations = [...new Set(findings.map((finding) => finding.location))].toSorted();
      return yield* new FactoryImprovementError({
        reason: "sanitization_failed",
        projectId: input.projectId,
        message: `Proposal failed mandatory sanitization checks [codes: ${uniqueCodes.join(", ")}] [locations: ${locations.join(", ")}].`,
      });
    }

    return {
      sanitized: true,
      digestSha256: computeSanitizationDigest(input),
    } satisfies SanitizationResult;
  },
);
