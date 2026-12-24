import { scriptPath } from "../../../verification/TrustedTools.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Executes optional project-supplied account setup script configured in preset.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves realpath for repository containment check on account setup scripts.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Calls optional project-supplied HTTP fixture endpoint for test accounts.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Calls optional project-supplied HTTPS fixture endpoint for test accounts.
import * as NodeHttps from "node:https";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes normalized paths for repository containment check on account setup scripts.
import * as NodePath from "node:path";

import type {
  VerifierAccountProviderConfig,
  VerifierLoginConfig,
} from "@t3tools/contracts/factoryPlugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { redactUrlsInText } from "../../../evidence/HttpDiagnostics.ts";

export class WebAccountProviderError extends Schema.TaggedError<WebAccountProviderError>()(
  "WebAccountProviderError",
  {
    reason: Schema.Literals(["script_failed", "http_failed", "invalid_response", "missing_secret"]),
    message: Schema.String,
  },
) {}

const AccountPayloadSchema = Schema.Struct({
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  cookies: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        value: Schema.String,
        url: Schema.optional(Schema.String),
      }),
    ),
  ),
  credentials: Schema.optional(
    Schema.Struct({
      username: Schema.String,
      password: Schema.String,
    }),
  ),
});

const decodeAccountPayloadJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AccountPayloadSchema),
);

export interface WebAccountContext {
  readonly mode: VerifierAccountProviderConfig["mode"];
  readonly headers: Readonly<Record<string, string>>;
  readonly cookies: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly url?: string;
  }>;
  readonly credentials?: { readonly username: string; readonly password: string };
  readonly cleanup: () => Effect.Effect<void>;
}

export interface PrepareWebAccountInput {
  readonly config: VerifierAccountProviderConfig;
  readonly login: VerifierLoginConfig;
  readonly repoPath: string;
  readonly originalRepo?: string | undefined;
  readonly secrets?: Readonly<Record<string, string>>;
}

/**
 * B2-5 pluggable account setup provider (`none | script | http_fixture`).
 * Resolves A-10 P1/P2/P3/X2 by defaulting public apps to `none` with zero employer backend assumptions.
 */
export class WebAccountProvider extends Context.Service<
  WebAccountProvider,
  {
    readonly prepare: (
      input: PrepareWebAccountInput,
    ) => Effect.Effect<WebAccountContext, WebAccountProviderError>;
  }
>()("t3/factory/plugins/verifiers/web/WebAccountProvider") {}

const resolveLoginCredentials = (
  login: VerifierLoginConfig,
  secrets: Readonly<Record<string, string>> | undefined,
): Effect.Effect<
  { readonly username: string; readonly password: string } | undefined,
  WebAccountProviderError
> => {
  if (login.mode !== "credentials") return Effect.undefined;
  const username = secrets?.[login.usernameSecretName];
  const password = secrets?.[login.passwordSecretName];
  if (username === undefined || password === undefined) {
    return Effect.fail(
      new WebAccountProviderError({
        reason: "missing_secret",
        message: `Missing required login secret binding(s): ${login.usernameSecretName}, ${login.passwordSecretName}.`,
      }),
    );
  }
  return Effect.succeed({ username, password });
};

const SECRET_REDACTION_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /Authorization\s*:\s*[^\r\n]+/gi,
  /(?:api[_-]?key|token|secret|password|cookie|session)\s*[=:]\s*[^\s,;'"&]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
];

/** S1-11: Redacts secret values and common credential patterns before persisting error text. */
export const redactSensitiveText = (
  text: string,
  secrets?: Readonly<Record<string, string>>,
): string => {
  let sanitized = redactUrlsInText(text);
  if (secrets !== undefined) {
    for (const secretValue of Object.values(secrets)) {
      if (secretValue.length >= 4) {
        sanitized = sanitized.split(secretValue).join("[REDACTED]");
      }
    }
  }
  for (const pattern of SECRET_REDACTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED]");
  }
  return sanitized.length > 240 ? `${sanitized.slice(0, 240)}...` : sanitized;
};

const FORBIDDEN_SCRIPT_BASENAMES: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "env",
  "python",
  "python2",
  "python3",
  "node",
  "nodejs",
  "deno",
  "bun",
  "perl",
  "ruby",
  "php",
  "awk",
  "pwsh",
  "powershell",
  "cmd",
  "cmd.exe",
]);

/**
 * R2-S1-12: Strictly enforces that `accountProvider.script` resolves (via `fs.realpathSync`) to a
 * regular file INSIDE `repoPath`, rejecting shells/interpreters (`/bin/sh`, `/usr/bin/env`,
 * `bash`, `sh`, `python`, `node`, etc.) and any path or symlink escaping `repoPath`.
 */
export const resolveContainedScriptCommand = (command: string, repoPath: string): string => {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    throw new Error("Account setup script command must be non-empty.");
  }
  const rawBase = NodePath.basename(trimmed).toLowerCase();
  if (FORBIDDEN_SCRIPT_BASENAMES.has(rawBase)) {
    throw new Error(
      `Account setup script command "${trimmed}" is not permitted; shell and interpreter binaries are forbidden.`,
    );
  }
  const realRepoPath = NodeFS.realpathSync(repoPath);
  const candidate = NodePath.isAbsolute(trimmed)
    ? trimmed
    : NodePath.resolve(realRepoPath, trimmed);
  const realCommand = NodeFS.realpathSync(candidate);
  const resolvedBase = NodePath.basename(realCommand).toLowerCase();
  if (FORBIDDEN_SCRIPT_BASENAMES.has(resolvedBase)) {
    throw new Error(
      `Account setup script command "${trimmed}" resolves to a forbidden interpreter binary.`,
    );
  }
  const relative = NodePath.relative(realRepoPath, realCommand);
  if (
    relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relative)
  ) {
    throw new Error(
      `Account setup script command "${trimmed}" resolves outside repository root and is not permitted.`,
    );
  }
  if (!NodeFS.statSync(realCommand).isFile()) {
    throw new Error(`Account setup script command "${trimmed}" must resolve to a regular file.`);
  }
  return realCommand;
};

const runExecFile = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  original: string,
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
  secrets?: Readonly<Record<string, string>>,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const safePath = scriptPath(cwd, original);
    NodeChildProcess.execFile(
      command,
      [...args],
      { cwd, env: { ...env, PATH: safePath }, timeout: timeoutMs },
      (error, stdout, stderr) => {
        if (error !== null) {
          const redactedStderr = stderr ? redactSensitiveText(stderr.trim(), secrets) : "";
          const redactedMsg = redactSensitiveText(error.message, secrets);
          reject(new Error(`${redactedMsg}${redactedStderr ? ` (${redactedStderr})` : ""}`));
          return;
        }
        resolve(stdout);
      },
    );
  });

const requestHttpFixture = (
  endpointUrl: string,
  method: "GET" | "POST",
  authHeader: string | undefined,
  timeoutMs: number,
  secrets?: Readonly<Record<string, string>>,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const parsed = new URL(endpointUrl);
    const client = parsed.protocol === "https:" ? NodeHttps : NodeHttp;
    const req = client.request(
      parsed,
      {
        method,
        headers: authHeader ? { Authorization: `Bearer ${authHeader}` } : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const body = Buffer.concat(chunks).toString("utf8");
          if (status < 200 || status >= 300) {
            const redacted = redactSensitiveText(body.slice(0, 200), secrets);
            reject(new Error(`HTTP fixture returned status ${status}: ${redacted}`));
            return;
          }
          resolve(body);
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP fixture timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      reject(new Error(redactSensitiveText(String(err), secrets)));
    });
    req.end();
  });

export const makeLiveWebAccountProvider = (): WebAccountProvider["Service"] => ({
  prepare: Effect.fn("WebAccountProvider.live.prepare")(function* (input) {
    const loginCreds = yield* resolveLoginCredentials(input.login, input.secrets);

    if (input.config.mode === "none") {
      return {
        mode: "none",
        headers: {},
        cookies: [],
        ...(loginCreds !== undefined ? { credentials: loginCreds } : {}),
        cleanup: () => Effect.void,
      };
    }

    if (input.config.mode === "script") {
      const scriptConfig = input.config;
      const secretEnv: Record<string, string> = {};
      for (const secretName of scriptConfig.envSecretNames ?? []) {
        const val = input.secrets?.[secretName];
        if (val === undefined) {
          return yield* new WebAccountProviderError({
            reason: "missing_secret",
            message: `Missing required account provider secret "${secretName}".`,
          });
        }
        secretEnv[secretName] = val;
      }
      const resolvedCommand = yield* Effect.try({
        try: () => resolveContainedScriptCommand(scriptConfig.command, input.repoPath),
        catch: (cause) =>
          new WebAccountProviderError({
            reason: "script_failed",
            message: `Account setup script rejected: ${redactSensitiveText(String(cause), input.secrets)}`,
          }),
      });
      const stdout = yield* Effect.tryPromise({
        try: () =>
          runExecFile(
            resolvedCommand,
            scriptConfig.args ?? [],
            input.repoPath,
            input.originalRepo ?? input.repoPath,
            secretEnv,
            scriptConfig.timeoutMs ?? 15_000,
            input.secrets,
          ),
        catch: (cause) =>
          new WebAccountProviderError({
            reason: "script_failed",
            message: `Account setup script failed: ${redactSensitiveText(String(cause), input.secrets)}`,
          }),
      });
      const parsed = yield* decodeAccountPayloadJson(stdout.trim() || "{}").pipe(
        Effect.mapError(
          (err) =>
            new WebAccountProviderError({
              reason: "invalid_response",
              message: `Account setup script returned invalid JSON: ${String(err)}`,
            }),
        ),
      );
      const credentials = parsed.credentials ?? loginCreds;
      const cookies = (parsed.cookies ?? []).map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        ...(cookie.url !== undefined ? { url: cookie.url } : {}),
      }));
      return {
        mode: "script" as const,
        headers: parsed.headers ?? {},
        cookies,
        ...(credentials !== undefined ? { credentials } : {}),
        cleanup: () => Effect.void,
      };
    }

    const httpConfig = input.config;
    const authToken =
      httpConfig.authSecretName !== undefined
        ? input.secrets?.[httpConfig.authSecretName]
        : undefined;
    if (httpConfig.authSecretName !== undefined && authToken === undefined) {
      return yield* new WebAccountProviderError({
        reason: "missing_secret",
        message: `Missing required HTTP fixture auth secret "${httpConfig.authSecretName}".`,
      });
    }
    const body = yield* Effect.tryPromise({
      try: () =>
        requestHttpFixture(
          httpConfig.endpointUrl,
          httpConfig.method ?? "POST",
          authToken,
          httpConfig.timeoutMs ?? 15_000,
          input.secrets,
        ),
      catch: (cause) =>
        new WebAccountProviderError({
          reason: "http_failed",
          message: `Account HTTP fixture failed: ${redactSensitiveText(String(cause), input.secrets)}`,
        }),
    });
    const parsed = yield* decodeAccountPayloadJson(body.trim() || "{}").pipe(
      Effect.mapError(
        (err) =>
          new WebAccountProviderError({
            reason: "invalid_response",
            message: `Account HTTP fixture returned invalid JSON: ${String(err)}`,
          }),
      ),
    );
    const credentials = parsed.credentials ?? loginCreds;
    const cookies = (parsed.cookies ?? []).map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      ...(cookie.url !== undefined ? { url: cookie.url } : {}),
    }));
    return {
      mode: "http_fixture" as const,
      headers: parsed.headers ?? {},
      cookies,
      ...(credentials !== undefined ? { credentials } : {}),
      cleanup: () => Effect.void,
    };
  }),
});

export const layerLiveWebAccountProvider = Layer.succeed(
  WebAccountProvider,
  makeLiveWebAccountProvider(),
);

export const makeFakeWebAccountProvider = (
  handler?: (
    input: PrepareWebAccountInput,
  ) => Effect.Effect<WebAccountContext, WebAccountProviderError>,
): WebAccountProvider["Service"] => ({
  prepare: Effect.fn("WebAccountProvider.fake.prepare")(function* (input) {
    if (handler !== undefined) {
      return yield* handler(input);
    }
    const loginCreds = yield* resolveLoginCredentials(input.login, input.secrets);
    return {
      mode: input.config.mode,
      headers: {},
      cookies: [],
      ...(loginCreds !== undefined ? { credentials: loginCreds } : {}),
      cleanup: () => Effect.void,
    };
  }),
});

export const layerFakeWebAccountProvider = (
  handler?: (
    input: PrepareWebAccountInput,
  ) => Effect.Effect<WebAccountContext, WebAccountProviderError>,
) => Layer.succeed(WebAccountProvider, makeFakeWebAccountProvider(handler));
