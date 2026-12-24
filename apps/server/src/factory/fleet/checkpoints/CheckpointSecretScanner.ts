import type { CheckpointOpenWait } from "@t3tools/contracts/factoryCheckpoints";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CheckpointPortError } from "./CheckpointPort.ts";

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
  readonly precheck?: (text: string) => boolean;
}

const TOKEN_AND_SECRET_RULES: ReadonlyArray<PatternRule> = [
  {
    name: "private_key_pem",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    detail: "PEM private key header detected",
    precheck: (t) => t.includes("PRIVATE KEY"),
  },
  {
    name: "aws_access_key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    detail: "AWS access key ID detected",
    precheck: (t) => t.includes("AKIA") || t.includes("ASIA"),
  },
  {
    name: "github_token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    detail: "GitHub personal access or fine-grained token detected",
    precheck: (t) => t.includes("gh") || t.includes("github_pat_"),
  },
  {
    name: "expo_token",
    regex: /\bexpo_[A-Za-z0-9_-]{16,}\b/i,
    detail: "Expo access token detected",
    precheck: (t) => t.toLowerCase().includes("expo_"),
  },
  {
    name: "stripe_key",
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
    detail: "Stripe API key detected",
    precheck: (t) => t.includes("_live_") || t.includes("_test_"),
  },
  {
    name: "openai_or_anthropic_key",
    regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
    detail: "Provider secret API key detected",
    precheck: (t) => t.includes("sk-"),
  },
  {
    name: "slack_token",
    regex:
      /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,})\b/,
    detail: "Slack token or webhook secret detected",
    precheck: (t) => t.includes("xox") || t.includes("hooks.slack.com"),
  },
  {
    name: "authorization_header",
    regex:
      /(?:\bAuthorization\s*:\s*["']?|\b["']Authorization["']\s*,\s*["'])(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/i,
    detail: "HTTP Authorization credential header detected",
    precheck: (t) => t.toLowerCase().includes("authorization"),
  },
  {
    name: "bearer_token",
    regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}\b/,
    detail: "Bearer or Basic token credential detected",
    precheck: (t) => t.includes("Bearer ") || t.includes("Basic "),
  },
  {
    name: "npm_auth_token",
    regex: /_authToken\s*=\s*[^\s"'$]{8,}/,
    detail: "npm registry _authToken detected",
    precheck: (t) => t.includes("_authToken"),
  },
  {
    name: "credential_url",
    regex: /\b[a-z][a-z0-9+.-]{0,15}:\/\/[^/\s:@]{1,64}:[^/\s@]{3,128}@/i,
    detail: "URL with embedded user:password credentials detected",
    precheck: (t) => t.includes("://") && t.includes("@"),
  },
];

const MAX_JWT_TOKEN_LENGTH = 8_192;

const isBase64UrlCode = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 45 ||
  code === 95;

const isWordBoundaryCode = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 95;

// Strictly O(N) linear JWT detector (header.payload.signature starting with `eyJ...eyJ...`).
// Avoids quadratic backtracking on repeated `eyJ-` runs while preserving bounded token length.
const containsJwtTokenLinear = (text: string): boolean => {
  const len = text.length;
  let searchFrom = 0;

  while (searchFrom < len) {
    const pos = text.indexOf("eyJ", searchFrom);
    if (pos === -1) return false;

    if (pos > 0 && isWordBoundaryCode(text.charCodeAt(pos - 1))) {
      searchFrom = pos + 3;
      continue;
    }

    // Walk the entire contiguous base64url run starting at `pos` once so every character is visited O(1) times.
    let i = pos + 3;
    while (i < len && isBase64UrlCode(text.charCodeAt(i))) {
      i += 1;
    }

    if (i >= len || text.charCodeAt(i) !== 46) {
      // No `.` follows this contiguous base64url run, so no `eyJ` inside `[pos, i)` can start a JWT either.
      searchFrom = i + 1;
      continue;
    }

    // Find the start of the header within the last MAX_JWT_TOKEN_LENGTH chars before `.`.
    let headerStart = pos;
    if (i - headerStart > MAX_JWT_TOKEN_LENGTH) {
      const windowStart = Math.max(pos, i - MAX_JWT_TOKEN_LENGTH);
      const candidate = text.lastIndexOf("eyJ", i - 11);
      if (
        candidate < windowStart ||
        (candidate > 0 && isWordBoundaryCode(text.charCodeAt(candidate - 1)))
      ) {
        searchFrom = i + 1;
        continue;
      }
      headerStart = candidate;
    }

    const headerLen = i - headerStart;
    if (headerLen >= 11 && text.startsWith("eyJ", i + 1)) {
      const tokenLimit = Math.min(len, headerStart + MAX_JWT_TOKEN_LENGTH);
      let j = i + 4;
      while (j < tokenLimit && isBase64UrlCode(text.charCodeAt(j))) {
        j += 1;
      }
      const payloadLen = j - (i + 1);
      if (payloadLen >= 11 && j < tokenLimit && text.charCodeAt(j) === 46) {
        let k = j + 1;
        while (k < tokenLimit && isBase64UrlCode(text.charCodeAt(k))) {
          k += 1;
        }
        const sigLen = k - (j + 1);
        const endBoundaryOk = k === len || !isWordBoundaryCode(text.charCodeAt(k));
        if (sigLen >= 8 && endBoundaryOk) {
          return true;
        }
      }
    }

    searchFrom = i + 1;
  }

  return false;
};

// Word-level tokenizer for identifiers (`fooBar_baz-qux` -> `["foo", "bar", "baz", "qux"]`).
const splitKeyTokens = (keyName: string): ReadonlyArray<string> => {
  const expanded = keyName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
  return expanded
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
};

// Non-secret structural metadata / URL suffixes that indicate the value is metadata rather than a credential.
const NON_SECRET_TRAILING_TOKENS = new Set([
  "kind",
  "type",
  "format",
  "name",
  "ref",
  "id",
  "length",
  "len",
  "policy",
  "header",
  "prefix",
  "suffix",
  "field",
  "column",
  "ttl",
  "ms",
  "expiry",
  "expires",
  "count",
  "index",
  "mode",
  "scope",
  "status",
  "state",
  "url",
  "uri",
  "endpoint",
  "path",
  "route",
  "schema",
  "file",
]);

// UI-word suffixes/prefixes: ONLY exempt when the assigned VALUE itself looks like a UI phrase/label,
// NEVER when the key ends in a strong secret suffix (`_SECRET`, `_TOKEN`) or the value is a credential token.
const UI_TRAILING_TOKENS = new Set([
  "placeholder",
  "label",
  "hint",
  "prompt",
  "message",
  "title",
  "description",
  "error",
  "text",
]);

const UI_LEADING_TOKENS = new Set([
  "forgot",
  "reset",
  "confirm",
  "enter",
  "invalid",
  "missing",
  "label",
  "hint",
  "placeholder",
]);

const STRONG_SECRET_TRAILING_TOKENS = new Set([
  "secret",
  "token",
  "apikey",
  "passwd",
  "passphrase",
  "pwd",
  "credential",
  "credentials",
]);

const DIRECT_SECRET_TOKENS = new Set([
  "password",
  "passwd",
  "pgpassword",
  "pass",
  "passphrase",
  "pwd",
  "secret",
  "token",
  "apikey",
  "credential",
  "credentials",
]);

const KEY_PAIR_PREFIX_TOKENS = new Set([
  "api",
  "private",
  "access",
  "secret",
  "signing",
  "auth",
  "encryption",
  "encrypt",
  "master",
  "client",
  "webhook",
  "session",
  "jwt",
  "hmac",
  "ssh",
  "gpg",
  "tls",
  "ssl",
  "db",
]);

const NON_SECRET_HASH_KEY_TOKENS = new Set([
  "hash",
  "sha",
  "sha256",
  "sha512",
  "digest",
  "checksum",
  "commit",
  "lock",
  "lockhash",
  "integrity",
  "etag",
  "fingerprint",
]);

const NON_SECRET_ID_TRAILING_TOKENS = new Set([
  "id",
  "oid",
  "cid",
  "ref",
  "rev",
  "revision",
  "uuid",
  "blob",
]);

const classifyKeyName = (
  keyName: string,
): {
  readonly isSecretKey: boolean;
  readonly isEntropyKey: boolean;
  readonly isUiCandidateKey: boolean;
} => {
  const tokens = splitKeyTokens(keyName);
  if (tokens.length === 0) {
    return { isSecretKey: false, isEntropyKey: false, isUiCandidateKey: false };
  }

  const last = tokens[tokens.length - 1]!;
  const secondLast = tokens.length >= 2 ? tokens[tokens.length - 2]! : null;
  const first = tokens[0]!;

  if (NON_SECRET_TRAILING_TOKENS.has(last)) {
    return { isSecretKey: false, isEntropyKey: false, isUiCandidateKey: false };
  }
  // e.g. `AUTH_TOKEN_STORAGE_KEY`, `SESSION_CACHE_KEY`
  if (
    last === "key" &&
    (secondLast === "storage" ||
      secondLast === "cache" ||
      secondLast === "map" ||
      secondLast === "sort")
  ) {
    return { isSecretKey: false, isEntropyKey: false, isUiCandidateKey: false };
  }

  const hasStrongSecretSuffix =
    STRONG_SECRET_TRAILING_TOKENS.has(last) ||
    (last === "key" && secondLast !== null && KEY_PAIR_PREFIX_TOKENS.has(secondLast));
  const isUiCandidateKey =
    !hasStrongSecretSuffix && (UI_LEADING_TOKENS.has(first) || UI_TRAILING_TOKENS.has(last));

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (DIRECT_SECRET_TOKENS.has(tok)) {
      return { isSecretKey: true, isEntropyKey: true, isUiCandidateKey };
    }
    if (tok === "key" && i > 0 && KEY_PAIR_PREFIX_TOKENS.has(tokens[i - 1]!)) {
      return { isSecretKey: true, isEntropyKey: true, isUiCandidateKey };
    }
  }

  // Exact word "auth" (NEVER "author", "authorization" alone unless paired with secret/token/key above)
  if (tokens.includes("auth")) {
    return { isSecretKey: false, isEntropyKey: true, isUiCandidateKey };
  }

  return { isSecretKey: false, isEntropyKey: false, isUiCandidateKey: false };
};

const isHashOrDigestKeyName = (keyName: string): boolean => {
  const tokens = splitKeyTokens(keyName);
  if (tokens.length === 0) return false;
  const last = tokens[tokens.length - 1]!;
  if (NON_SECRET_ID_TRAILING_TOKENS.has(last)) return true;
  return tokens.some((tok) => NON_SECRET_HASH_KEY_TOKENS.has(tok));
};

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
  "yield*",
]);

const DECL_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "readonly",
  "public",
  "private",
  "protected",
  "type",
  "interface",
]);

const TS_MEMBER_OR_INDEX_EXPR_RE =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)|(?:\??\[[^\r\n\]]+\]))+!?$/;
const TS_CALL_EXPR_RE =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)*(?:<[^>\r\n]+>)?\([^)\r\n]*\)!?$/;
const TS_SHORT_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,19}$/;

// Anchored placeholder detector (never a loose prefix match that would exempt `example<32hex>` or `$T<secret>`).
const isAnchoredPlaceholder = (value: string): boolean => {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (
    /^(?:placeholder|example|dummy|sample|changeme|redacted|xxxx+|test[-_]?only)$/i.test(trimmed)
  ) {
    return true;
  }
  if (/^YOUR_[A-Z0-9_]{1,48}$/.test(trimmed)) return true;
  if (/^\[REDACTED(?:_[A-Z0-9_]+)?\]$/i.test(trimmed)) return true;
  if (/^<[A-Za-z0-9_.-]{1,40}>$/.test(trimmed)) return true;
  if (/^\$\{[A-Za-z_][A-Za-z0-9_.-]*(?::?[-+?][^}\r\n]{0,64})?\}$/.test(trimmed)) return true;
  if (/^\$\{\{\s*[A-Za-z_][A-Za-z0-9_.-]*(?:\s*[^}\r\n]{0,96})?\s*\}\}$/.test(trimmed)) return true;
  if (/^process\.env\.[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return true;
  if (
    /^(?:test|dummy|example|sample|mock)[-_](?:token|secret|key|password)[-_]\d{1,12}$/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  return false;
};

// Benign quoted values (R2-S2-08 / N-7): credential-less URLs, UI/i18n phrases, HTTP headers,
// storage keys, ALL_CAPS env var names, and dynamic template-literal key prefixes (`session:${userId}`).
const isBenignQuotedValue = (
  value: string,
  keyName: string,
  declKeyword: string | undefined,
  isUiCandidateKey: boolean,
  valueQuote: '"' | "'" | "`",
): boolean => {
  const trimmed = value.trim();
  // 0. Dynamic JS/TS template literal containing `${...}` interpolation with only a short benign
  // prefix/delimiter outside the interpolated expressions (e.g. `` `session:${userId}` ``).
  if (valueQuote === "`" && trimmed.includes("${") && trimmed.includes("}")) {
    const staticRemainder = trimmed.replace(/\$\{[^}\r\n]{1,128}\}/g, "").trim();
    if (
      staticRemainder.length === 0 ||
      (staticRemainder.length < 12 && /^[A-Za-z0-9_.:/\s-]*$/.test(staticRemainder))
    ) {
      return true;
    }
  }
  // 1. Credential-less http:// or https:// URL (`authorizationUrl`, `tokenEndpoint`).
  if (/^https?:\/\/[^@\s]+$/i.test(trimmed)) {
    return true;
  }
  // 2. HTTP header name (`x-factory-lease-token`, `x-api-key`).
  if (/^x-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(trimmed)) {
    return true;
  }
  // 3. ALL_CAPS env-var reference name (`FACTORY_INTAKE_BUGSNAG_SECRET`).
  if (/^[A-Z]{2,}(?:_[A-Z]{2,})+$/.test(trimmed)) {
    return true;
  }
  // 4. Dotted lowercase storage/config key on variable declarations (`factory.auth.session-token`).
  if (
    declKeyword !== undefined &&
    /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*){2,}$/.test(trimmed) &&
    trimmed.includes("-")
  ) {
    return true;
  }
  // 5. Single Title-Case i18n label matching the key name itself (e.g. `"password": "Password"`).
  if (
    valueQuote === '"' &&
    trimmed.toLowerCase() === keyName.toLowerCase() &&
    /^[A-Z][a-z]{3,20}$/.test(trimmed)
  ) {
    return true;
  }
  // 6. Natural-language UI/i18n sentences (`Enter your password`, `Forgot your password?`, `At least 8 characters`).
  const tokens = splitKeyTokens(keyName);
  const isPassphraseKey = tokens.includes("passphrase");
  if (!isPassphraseKey && /\s/.test(trimmed)) {
    if (
      /^(?:enter|forgot|reset|confirm|change|update|create|choose|re-enter|please|invalid|missing|incorrect|your|must|cannot|failed to)\s+[A-Za-z0-9\s'".,!?:-]+$/i.test(
        trimmed,
      ) ||
      /^[A-Z][a-z]+(?:\s+[a-zA-Z']+){1,12}[?!.]$/.test(trimmed)
    ) {
      return true;
    }
    if (isUiCandidateKey) {
      const words = trimmed.split(/\s+/);
      const looksLikeUiProse =
        words.length >= 2 &&
        words.every(
          (w) =>
            /^[A-Za-z0-9][A-Za-z0-9'.,!?:-]{0,20}$/.test(w) &&
            !(w.length >= 12 && /[a-z]/.test(w) && /[A-Z]/.test(w) && /\d/.test(w)),
        );
      if (looksLikeUiProse) {
        return true;
      }
    }
  }
  return false;
};

const isLikelyCodeExpression = (
  value: string,
  separator: string,
  declKeyword: string | undefined,
  keyName: string,
  lineAfterValue: string,
  isYamlFile: boolean,
): boolean => {
  // Bare `.env`-style assignments (`KEY=value` with no declaration keyword and no dotted key)
  // are ALWAYS treated as real secret assignments — NEVER skipped as code expressions.
  if (separator === "=" && declKeyword === undefined && !keyName.includes(".")) {
    return false;
  }

  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (TS_OR_CODE_KEYWORDS.has(lower)) return true;

  if (
    (lower === "yield*" || lower === "await" || lower === "yield") &&
    /^\s+[A-Za-z_$]/.test(lineAfterValue)
  ) {
    return true;
  }

  if (TS_CALL_EXPR_RE.test(trimmed)) return true;
  if (
    /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)*(?:<[^>\r\n]+>)?\([^)\r\n]*$/.test(
      trimmed,
    ) &&
    lineAfterValue.includes(")")
  ) {
    return true;
  }
  if (
    /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(trimmed) &&
    lineAfterValue.startsWith("(")
  ) {
    return true;
  }

  if (TS_MEMBER_OR_INDEX_EXPR_RE.test(trimmed)) {
    const segments = trimmed.split(".");
    if (segments.length >= 3 && segments.every((seg) => seg.length >= 8)) {
      return false;
    }
    return true;
  }

  if (
    /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)*\??\[[^\r\n\]]*$/.test(trimmed) &&
    lineAfterValue.includes("]")
  ) {
    return true;
  }

  if (/^[A-Za-z_$][A-Za-z0-9_$]*!$/.test(trimmed)) return true;

  if (separator === ":" && !isYamlFile) {
    // Only skip unquoted `key: value` as a TS type/identifier when there is an explicit TS/JS
    // syntax cue (trailing comma/semicolon/brace/union, declaration keyword, or PascalCase type)
    // and NO digits — unquoted YAML scalars like `password: supersecretval` are flagged!
    const hasTrailingCodeDelimiter = /^\s*[,;})|&]/.test(lineAfterValue);
    const isPascalType = /^[A-Z][a-zA-Z]{1,19}$/.test(trimmed);
    if (
      TS_SHORT_IDENTIFIER_RE.test(trimmed) &&
      !/\d/.test(trimmed) &&
      (hasTrailingCodeDelimiter || declKeyword !== undefined || isPascalType)
    ) {
      return true;
    }
  }

  if (
    separator === "=" &&
    keyName.includes(".") &&
    TS_SHORT_IDENTIFIER_RE.test(trimmed) &&
    !/\d/.test(trimmed)
  ) {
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
  /^(?:\+\+\+|---|diff --git)\s+[^\n]{0,300}(?:\/(?:id_rsa|id_ed25519|id_dsa|\.netrc|\.pypirc)|\.[a-z0-9_-]*\.(?:pem|p12|pfx|p8|jks|keystore)|\/[^/\s"]+\.(?:pem|p12|pfx|p8|jks|keystore))["']?(?:\s|$)/gim;

const inspectBinaryHunks = (
  diffText: string,
): { readonly hasNewBinary: boolean; readonly hasTrackedBinary: boolean } => {
  if (!diffText.includes("GIT binary patch") && !diffText.includes("Binary files ")) {
    return { hasNewBinary: false, hasTrackedBinary: false };
  }
  let hasNewBinary = false;
  let hasTrackedBinary = false;
  const sections = diffText.split(/^diff --git /m);
  for (const section of sections) {
    if (section.length === 0) continue;
    const isBinary =
      /^GIT binary patch\b/m.test(section) || /^Binary files .+ differ$/m.test(section);
    if (!isBinary) continue;
    const isNewFile =
      /^new file mode /m.test(section) ||
      /^---\s+\/dev\/null/m.test(section) ||
      /^Binary files \/dev\/null and /m.test(section);
    if (isNewFile) {
      hasNewBinary = true;
    } else {
      hasTrackedBinary = true;
    }
  }
  return { hasNewBinary, hasTrackedBinary };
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

interface ExtractedAssignment {
  readonly declKeyword: string | undefined;
  readonly keyName: string;
  readonly keyQuoted: boolean;
  readonly separator: "=" | ":";
  readonly value: string;
  readonly valueQuote: '"' | "'" | "`" | null;
  readonly lineAfterValue: string;
}

const MAX_LEFT_WINDOW = 96;
const MAX_RIGHT_WINDOW = 512;
const KEY_BEFORE_SEP_RE =
  /(?:^|[\s,+;({[])(?:(const|let|var|readonly|public|private|protected|type|interface)\s+)?(["']?)([A-Za-z_][A-Za-z0-9_.-]{0,63})\2\s*$/;
const BARE_HEX_64_RE = /\b[0-9a-f]{64}\b/i;

const extractAssignmentsFromLine = (line: string): ReadonlyArray<ExtractedAssignment> => {
  if (!line.includes("=") && !line.includes(":")) return [];
  const results: Array<ExtractedAssignment> = [];
  const len = line.length;

  for (let i = 0; i < len; i += 1) {
    const ch = line[i];
    if (ch !== "=" && ch !== ":") continue;
    // Skip `==`, `===`, `=>`, `!=`, `<=`, `>=`, `::`, `:=` handled at second char, and `://` URL schemes.
    if (ch === "=") {
      const prev = i > 0 ? line[i - 1] : "";
      const next = i + 1 < len ? line[i + 1] : "";
      if (
        prev === "=" ||
        prev === "!" ||
        prev === "<" ||
        prev === ">" ||
        next === "=" ||
        next === ">"
      ) {
        continue;
      }
    } else if (ch === ":") {
      const next = i + 1 < len ? line[i + 1] : "";
      const next2 = i + 2 < len ? line[i + 2] : "";
      if (next === ":" || (next === "/" && next2 === "/")) continue;
    }

    const leftStart = Math.max(0, i - MAX_LEFT_WINDOW);
    const leftSlice = line.slice(leftStart, i);
    const keyMatch = KEY_BEFORE_SEP_RE.exec(leftSlice);
    if (keyMatch === null) continue;

    const rawDecl = keyMatch[1];
    const declKeyword = rawDecl !== undefined && DECL_KEYWORDS.has(rawDecl) ? rawDecl : undefined;
    const keyQuoted = (keyMatch[2] ?? "").length > 0;
    const keyName = keyMatch[3] ?? "";
    if (keyName.length === 0) continue;

    const rightEnd = Math.min(len, i + 1 + MAX_RIGHT_WINDOW);
    const rightSlice = line.slice(i + 1, rightEnd);
    const wsMatch = /^[ \t]*/.exec(rightSlice);
    const valOffset = wsMatch?.[0].length ?? 0;
    if (valOffset >= rightSlice.length) continue;

    const firstChar = rightSlice[valOffset];
    let value = "";
    let valueQuote: '"' | "'" | "`" | null = null;
    let consumed = valOffset;

    if (firstChar === '"' || firstChar === "'" || firstChar === "`") {
      valueQuote = firstChar;
      let endQuote = -1;
      for (let j = valOffset + 1; j < rightSlice.length; j += 1) {
        if (rightSlice[j] === "\\" && j + 1 < rightSlice.length) {
          j += 1;
          continue;
        }
        if (rightSlice[j] === firstChar) {
          endQuote = j;
          break;
        }
      }
      if (endQuote === -1) continue;
      value = rightSlice.slice(valOffset + 1, endQuote);
      consumed = endQuote + 1;
    } else {
      const rest = rightSlice.slice(valOffset);
      const exprMatch = rest.startsWith("${{")
        ? /^\$\{\{[^}\r\n]{1,128}\}\}/.exec(rest)
        : rest.startsWith("${")
          ? /^\$\{[^}\r\n]{1,128}\}/.exec(rest)
          : null;
      const unquotedMatch = exprMatch ?? /^[^\s"',;)\]}`]+/.exec(rest);
      if (unquotedMatch === null) continue;
      value = unquotedMatch[0];
      consumed = valOffset + value.length;
    }

    const lineAfterValue = rightSlice.slice(consumed);
    results.push({
      declKeyword,
      keyName,
      keyQuoted,
      separator: ch,
      value,
      valueQuote,
      lineAfterValue,
    });
  }

  return results;
};

const scanSurfaceText = (
  text: string,
  surface: SecretScanSurface,
  findings: Array<SecretScanFinding>,
): void => {
  if (text.length === 0) return;

  for (const rule of TOKEN_AND_SECRET_RULES) {
    if (rule.precheck !== undefined && !rule.precheck(text)) continue;
    if (rule.regex.test(text)) {
      findings.push({
        rule: rule.name,
        surface,
        detail: rule.detail,
      });
    }
  }

  if (text.includes("eyJ") && containsJwtTokenLinear(text)) {
    findings.push({
      rule: "jwt_token",
      surface,
      detail: "JSON Web Token (JWT) detected",
    });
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

    const binaryInfo = inspectBinaryHunks(text);
    if (binaryInfo.hasNewBinary) {
      findings.push({
        rule: "untracked_binary_hunk",
        surface: "diff",
        detail: "Diff contains a binary hunk from an untracked file",
      });
    }
    if (binaryInfo.hasTrackedBinary) {
      findings.push({
        rule: "binary_patch_hunk",
        surface: "diff",
        detail: "Diff contains a binary patch hunk for an existing tracked file",
      });
    }
  }

  const rawLines = text.split(/\r?\n/);
  let currentFileIsYaml = false;
  let foundJsonSecret = false;
  let foundAssignment = false;
  let foundHighEntropy = false;
  let foundBareHex64 = false;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
    const rawLine = rawLines[lineIdx]!;

    if (surface === "diff" && (rawLine.startsWith("diff --git ") || rawLine.startsWith("+++ "))) {
      currentFileIsYaml = /\.ya?ml["']?(?:\s|$)/i.test(rawLine);
      continue;
    }

    // Join multi-line continuations such as `SIGNING_SECRET =\n  "superSecretVal123"` (R2-S2-07),
    // but NEVER join nested YAML/object mapping keys such as `password:\n  valueFrom:` (N-7).
    let effectiveLine = rawLine;
    if (lineIdx + 1 < rawLines.length) {
      const trimmedRight = rawLine.trimEnd();
      if (trimmedRight.endsWith("=") || trimmedRight.endsWith(":")) {
        const nextRaw = rawLines[lineIdx + 1]!;
        const isAddedDiff = surface === "diff" && rawLine.startsWith("+");
        const nextContent =
          isAddedDiff && nextRaw.startsWith("+")
            ? nextRaw.slice(1).trimStart()
            : nextRaw.trimStart();
        const nextIsNestedMappingKey =
          /^[A-Za-z_][A-Za-z0-9_.-]*\s*:/.test(nextContent) || nextContent.startsWith("- ");
        const nextStartsWithQuote =
          nextContent.startsWith('"') || nextContent.startsWith("'") || nextContent.startsWith("`");
        const shouldJoin =
          nextContent.length >= 6 &&
          !nextContent.startsWith("diff --git ") &&
          !nextIsNestedMappingKey &&
          (!trimmedRight.endsWith(":") || nextStartsWithQuote);
        if (shouldJoin) {
          effectiveLine = `${trimmedRight} ${nextContent}`;
        }
      }
    }

    const assignments = extractAssignmentsFromLine(effectiveLine);
    for (const item of assignments) {
      const candidate = item.value;
      if (candidate.length < 6) continue;
      if (isAnchoredPlaceholder(candidate)) continue;

      const { isSecretKey, isEntropyKey, isUiCandidateKey } = classifyKeyName(item.keyName);

      // R2-S2-07: Bare 64-hex string constant (non-hash key) on diff/text surfaces.
      if (
        !foundBareHex64 &&
        surface !== "source_commit" &&
        surface !== "dependency_lock_hash" &&
        item.valueQuote !== null &&
        candidate.length === 64 &&
        BARE_HEX_64_RE.test(candidate) &&
        !isHashOrDigestKeyName(item.keyName) &&
        shannonEntropy(candidate) >= 3.2
      ) {
        findings.push({
          rule: "high_entropy_hex_secret",
          surface,
          detail: "High-entropy 64-character hex secret literal detected",
        });
        foundBareHex64 = true;
      }

      if (!isSecretKey && !isEntropyKey) continue;

      if (item.valueQuote !== null) {
        if (TS_OR_CODE_KEYWORDS.has(candidate.toLowerCase())) continue;
        if (
          isBenignQuotedValue(
            candidate,
            item.keyName,
            item.declKeyword,
            isUiCandidateKey,
            item.valueQuote,
          )
        ) {
          continue;
        }
      } else {
        if (
          isLikelyCodeExpression(
            candidate,
            item.separator,
            item.declKeyword,
            item.keyName,
            item.lineAfterValue,
            currentFileIsYaml,
          )
        ) {
          continue;
        }
      }

      if (isSecretKey) {
        if (
          !foundJsonSecret &&
          item.keyQuoted &&
          item.separator === ":" &&
          item.valueQuote === '"'
        ) {
          findings.push({
            rule: "json_secret_field",
            surface,
            detail: "JSON secret property value detected",
          });
          foundJsonSecret = true;
        }
        if (!foundAssignment) {
          findings.push({
            rule: "secret_key_assignment",
            surface,
            detail: "Secret environment or config key assignment detected",
          });
          foundAssignment = true;
        }
      }

      if (
        !foundHighEntropy &&
        isEntropyKey &&
        candidate.length >= 16 &&
        shannonEntropy(candidate) >= 3.5
      ) {
        findings.push({
          rule: "high_entropy_secret",
          surface,
          detail: `High-entropy secret value assigned to '${item.keyName}'`,
        });
        foundHighEntropy = true;
      }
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
