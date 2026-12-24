// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 hashing of canonical payloads for ExternalPayloadRef.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  MAX_INTAKE_IDENTIFIER_LENGTH,
  type ExternalPayloadRef,
} from "@t3tools/contracts/factoryIntake";
import type { IntakeNormalizedEvent } from "@t3tools/factory-intake-sdk";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export type RedactionCategory =
  | "email"
  | "bearer_token"
  | "api_token"
  | "authorization_header"
  | "cookie"
  | "query_secret"
  | "ip_address"
  | "private_key"
  | "credential_url"
  | "secret_assignment"
  | "sensitive_field"
  | "oversized_stack_frame";

export interface PayloadRedactionOptions {
  readonly maxSummaryLength?: number;
  readonly maxStackFrames?: number;
  readonly maxStackFrameChars?: number;
}

export interface RedactPayloadInput {
  readonly summary: string;
  readonly sourceRecordUrl: string | null;
  readonly vendorEventId: string | null;
  readonly rawPayload: Readonly<Record<string, unknown>>;
  readonly options?: PayloadRedactionOptions;
}

export interface RedactedPayloadResult {
  readonly redactedSummary: string;
  readonly sourceRecordUrl: string | null;
  readonly externalPayloadRef: ExternalPayloadRef;
  readonly redactedCategories: ReadonlyArray<RedactionCategory>;
}

export { MAX_INTAKE_IDENTIFIER_LENGTH };

const DEFAULT_MAX_SUMMARY_LENGTH = 2_048;
const DEFAULT_MAX_STACK_FRAMES = 8;
const DEFAULT_MAX_STACK_FRAME_CHARS = 240;

interface TextRedactionRule {
  readonly category: RedactionCategory;
  readonly regex: RegExp;
  readonly replace: (match: string, ...groups: ReadonlyArray<string>) => string;
  readonly precheck?: (text: string) => boolean;
}

const SENSITIVE_QUERY_PARAMS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth_token",
  "api_key",
  "apikey",
  "api-key",
  "key",
  "secret",
  "client_secret",
  "auth",
  "password",
  "passwd",
  "pwd",
  "sig",
  "signature",
  "sentry_key",
  "sentry_secret",
  "bugsnag_api_key",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "jwt",
  "session",
  "session_id",
  "sessionid",
  "cookie",
  "code",
]);

const SENSITIVE_PAYLOAD_KEY_RE =
  /(?:^|[_-])(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|pwd|secret|token|apikey|api_key|api-key|access_key|private_key|client_secret|signing_secret|webhook_secret|session_id|sessionid|csrf|x-api-key|x-auth-token|bugsnag-api-key|bugsnag_api_key|sentry_key|sentry_secret|credit_card|card_number|cvv|ssn|email|user_email|ip|ip_address|client_ip|remote_addr|x-forwarded-for|x-real-ip)(?:$|[_-])/i;

const STACK_PAYLOAD_KEY_RE =
  /(?:^|[_-])(?:stack|stacktrace|stack_trace|frames|stack_frames|backtrace)(?:$|[_-])/i;

const STACK_FRAME_LINE_RE =
  /^\s*(?:at\s+.+|File\s+"[^"]+",\s+line\s+\d+.*|#\d+\s+(?:0x[0-9a-f]+\s+)?in\s+.+)/i;

const TEXT_REDACTION_RULES: ReadonlyArray<TextRedactionRule> = [
  {
    category: "authorization_header",
    regex:
      /\b((?:Proxy-)?Authorization|X-Api-Key|X-Auth-Token|Bugsnag-Api-Key|Sentry-Auth-Token)\s*:\s*([^\r\n;,]+)/gi,
    replace: (_match, headerName = "Authorization") => `${headerName}: [REDACTED_AUTH]`,
    precheck: (t) => t.includes(":"),
  },
  {
    category: "cookie",
    regex: /\b((?:Set-)?Cookie)\s*:\s*([^\r\n]+)/gi,
    replace: (_match, headerName = "Cookie") => `${headerName}: [REDACTED_COOKIE]`,
    precheck: (t) => t.includes(":") && t.toLowerCase().includes("cookie"),
  },
  {
    category: "credential_url",
    regex: /\b([a-z][a-z0-9+.-]{0,15}:\/\/)([^/\s:@]{1,64}(?::[^/\s@]{1,128})?)@([^\s"'<>]+)/gi,
    replace: (_match, scheme = "https://", _creds = "", rest = "") =>
      `${scheme}[REDACTED_CREDENTIALS]@${rest}`,
    precheck: (t) => t.includes("://") && t.includes("@"),
  },
  {
    category: "bearer_token",
    regex: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: (_match, scheme = "Bearer") => `${scheme} [REDACTED_TOKEN]`,
  },
  {
    category: "api_token",
    regex:
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|expo_[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|sntry[su]_[A-Za-z0-9._+/=-]{20,}|bugsnag_[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,})\b/gi,
    replace: () => "[REDACTED_TOKEN]",
  },
  {
    category: "secret_assignment",
    regex:
      /"([^"\r\n]{0,64}(?:password|passwd|pwd|secret|token|api_?key|apikey|private_?key|access_?key|credential|session_?id|cookie))"\s*:\s*"(?!\[REDACTED)[^"\r\n]+"/gi,
    replace: (_match, key = "secret") => `"${key}":"[REDACTED_SECRET]"`,
    precheck: (t) => t.includes('"') && t.includes(":"),
  },
  {
    category: "secret_assignment",
    regex:
      /(?:^|[\s,+;({[])([A-Za-z0-9_.-]{0,48}(?:API_KEY|APIKEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|ACCESS_KEY|AUTH_KEY|SIGNING_KEY|CLIENT_SECRET|PRIVATE_KEY|SIGNING_SECRET|WEBHOOK_SECRET|PASSWORD|PASSWD|PGPASSWORD|SECRET|TOKEN|CREDENTIAL|SESSION_ID|COOKIE)|pwd)\s*([:=])\s*['"]?(?!\[REDACTED)[^\s"',;&)\]}]+['"]?/gim,
    replace: (match, key = "SECRET", sep = "=") => {
      const leading = /^[\s,+;({[]/.test(match) ? match[0] : "";
      return `${leading}${key}${sep}[REDACTED_SECRET]`;
    },
    precheck: (t) => t.includes("=") || t.includes(":"),
  },
  {
    category: "ip_address",
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g,
    replace: () => "[REDACTED_IP]",
    precheck: (t) => t.includes("."),
  },
  {
    category: "ip_address",
    // Full 8-group IPv6 or compressed IPv6 containing `::` (avoids matching timestamps like 12:34:56 or scheme URLs).
    regex:
      /(?<![A-Za-z0-9:_])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,5}|(?:[0-9a-fA-F]{1,4}:){1,7}:|::(?:ffff(?::0{1,4})?:)?(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)|::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}|::1)(?![A-Za-z0-9:_])/g,
    replace: () => "[REDACTED_IP]",
    precheck: (t) => t.includes(":"),
  },
];

const isEmailLocalChar = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 46 ||
  code === 95 ||
  code === 37 ||
  code === 43 ||
  code === 45;

const isEmailDomainChar = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 46 ||
  code === 45;

const isWordChar = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 95;

const isBase64UrlChar = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 45 ||
  code === 95;

const MAX_JWT_TOKEN_LENGTH = 8_192;

const PEM_PRIVATE_KEY_HEADERS: ReadonlyArray<string> = [
  "-----BEGIN PRIVATE KEY-----",
  "-----BEGIN RSA PRIVATE KEY-----",
  "-----BEGIN EC PRIVATE KEY-----",
  "-----BEGIN DSA PRIVATE KEY-----",
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "-----BEGIN PGP PRIVATE KEY-----",
  "-----BEGIN ENCRYPTED PRIVATE KEY-----",
];

const PEM_PRIVATE_KEY_FOOTERS: ReadonlyArray<string> = [
  "-----END PRIVATE KEY-----",
  "-----END RSA PRIVATE KEY-----",
  "-----END EC PRIVATE KEY-----",
  "-----END DSA PRIVATE KEY-----",
  "-----END OPENSSH PRIVATE KEY-----",
  "-----END PGP PRIVATE KEY-----",
  "-----END ENCRYPTED PRIVATE KEY-----",
];

const matchPrefixAt = (
  text: string,
  pos: number,
  prefixes: ReadonlyArray<string>,
): string | null => {
  for (const prefix of prefixes) {
    if (text.startsWith(prefix, pos)) return prefix;
  }
  return null;
};

// Strictly O(N) linear-time PEM private key block/header redactor with zero quadratic rescanning.
const redactPemPrivateKeysLinear = (
  text: string,
  categories: Set<RedactionCategory>,
): { readonly text: string; readonly count: number } => {
  if (!text.includes("PRIVATE KEY")) return { text, count: 0 };

  let pos = text.indexOf("-----BEGIN ", 0);
  if (pos === -1) return { text, count: 0 };

  let out = "";
  let cursor = 0;
  let count = 0;
  // Monotonic cached footer search state so `indexOf("-----END ", ...)` scans the string at most once.
  let nextFooterStart = -2; // -2 = uninitialized, -1 = none left
  let nextFooterEnd = -1;

  const findNextFooterFrom = (minPos: number): { readonly start: number; readonly end: number } => {
    if (nextFooterStart === -1) return { start: -1, end: -1 };
    if (nextFooterStart >= minPos) return { start: nextFooterStart, end: nextFooterEnd };
    let search = Math.max(minPos, nextFooterEnd > 0 ? nextFooterEnd : minPos);
    while (search < text.length) {
      const endPos = text.indexOf("-----END ", search);
      if (endPos === -1) {
        nextFooterStart = -1;
        nextFooterEnd = -1;
        return { start: -1, end: -1 };
      }
      const footer = matchPrefixAt(text, endPos, PEM_PRIVATE_KEY_FOOTERS);
      if (footer !== null) {
        nextFooterStart = endPos;
        nextFooterEnd = endPos + footer.length;
        return { start: nextFooterStart, end: nextFooterEnd };
      }
      search = endPos + 9;
    }
    nextFooterStart = -1;
    nextFooterEnd = -1;
    return { start: -1, end: -1 };
  };

  while (pos !== -1) {
    const header = matchPrefixAt(text, pos, PEM_PRIVATE_KEY_HEADERS);
    if (header === null) {
      pos = text.indexOf("-----BEGIN ", pos + 11);
      continue;
    }
    const headerEnd = pos + header.length;
    const footer = findNextFooterFrom(headerEnd);
    const replaceEnd = footer.end !== -1 ? footer.end : text.length;

    out += text.slice(cursor, pos);
    out += "[REDACTED_PRIVATE_KEY]";
    cursor = replaceEnd;
    count += 1;
    categories.add("private_key");
    pos = text.indexOf("-----BEGIN ", cursor);
  }

  if (count === 0) return { text, count: 0 };
  out += text.slice(cursor);
  return { text: out, count };
};

// Strictly O(N) linear-time JWT redactor with bounded max token length and zero regex backtracking.
const redactJwtTokensLinear = (
  text: string,
  categories: Set<RedactionCategory>,
): { readonly text: string; readonly count: number } => {
  const len = text.length;
  let searchFrom = 0;
  let pos = text.indexOf("eyJ", searchFrom);
  if (pos === -1) return { text, count: 0 };

  let out = "";
  let cursor = 0;
  let count = 0;

  while (pos !== -1) {
    if (pos > 0 && isWordChar(text.charCodeAt(pos - 1))) {
      searchFrom = pos + 3;
      pos = text.indexOf("eyJ", searchFrom);
      continue;
    }

    let i = pos + 3;
    while (i < len && isBase64UrlChar(text.charCodeAt(i))) {
      i += 1;
    }

    if (i >= len || text.charCodeAt(i) !== 46) {
      searchFrom = i + 1;
      pos = text.indexOf("eyJ", searchFrom);
      continue;
    }

    let headerStart = pos;
    if (i - headerStart > MAX_JWT_TOKEN_LENGTH) {
      const windowStart = Math.max(pos, i - MAX_JWT_TOKEN_LENGTH);
      const candidate = text.lastIndexOf("eyJ", i - 11);
      if (
        candidate < windowStart ||
        (candidate > 0 && isWordChar(text.charCodeAt(candidate - 1)))
      ) {
        searchFrom = i + 1;
        pos = text.indexOf("eyJ", searchFrom);
        continue;
      }
      headerStart = candidate;
    }

    const headerLen = i - headerStart;
    if (headerLen >= 11 && text.startsWith("eyJ", i + 1)) {
      const tokenLimit = Math.min(len, headerStart + MAX_JWT_TOKEN_LENGTH);
      let j = i + 4;
      while (j < tokenLimit && isBase64UrlChar(text.charCodeAt(j))) {
        j += 1;
      }
      const payloadLen = j - (i + 1);
      if (payloadLen >= 11 && j < tokenLimit && text.charCodeAt(j) === 46) {
        let k = j + 1;
        while (k < tokenLimit && isBase64UrlChar(text.charCodeAt(k))) {
          k += 1;
        }
        const sigLen = k - (j + 1);
        const endBoundaryOk = k === len || !isWordChar(text.charCodeAt(k));
        if (sigLen >= 8 && endBoundaryOk) {
          out += text.slice(cursor, headerStart);
          out += "[REDACTED_TOKEN]";
          cursor = k;
          count += 1;
          categories.add("api_token");
          searchFrom = k;
          pos = text.indexOf("eyJ", searchFrom);
          continue;
        }
      }
    }

    searchFrom = i + 1;
    pos = text.indexOf("eyJ", searchFrom);
  }

  if (count === 0) return { text, count: 0 };
  out += text.slice(cursor);
  return { text: out, count };
};

// R2-S2-09: Strictly O(N) linear-time `@`-anchored email redactor with zero nested regex repetition.
const redactEmailsLinear = (
  text: string,
  categories: Set<RedactionCategory>,
): { readonly text: string; readonly count: number } => {
  let atIndex = text.indexOf("@");
  if (atIndex === -1) return { text, count: 0 };

  let out = "";
  let cursor = 0;
  let count = 0;

  while (atIndex !== -1) {
    let localStart = atIndex;
    const minLocal = Math.max(cursor, atIndex - 64);
    while (localStart > minLocal && isEmailLocalChar(text.charCodeAt(localStart - 1))) {
      localStart -= 1;
    }
    while (localStart < atIndex && text.charCodeAt(localStart) === 46) {
      localStart += 1;
    }

    let domainEnd = atIndex + 1;
    const maxDomain = Math.min(text.length, atIndex + 1 + 253);
    while (domainEnd < maxDomain && isEmailDomainChar(text.charCodeAt(domainEnd))) {
      domainEnd += 1;
    }
    while (domainEnd > atIndex + 1 && text.charCodeAt(domainEnd - 1) === 46) {
      domainEnd -= 1;
    }

    const localPart = text.slice(localStart, atIndex);
    const domainPart = text.slice(atIndex + 1, domainEnd);
    const prevOk = localStart === 0 || !isWordChar(text.charCodeAt(localStart - 1));
    const nextOk = domainEnd === text.length || !isWordChar(text.charCodeAt(domainEnd));
    const lastDot = domainPart.lastIndexOf(".");
    const tld = lastDot > 0 ? domainPart.slice(lastDot + 1) : "";
    const validDomain =
      lastDot > 0 &&
      tld.length >= 2 &&
      /^[A-Za-z]+$/.test(tld) &&
      !domainPart.startsWith(".") &&
      !domainPart.includes("..");

    if (localPart.length > 0 && prevOk && nextOk && validDomain) {
      out += text.slice(cursor, localStart);
      out += "[REDACTED_EMAIL]";
      cursor = domainEnd;
      count += 1;
      categories.add("email");
      atIndex = text.indexOf("@", cursor);
    } else {
      atIndex = text.indexOf("@", atIndex + 1);
    }
  }

  if (count === 0) return { text, count: 0 };
  out += text.slice(cursor);
  return { text: out, count };
};

const URL_WITH_QUERY_RE = /\bhttps?:\/\/[^\s"'<>]+/gi;

const redactUrlQuerySecrets = (
  urlText: string,
  categories: Set<RedactionCategory>,
): { readonly text: string; readonly count: number } => {
  let count = 0;
  try {
    const parsed = new URL(urlText);
    let mutated = false;
    if (parsed.hash) {
      parsed.hash = "";
      categories.add("query_secret");
      count += 1;
      mutated = true;
    }

    if (parsed.username.length > 0 || parsed.password.length > 0) {
      parsed.username = "REDACTED";
      parsed.password = "";
      count += 1;
      categories.add("credential_url");
      mutated = true;
    }

    const updatedParams: Array<[string, string]> = [];
    for (const [key, value] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (
        SENSITIVE_QUERY_PARAMS.has(lower) ||
        lower.includes("secret") ||
        lower.includes("token") ||
        lower.includes("apikey") ||
        lower.includes("api_key") ||
        lower.includes("password")
      ) {
        if (value !== "[REDACTED]") {
          count += 1;
          categories.add("query_secret");
          mutated = true;
        }
        updatedParams.push([key, "[REDACTED]"]);
      } else {
        updatedParams.push([key, value]);
      }
    }

    if (!mutated) {
      return { text: urlText, count: 0 };
    }

    const queryParts = updatedParams.map(
      ([k, v]) =>
        `${encodeURIComponent(k)}=${v === "[REDACTED]" ? "[REDACTED]" : encodeURIComponent(v)}`,
    );
    const authPart = parsed.username.length > 0 ? "[REDACTED_CREDENTIALS]@" : "";
    const rebuilt = `${parsed.protocol}//${authPart}${parsed.host}${parsed.pathname}${
      queryParts.length > 0 ? `?${queryParts.join("&")}` : ""
    }${parsed.hash}`;
    return { text: rebuilt, count };
  } catch {
    // Fallback regex replacement for malformed URLs carrying query secrets.
    const replaced = urlText.replace(
      /([?&])([^=&\s]+)=([^&#\s]*)/g,
      (full, prefix: string, rawKey: string, rawValue: string) => {
        const lower = rawKey.toLowerCase();
        if (
          SENSITIVE_QUERY_PARAMS.has(lower) ||
          lower.includes("secret") ||
          lower.includes("token") ||
          lower.includes("apikey") ||
          lower.includes("api_key") ||
          lower.includes("password")
        ) {
          if (rawValue !== "[REDACTED]") {
            count += 1;
            categories.add("query_secret");
          }
          return `${prefix}${rawKey}=[REDACTED]`;
        }
        return full;
      },
    );
    return { text: replaced, count };
  }
};

const redactStackFramesInText = (
  text: string,
  maxFrames: number,
  maxFrameChars: number,
  categories: Set<RedactionCategory>,
): { readonly text: string; readonly count: number } => {
  const lines = text.split("\n");
  const out: Array<string> = [];
  let consecutiveFrames = 0;
  let omittedFrames = 0;
  let count = 0;

  const flushOmitted = () => {
    if (omittedFrames > 0) {
      out.push(
        `    [... ${omittedFrames} stack frame${omittedFrames === 1 ? "" : "s"} omitted ...]`,
      );
      omittedFrames = 0;
    }
  };

  for (const line of lines) {
    if (STACK_FRAME_LINE_RE.test(line)) {
      consecutiveFrames += 1;
      if (consecutiveFrames > maxFrames) {
        omittedFrames += 1;
        count += 1;
        categories.add("oversized_stack_frame");
        continue;
      }
      if (line.length > maxFrameChars) {
        out.push(`${line.slice(0, maxFrameChars)}... [REDACTED_FRAME_TRUNCATED]`);
        count += 1;
        categories.add("oversized_stack_frame");
        continue;
      }
      out.push(line);
      continue;
    }
    flushOmitted();
    consecutiveFrames = 0;
    out.push(line);
  }
  flushOmitted();

  return { text: out.join("\n"), count };
};

const redactText = (
  input: string,
  maxStackFrames: number,
  maxStackFrameChars: number,
  categories: Set<RedactionCategory>,
): { readonly text: string; readonly count: number } => {
  if (input.length === 0) return { text: "", count: 0 };

  let totalCount = 0;
  let current = input.includes("://")
    ? input.replace(URL_WITH_QUERY_RE, (rawUrl) => {
        const redactedUrl = redactUrlQuerySecrets(rawUrl, categories);
        totalCount += redactedUrl.count;
        return redactedUrl.text;
      })
    : input;

  // Also catch bare query strings (e.g. "GET /api/v1?api_key=abc&token=xyz") not preceded by http(s)://.
  if (current.includes("?") || current.includes("&")) {
    current = current.replace(
      /([?&])([A-Za-z0-9_.-]{1,64})=([^&#\s"']*)/g,
      (full, prefix: string, rawKey: string, rawValue: string) => {
        const lower = rawKey.toLowerCase();
        if (
          SENSITIVE_QUERY_PARAMS.has(lower) ||
          lower.includes("secret") ||
          lower.includes("token") ||
          lower.includes("apikey") ||
          lower.includes("api_key") ||
          lower.includes("password")
        ) {
          if (rawValue !== "[REDACTED]") {
            totalCount += 1;
            categories.add("query_secret");
          }
          return `${prefix}${rawKey}=[REDACTED]`;
        }
        return full;
      },
    );
  }

  const pemResult = redactPemPrivateKeysLinear(current, categories);
  current = pemResult.text;
  totalCount += pemResult.count;

  const jwtResult = redactJwtTokensLinear(current, categories);
  current = jwtResult.text;
  totalCount += jwtResult.count;

  for (const rule of TEXT_REDACTION_RULES) {
    if (rule.precheck !== undefined && !rule.precheck(current)) continue;
    rule.regex.lastIndex = 0;
    current = current.replace(rule.regex, (...args) => {
      const match = String(args[0]);
      const groups = args.slice(1, -2).map((item) => (typeof item === "string" ? item : ""));
      totalCount += 1;
      categories.add(rule.category);
      return rule.replace(match, ...groups);
    });
  }

  const emailResult = redactEmailsLinear(current, categories);
  current = emailResult.text;
  totalCount += emailResult.count;

  const stackResult = redactStackFramesInText(
    current,
    maxStackFrames,
    maxStackFrameChars,
    categories,
  );
  totalCount += stackResult.count;

  return { text: stackResult.text, count: totalCount };
};

const inspectRawPayloadForRedactionCount = (
  value: unknown,
  maxStackFrames: number,
  maxStackFrameChars: number,
  categories: Set<RedactionCategory>,
  seen: Set<unknown>,
  depth: number,
): number => {
  if (depth > 20 || value === null || value === undefined) return 0;

  if (typeof value === "string") {
    return redactText(value, maxStackFrames, maxStackFrameChars, categories).count;
  }

  if (typeof value !== "object") return 0;
  if (seen.has(value)) return 0;
  seen.add(value);

  if (Array.isArray(value)) {
    let count = 0;
    for (const item of value) {
      count += inspectRawPayloadForRedactionCount(
        item,
        maxStackFrames,
        maxStackFrameChars,
        categories,
        seen,
        depth + 1,
      );
    }
    return count;
  }

  let count = 0;
  for (const [key, entry] of Object.entries(value as Readonly<Record<string, unknown>>)) {
    if (SENSITIVE_PAYLOAD_KEY_RE.test(key)) {
      if (entry !== null && entry !== undefined && entry !== "") {
        count += 1;
        if (/cookie/i.test(key)) {
          categories.add("cookie");
        } else if (/authorization/i.test(key)) {
          categories.add("authorization_header");
        } else if (/email/i.test(key)) {
          categories.add("email");
        } else if (
          /^(?:ip|ip_address|client_ip|remote_addr|x-forwarded-for|x-real-ip)$/i.test(key)
        ) {
          categories.add("ip_address");
        } else {
          categories.add("sensitive_field");
        }
      }
      continue;
    }

    if (STACK_PAYLOAD_KEY_RE.test(key) && Array.isArray(entry)) {
      if (entry.length > maxStackFrames) {
        count += entry.length - maxStackFrames;
        categories.add("oversized_stack_frame");
      }
      for (const frame of entry.slice(0, maxStackFrames)) {
        count += inspectRawPayloadForRedactionCount(
          frame,
          maxStackFrames,
          maxStackFrameChars,
          categories,
          seen,
          depth + 1,
        );
      }
      continue;
    }

    count += inspectRawPayloadForRedactionCount(
      entry,
      maxStackFrames,
      maxStackFrameChars,
      categories,
      seen,
      depth + 1,
    );
  }

  return count;
};

const canonicalizeForDigest = (value: unknown, seen: Set<unknown>): unknown => {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForDigest(item, seen));
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Readonly<Record<string, unknown>>).sort()) {
    sorted[key] = canonicalizeForDigest((value as Readonly<Record<string, unknown>>)[key], seen);
  }
  return sorted;
};

/** Computes a deterministic SHA-256 hex digest over canonicalized JSON without persisting raw blobs. */
export const computePayloadDigestSha256 = (payload: unknown): string => {
  const canonicalJson = JSON.stringify(canonicalizeForDigest(payload, new Set()));
  return NodeCrypto.createHash("sha256").update(canonicalJson, "utf8").digest("hex");
};

/**
 * Redacts any secrets/PII from an intake identifier field (`incidentKey`, `occurrenceKey`,
 * `vendorEventId`) and caps its length to `maxLength` (default 256).
 */
export const redactIdentifier = (
  value: string,
  maxLength = MAX_INTAKE_IDENTIFIER_LENGTH,
): {
  readonly text: string;
  readonly legacyPrefix?: string;
  readonly count: number;
  readonly categories: ReadonlyArray<RedactionCategory>;
} => {
  const trimmed = value.trim();
  if (trimmed.length === 0) return { text: "", count: 0, categories: [] };
  const categories = new Set<RedactionCategory>();
  const redacted = redactText(
    trimmed,
    DEFAULT_MAX_STACK_FRAMES,
    DEFAULT_MAX_STACK_FRAME_CHARS,
    categories,
  );
  const capped = redacted.text.slice(0, maxLength);
  const canPersist = capped.isWellFormed() && !capped.includes("\0");
  return {
    // A shared prefix cannot identify separate incidents. Keep it only for exact legacy retries.
    text:
      canPersist && capped === redacted.text
        ? capped.trim()
        : `sha256:${computePayloadDigestSha256(redacted.text)}`.slice(0, maxLength),
    ...(canPersist && capped !== redacted.text ? { legacyPrefix: capped.trim() } : {}),
    count: redacted.count,
    categories: [...categories],
  };
};

/**
 * Pure C2-8 payload redactor.
 * Scrubs emails, bearer/API/vendor tokens, JWTs, cookies, auth headers, query secrets, IPv4/IPv6
 * addresses, and oversized stack frames before persistence, returning only `redactedSummary`,
 * sanitized `sourceRecordUrl`, and `externalPayloadRef` (never raw vendor JSON).
 */
export const redactPayload = (input: RedactPayloadInput): RedactedPayloadResult => {
  const maxSummaryLength = Math.min(
    DEFAULT_MAX_SUMMARY_LENGTH,
    Math.max(32, input.options?.maxSummaryLength ?? DEFAULT_MAX_SUMMARY_LENGTH),
  );
  const maxStackFrames = Math.max(1, input.options?.maxStackFrames ?? DEFAULT_MAX_STACK_FRAMES);
  const maxStackFrameChars = Math.max(
    40,
    input.options?.maxStackFrameChars ?? DEFAULT_MAX_STACK_FRAME_CHARS,
  );

  const categories = new Set<RedactionCategory>();
  const summaryRedacted = redactText(input.summary, maxStackFrames, maxStackFrameChars, categories);

  let redactedUrl: string | null = null;
  let urlRedactions = 0;
  if (input.sourceRecordUrl !== null) {
    const trimmedUrl = input.sourceRecordUrl.trim();
    const parsed = URL.parse(trimmedUrl);
    if (parsed?.protocol === "https:" && !parsed.username && !parsed.password) {
      const urlResult = redactUrlQuerySecrets(trimmedUrl, categories);
      const urlTextResult = redactText(
        urlResult.text,
        maxStackFrames,
        maxStackFrameChars,
        categories,
      );
      redactedUrl = urlTextResult.text.trim().length > 0 ? urlTextResult.text.trim() : null;
      urlRedactions = urlResult.count + urlTextResult.count;
    } else if (trimmedUrl) {
      urlRedactions = 1;
      categories.add("credential_url");
    }
  }

  const rawPayloadRedactions = inspectRawPayloadForRedactionCount(
    input.rawPayload,
    maxStackFrames,
    maxStackFrameChars,
    categories,
    new Set(),
    0,
  );

  // Keep the receipt and outbox identical to the text SQLite can return.
  let clampedSummary = summaryRedacted.text.replaceAll("\0", "\uFFFD").toWellFormed();
  if (clampedSummary.length > maxSummaryLength) {
    const prefix = clampedSummary.slice(0, maxSummaryLength - 3);
    clampedSummary = `${prefix.isWellFormed() ? prefix : prefix.slice(0, -1)}...`;
  }

  const trimmedVendorEventId = input.vendorEventId?.trim() ?? "";
  let redactedVendorEventId: string | null = null;
  let vendorEventIdRedactions = 0;
  if (trimmedVendorEventId.length > 0) {
    const vendorRedacted = redactIdentifier(trimmedVendorEventId);
    vendorEventIdRedactions = vendorRedacted.count;
    for (const cat of vendorRedacted.categories) {
      categories.add(cat);
    }
    redactedVendorEventId =
      vendorRedacted.text.length > 0 ? TrimmedNonEmptyString.make(vendorRedacted.text) : null;
  }

  return {
    redactedSummary: clampedSummary,
    sourceRecordUrl: redactedUrl,
    externalPayloadRef: {
      digestSha256: computePayloadDigestSha256(input.rawPayload),
      redactedFieldCount:
        summaryRedacted.count + urlRedactions + rawPayloadRedactions + vendorEventIdRedactions,
      vendorEventId: redactedVendorEventId,
    },
    redactedCategories: [...categories],
  };
};

/** Convenience adapter redacting an `IntakeNormalizedEvent` from any SDK intake plugin. */
export const redactNormalizedEvent = (
  event: IntakeNormalizedEvent,
  options?: PayloadRedactionOptions,
): RedactedPayloadResult =>
  redactPayload({
    summary: event.summary,
    sourceRecordUrl: event.sourceRecordUrl,
    vendorEventId: event.vendorEventId,
    rawPayload: event.rawPayload,
    ...(options === undefined ? {} : { options }),
  });

/** Effect service for C2-8 intake payload redaction prior to SQLite persistence. */
export class PayloadRedactor extends Context.Service<
  PayloadRedactor,
  {
    readonly redact: (input: RedactPayloadInput) => RedactedPayloadResult;
    readonly redactEvent: (
      event: IntakeNormalizedEvent,
      options?: PayloadRedactionOptions,
    ) => RedactedPayloadResult;
  }
>()("t3/factory/intake/redaction/PayloadRedactor") {}

export const layer = Layer.succeed(
  PayloadRedactor,
  PayloadRedactor.of({
    redact: redactPayload,
    redactEvent: redactNormalizedEvent,
  }),
);
