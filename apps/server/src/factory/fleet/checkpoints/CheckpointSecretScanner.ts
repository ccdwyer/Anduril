import type { CheckpointOpenWait } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CheckpointPortError } from "../../c1/ports/CheckpointPort.ts";

export type SecretScanSurface =
  | "turn_summary"
  | "open_wait"
  | "source_commit"
  | "dependency_lock_hash"
  | "manifest_field"
  | "diff";

export interface SecretScanFinding {
  readonly rule: string;
  readonly surface: SecretScanSurface;
  /** Redacted diagnostic hint — never echoes raw secret values. */
  readonly detail: string;
}

export interface SecretScanResult {
  readonly passed: boolean;
  readonly findings: ReadonlyArray<SecretScanFinding>;
}

export interface ScanCheckpointPayloadInput {
  readonly sourceCommit: string;
  readonly dependencyLockHash?: string;
  readonly turnSummary: string;
  readonly openWaits: ReadonlyArray<
    Pick<CheckpointOpenWait, "unblocker"> & {
      readonly waitId?: string;
      readonly waitClass?: string;
    }
  >;
  readonly extraManifestFields?: ReadonlyArray<string>;
  readonly uncommittedDiffBytes: Uint8Array;
}

interface PatternRule {
  readonly name: string;
  readonly regex: RegExp;
  readonly detail: string;
}

const TOKEN_AND_SECRET_RULES: ReadonlyArray<PatternRule> = [
  {
    name: "private_key_pem",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    detail: "PEM private key header detected",
  },
  {
    name: "aws_access_key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    detail: "AWS access key ID detected",
  },
  {
    name: "github_token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    detail: "GitHub personal access or fine-grained token detected",
  },
  {
    name: "expo_token",
    regex: /\bexpo_[A-Za-z0-9_-]{16,}\b/i,
    detail: "Expo access token detected",
  },
  {
    name: "stripe_key",
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
    detail: "Stripe API key detected",
  },
  {
    name: "openai_or_anthropic_key",
    regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
    detail: "Provider secret API key detected",
  },
  {
    name: "slack_token",
    regex:
      /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,})\b/,
    detail: "Slack token or webhook secret detected",
  },
  {
    name: "authorization_header",
    regex: /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/i,
    detail: "HTTP Authorization credential header detected",
  },
  {
    name: "bearer_token",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/,
    detail: "Bearer token credential detected",
  },
  {
    name: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    detail: "JSON Web Token (JWT) detected",
  },
  {
    name: "npm_auth_token",
    regex: /_authToken\s*=\s*[^\s"'$]{8,}/,
    detail: "npm registry _authToken detected",
  },
  {
    name: "credential_url",
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]{3,}@/i,
    detail: "URL with embedded user:password credentials detected",
  },
  {
    name: "json_secret_field",
    regex:
      /"[^"\r\n]*(?:password|passwd|secret|token|api_?key|private_?key|access_?key|credential|auth_?key)"\s*:\s*"(?!\$\{|\$[A-Z_]|process\.env\.|REDACTED|CHANGEME|YOUR_|EXAMPLE|PLACEHOLDER|<|\[REDACTED)[^"\r\n]{6,}"/i,
    detail: "JSON secret property value detected",
  },
];

// R3: Structured secret key assignment scanner that distinguishes real `.env`/quoted secret
// literals from ordinary TypeScript declarations, type annotations, calls, and property accesses.
const SECRET_ASSIGNMENT_SCAN_RE =
  /(?:^|[\s,+;({[])(?:(const|let|var|readonly|public|private|protected|type|interface)\s+)?(["']?)([A-Za-z0-9_.-]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|CLIENT_SECRET|SIGNING_KEY|WEBHOOK_SECRET|AUTH_KEY|PGPASSWORD)[A-Za-z0-9_.-]*)\2\s*([:=])\s*(?:"([^"\r\n]{6,})"|'([^'\r\n]{6,})'|([^\s"',;)\]}`(<]{6,}))/gim;

const TS_OR_CODE_KEYWORDS = new Set([
  "string",
  "number",
  "boolean",
  "unknown",
  "undefined",
  "null",
  "never",
  "object",
  "symbol",
  "bigint",
  "void",
  "any",
  "true",
  "false",
  "readonly",
  "typeof",
  "keyof",
  "infer",
  "this",
  "super",
  "async",
  "await",
  "function",
  "class",
  "return",
  "yield",
]);

const DOTTED_CODE_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;
const PLAIN_CODE_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const isLikelyCodeExpression = (
  value: string,
  separator: string,
  declKeyword: string | undefined,
  keyName: string,
  nextChar: string,
): boolean => {
  if (TS_OR_CODE_KEYWORDS.has(value.toLowerCase())) return true;
  if (nextChar === "(" || nextChar === "<" || nextChar === "?") return true;
  if (DOTTED_CODE_IDENTIFIER_RE.test(value)) return true;
  if (declKeyword !== undefined) return true;
  if (separator === ":") {
    // Unquoted `key: value` in TS/JS object literals & type annotations is code when the value is a
    // plain identifier (e.g. `accessToken: TokenType` or `apiKey: myKey`), whereas YAML secrets
    // typically include digits/punctuation or high entropy.
    if (PLAIN_CODE_IDENTIFIER_RE.test(value) && !/\d/.test(value)) {
      return true;
    }
  }
  if (separator === "=" && keyName.includes(".") && PLAIN_CODE_IDENTIFIER_RE.test(value)) {
    return true;
  }
  return false;
};

// Matches any `*.env*` or `.envrc` path in diff headers (including quoted paths like `"b/.env"`),
// permitting only explicit safe template filenames (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults`).
const DIFF_HEADER_LINE_RE = /^(?:diff --git|---|\+\+\+)\s+(.+)$/gm;
const SAFE_DOTENV_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.defaults",
]);

const isForbiddenEnvPath = (rawPath: string): boolean => {
  const unquoted = rawPath.trim().replace(/^"+|"+$/g, "");
  const normalized = unquoted.replace(/^[ab]\//, "");
  const baseName = normalized.split("/").pop()?.toLowerCase() ?? "";
  if (baseName.length === 0 || baseName === "/dev/null") return false;
  if (SAFE_DOTENV_BASENAMES.has(baseName)) return false;
  return (
    baseName === ".env" ||
    baseName === ".envrc" ||
    baseName.startsWith(".env.") ||
    baseName.endsWith(".env") ||
    /\.env(?:\.|$)/i.test(baseName)
  );
};

// Matches private key or credential artifact files in diff headers (including quoted paths).
const SECRET_FILE_DIFF_PATH_RE =
  /^(?:\+\+\+|---|diff --git)\s+[^\n]*(?:\/(?:id_rsa|id_ed25519|id_dsa|\.netrc|\.pypirc)|\.[a-z0-9_-]*\.(?:pem|p12|pfx|p8|jks|keystore)|\/[^/\s"]+\.(?:pem|p12|pfx|p8|jks|keystore))["']?(?:\s|$)/gim;

// High-entropy token detector scoped to secret-like identifiers (no hex exemption for secret-named keys).
const SECRET_ASSIGNMENT_ENTROPY_RE =
  /(?:^|[\s,+;({[])(?:(const|let|var|readonly|public|private|protected|type|interface)\s+)?(["']?)([A-Za-z0-9_.-]*(?:secret|token|apikey|api_key|passwd|password|credential|private_key|auth)[A-Za-z0-9_.-]*)\2\s*([:=])\s*(?:"([^"\r\n]{16,})"|'([^'\r\n]{16,})'|([^\s"',;)\]}`(<]{16,}))/gim;

const PLACEHOLDER_RE =
  /^(?:placeholder|example|dummy|sample|test[_-]?only|redacted|changeme|your_|xxxx|\[redacted|\$\{|\$[A-Z_]|process\.env\.|<)/i;

const hasUntrackedBinaryHunk = (diffText: string): boolean => {
  const sections = diffText.split(/^diff --git /m);
  for (const section of sections) {
    if (section.length === 0) continue;
    const isNewFile = /^new file mode /m.test(section) || /^---\s+\/dev\/null/m.test(section);
    const isBinary =
      /^GIT binary patch\b/m.test(section) || /^Binary files \/dev\/null and /m.test(section);
    if (isNewFile && isBinary) {
      return true;
    }
  }
  return false;
};

const shannonEntropy = (value: string): number => {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
};

const scanSurfaceText = (
  text: string,
  surface: SecretScanSurface,
  findings: Array<SecretScanFinding>,
): void => {
  if (text.length === 0) return;

  for (const rule of TOKEN_AND_SECRET_RULES) {
    if (rule.regex.test(text)) {
      findings.push({
        rule: rule.name,
        surface,
        detail: rule.detail,
      });
    }
  }

  if (surface === "diff") {
    DIFF_HEADER_LINE_RE.lastIndex = 0;
    let foundDotenv = false;
    for (
      let match = DIFF_HEADER_LINE_RE.exec(text);
      match !== null && !foundDotenv;
      match = DIFF_HEADER_LINE_RE.exec(text)
    ) {
      const rest = match[1] ?? "";
      const pathTokens = rest.match(/"[^"]+"|\S+/g) ?? [];
      for (const token of pathTokens) {
        if (isForbiddenEnvPath(token)) {
          findings.push({
            rule: "dotenv_file_path",
            surface: "diff",
            detail: "Diff touches sensitive environment file (*.env* / .envrc)",
          });
          foundDotenv = true;
          break;
        }
      }
    }

    SECRET_FILE_DIFF_PATH_RE.lastIndex = 0;
    if (SECRET_FILE_DIFF_PATH_RE.test(text)) {
      findings.push({
        rule: "secret_key_file_path",
        surface: "diff",
        detail: "Diff touches a private key or credential file",
      });
    }

    if (hasUntrackedBinaryHunk(text)) {
      findings.push({
        rule: "untracked_binary_hunk",
        surface: "diff",
        detail: "Diff contains a binary hunk from an untracked file",
      });
    }
  }

  SECRET_ASSIGNMENT_SCAN_RE.lastIndex = 0;
  for (
    let match = SECRET_ASSIGNMENT_SCAN_RE.exec(text);
    match !== null;
    match = SECRET_ASSIGNMENT_SCAN_RE.exec(text)
  ) {
    const declKeyword = match[1];
    const keyName = match[3] ?? "";
    const separator = match[4] ?? "=";
    const quotedVal = match[5] ?? match[6];
    const unquotedVal = match[7];
    const candidate = quotedVal ?? unquotedVal ?? "";
    if (candidate.length < 6 || PLACEHOLDER_RE.test(candidate)) continue;
    if (quotedVal !== undefined) {
      if (TS_OR_CODE_KEYWORDS.has(candidate.toLowerCase())) continue;
    } else {
      const nextChar = text[match.index + match[0].length] ?? "";
      if (isLikelyCodeExpression(candidate, separator, declKeyword, keyName, nextChar)) {
        continue;
      }
    }
    findings.push({
      rule: "secret_key_assignment",
      surface,
      detail: "Secret environment or config key assignment detected",
    });
    break;
  }

  SECRET_ASSIGNMENT_ENTROPY_RE.lastIndex = 0;
  for (
    let match = SECRET_ASSIGNMENT_ENTROPY_RE.exec(text);
    match !== null;
    match = SECRET_ASSIGNMENT_ENTROPY_RE.exec(text)
  ) {
    const declKeyword = match[1];
    const keyName = match[3] ?? "secret";
    const separator = match[4] ?? "=";
    const quotedVal = match[5] ?? match[6];
    const unquotedVal = match[7];
    const candidate = quotedVal ?? unquotedVal ?? "";
    if (PLACEHOLDER_RE.test(candidate)) continue;
    if (quotedVal === undefined) {
      const nextChar = text[match.index + match[0].length] ?? "";
      if (isLikelyCodeExpression(candidate, separator, declKeyword, keyName, nextChar)) {
        continue;
      }
    }
    if (shannonEntropy(candidate) >= 3.5) {
      findings.push({
        rule: "high_entropy_secret",
        surface,
        detail: `High-entropy secret value assigned to '${keyName}'`,
      });
      break;
    }
  }
};

/**
 * Pure mandatory secret scanner for C1-4 cross-host checkpoints.
 * Scans manifest fields (`sourceCommit`, `turnSummary`, `openWaits[].unblocker`) and raw diff bytes.
 */
export const scanCheckpointPayload = (input: ScanCheckpointPayloadInput): SecretScanResult => {
  const findings: Array<SecretScanFinding> = [];
  scanSurfaceText(input.sourceCommit, "source_commit", findings);
  if (input.dependencyLockHash !== undefined) {
    scanSurfaceText(input.dependencyLockHash, "dependency_lock_hash", findings);
  }
  scanSurfaceText(input.turnSummary, "turn_summary", findings);
  for (const wait of input.openWaits) {
    scanSurfaceText(wait.unblocker, "open_wait", findings);
    if (wait.waitId !== undefined) {
      scanSurfaceText(wait.waitId, "open_wait", findings);
    }
    if (wait.waitClass !== undefined) {
      scanSurfaceText(wait.waitClass, "open_wait", findings);
    }
  }
  for (const extra of input.extraManifestFields ?? []) {
    scanSurfaceText(extra, "manifest_field", findings);
  }
  const diffText = new TextDecoder().decode(input.uncommittedDiffBytes);
  scanSurfaceText(diffText, "diff", findings);

  return {
    passed: findings.length === 0,
    findings,
  };
};

/** Effect helper that fails with `CheckpointPortError(reason: "checkpoint_secret_detected")` on any finding. */
export const assertCheckpointSecretFree = (
  input: ScanCheckpointPayloadInput,
  checkpointId?: string,
): Effect.Effect<void, CheckpointPortError> =>
  Effect.suspend(() => {
    const result = scanCheckpointPayload(input);
    if (result.passed) return Effect.void;
    const summary = result.findings.map((f) => `${f.rule}@${f.surface}`).join(", ");
    return Effect.fail(
      new CheckpointPortError({
        reason: "checkpoint_secret_detected",
        ...(checkpointId === undefined ? {} : { checkpointId }),
        message: `Checkpoint rejected by mandatory secret scanner before persistence (${summary}).`,
      }),
    );
  });

/** Effect service wrapper around the mandatory C1-4 checkpoint secret scanner. */
export class CheckpointSecretScanner extends Context.Service<
  CheckpointSecretScanner,
  {
    readonly scan: (input: ScanCheckpointPayloadInput) => SecretScanResult;
    readonly assertSecretFree: (
      input: ScanCheckpointPayloadInput,
      checkpointId?: string,
    ) => Effect.Effect<void, CheckpointPortError>;
  }
>()("t3/factory/fleet/checkpoints/CheckpointSecretScanner") {}

export const layer = Layer.succeed(
  CheckpointSecretScanner,
  CheckpointSecretScanner.of({
    scan: scanCheckpointPayload,
    assertSecretFree: assertCheckpointSecretFree,
  }),
);
