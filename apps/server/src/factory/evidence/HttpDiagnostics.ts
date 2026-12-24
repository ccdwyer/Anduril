/**
 * Redaction for HTTP details that setup and verifier failures keep as evidence: URLs lose their
 * credentials and sensitive query values, headers pass an allowlist, and an unreadable URL is
 * dropped rather than stored as it came.
 */
import type { HttpDiagnosticsConfig } from "@t3tools/contracts/factoryPlugins";

const REDACTED = "REDACTED";
export const DROPPED_URL = "[unreadable URL removed]";

// Response headers that help explain a failure and do not carry credentials.
const DEFAULT_ALLOWED_HEADERS = [
  "content-type",
  "content-length",
  "location",
  "retry-after",
  "x-request-id",
];
// A header whose name looks like this never keeps its value, even when a preset allows it.
const CREDENTIAL_HEADER = /auth|cookie|token|secret|key|session|signature|credential|password/i;
const DEFAULT_SENSITIVE_QUERY = [
  "access_token",
  "api-key",
  "api_key",
  "apikey",
  "auth",
  "client_secret",
  "code",
  "id_token",
  "key",
  "refresh_token",
  "session",
  "sig",
  "signature",
  "token",
];
const SENSITIVE_QUERY_WORDS = /token|secret|password|passwd|signature|credential/i;
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

export interface HttpRedactionPolicy {
  readonly allowHeaders: ReadonlySet<string>;
  readonly sensitiveQueryParams: ReadonlySet<string>;
}

/** The defaults plus whatever the preset adds. A preset can widen redaction, never narrow it. */
export const httpRedactionPolicy = (config?: HttpDiagnosticsConfig): HttpRedactionPolicy => ({
  allowHeaders: new Set(
    [...DEFAULT_ALLOWED_HEADERS, ...(config?.allowHeaders ?? [])].map((name) => name.toLowerCase()),
  ),
  sensitiveQueryParams: new Set(
    [...DEFAULT_SENSITIVE_QUERY, ...(config?.sensitiveQueryParams ?? [])].map((name) =>
      name.toLowerCase(),
    ),
  ),
});

export const DEFAULT_HTTP_REDACTION = httpRedactionPolicy();

const isSensitiveParam = (name: string, policy: HttpRedactionPolicy) =>
  policy.sensitiveQueryParams.has(name.toLowerCase()) || SENSITIVE_QUERY_WORDS.test(name);

const redactParams = (params: string, policy: HttpRedactionPolicy) =>
  params
    .split("&")
    .map((pair) => {
      const separator = pair.indexOf("=");
      const rawName = separator === -1 ? pair : pair.slice(0, separator);
      let name = rawName;
      try {
        name = decodeURIComponent(rawName.replaceAll("+", " "));
      } catch {
        return REDACTED;
      }
      return separator !== -1 && isSensitiveParam(name, policy) ? `${rawName}=${REDACTED}` : pair;
    })
    .join("&");

/** The URL with credentials and sensitive query values masked, or null when it cannot be read. */
export const redactUrl = (raw: string, policy: HttpRedactionPolicy = DEFAULT_HTTP_REDACTION) => {
  const url = URL.parse(raw);
  if (url === null) return null;
  if (url.username) url.username = REDACTED;
  if (url.password) url.password = REDACTED;
  if (url.search.length > 1) url.search = redactParams(url.search.slice(1), policy);
  // A fragment can hold tokens too, as in an OAuth implicit-grant redirect.
  if (url.hash.includes("=")) url.hash = redactParams(url.hash.slice(1), policy);
  return url.href;
};

/** Only allowlisted headers, lower-cased and sorted; credential headers never keep their value. */
export const redactHeaders = (
  headers: Readonly<Record<string, string>>,
  policy: HttpRedactionPolicy = DEFAULT_HTTP_REDACTION,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers)
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .filter(([name]) => policy.allowHeaders.has(name))
      .map(([name, value]) => [
        name,
        CREDENTIAL_HEADER.test(name)
          ? REDACTED
          : name === "location"
            ? (redactUrl(value, policy) ?? DROPPED_URL)
            : value,
      ])
      .toSorted(([a], [b]) => (a! < b! ? -1 : 1)),
  );

/** Free text, such as an error message, with every URL in it redacted or dropped. */
export const redactUrlsInText = (
  text: string,
  policy: HttpRedactionPolicy = DEFAULT_HTTP_REDACTION,
) =>
  text.replace(URL_IN_TEXT, (match) => {
    const trailing = TRAILING_PUNCTUATION.exec(match)?.[0] ?? "";
    const url = match.slice(0, match.length - trailing.length);
    return `${redactUrl(url, policy) ?? DROPPED_URL}${trailing}`;
  });

/** One line for a failed response: status, redacted URL and the allowlisted headers. */
export const describeHttpResponse = (
  response: {
    readonly status: number;
    readonly url: string;
    readonly headers?: Readonly<Record<string, string>>;
  },
  policy: HttpRedactionPolicy = DEFAULT_HTTP_REDACTION,
) => {
  const headers = Object.entries(redactHeaders(response.headers ?? {}, policy));
  const url = redactUrl(response.url, policy) ?? DROPPED_URL;
  return headers.length === 0
    ? `HTTP ${response.status} ${url}`
    : `HTTP ${response.status} ${url} (${headers.map(([name, value]) => `${name}: ${value}`).join("; ")})`;
};
