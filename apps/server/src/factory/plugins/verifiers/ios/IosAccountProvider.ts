import { scriptPath } from "../../../verification/TrustedTools.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Runs optional project-supplied account setup script for iOS simulator runs.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Calls optional project-supplied HTTP fixture endpoint for iOS test accounts.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Calls optional project-supplied HTTPS fixture endpoint for iOS test accounts.
import * as NodeHttps from "node:https";

import type {
  VerifierAccountProviderConfig,
  VerifierLoginConfig,
} from "@t3tools/contracts/factoryPlugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { redactSensitiveText, resolveContainedScriptCommand } from "../web/WebAccountProvider.ts";

export class IosAccountProviderError extends Schema.TaggedError<IosAccountProviderError>()(
  "IosAccountProviderError",
  {
    reason: Schema.Literals(["script_failed", "http_failed", "invalid_response", "missing_secret"]),
    message: Schema.String,
  },
) {}

const IosAccountPayloadSchema = Schema.Struct({
  launchEnv: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  credentials: Schema.optional(
    Schema.Struct({
      username: Schema.String,
      password: Schema.String,
    }),
  ),
});

const decodeIosAccountPayloadJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(IosAccountPayloadSchema),
);

export interface IosAccountContext {
  readonly mode: VerifierAccountProviderConfig["mode"];
  readonly loginMode: VerifierLoginConfig["mode"];
  readonly launchEnv: Readonly<Record<string, string>>;
  readonly credentials?: { readonly username: string; readonly password: string };
  readonly cleanup: () => Effect.Effect<void>;
}

export interface PrepareIosAccountInput {
  readonly config: VerifierAccountProviderConfig;
  readonly login: VerifierLoginConfig;
  readonly repoPath: string;
  readonly originalRepo?: string | undefined;
  readonly secrets?: Readonly<Record<string, string>>;
}

/**
 * B2-6 pluggable iOS account setup provider (`none | script | http_fixture`) with optional
 * login mode (`none | credentials | custom`), resolving A-10 P1/P2/P3/X2 without employer hooks.
 */
export class IosAccountProvider extends Context.Service<
  IosAccountProvider,
  {
    readonly prepare: (
      input: PrepareIosAccountInput,
    ) => Effect.Effect<IosAccountContext, IosAccountProviderError>;
  }
>()("t3/factory/plugins/verifiers/ios/IosAccountProvider") {}

const resolveCredentials = (
  login: VerifierLoginConfig,
  secrets: Readonly<Record<string, string>> | undefined,
): Effect.Effect<
  { readonly username: string; readonly password: string } | undefined,
  IosAccountProviderError
> => {
  if (login.mode !== "credentials") return Effect.undefined;
  const username = secrets?.[login.usernameSecretName];
  const password = secrets?.[login.passwordSecretName];
  if (username === undefined || password === undefined) {
    return Effect.fail(
      new IosAccountProviderError({
        reason: "missing_secret",
        message: `Missing required iOS login secret(s): ${login.usernameSecretName}, ${login.passwordSecretName}.`,
      }),
    );
  }
  return Effect.succeed({ username, password });
};

const runScript = (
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

const callHttpFixture = (
  endpointUrl: string,
  method: "GET" | "POST",
  authToken: string | undefined,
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
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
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
            reject(new Error(`iOS HTTP fixture returned status ${status}: ${redacted}`));
            return;
          }
          resolve(body);
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`iOS HTTP fixture timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      reject(new Error(redactSensitiveText(String(err), secrets)));
    });
    req.end();
  });

export const makeLiveIosAccountProvider = (): IosAccountProvider["Service"] => ({
  prepare: Effect.fn("IosAccountProvider.live.prepare")(function* (input) {
    const loginCreds = yield* resolveCredentials(input.login, input.secrets);

    if (input.config.mode === "none") {
      return {
        mode: "none",
        loginMode: input.login.mode,
        launchEnv: {},
        ...(loginCreds !== undefined ? { credentials: loginCreds } : {}),
        cleanup: () => Effect.void,
      };
    }

    if (input.config.mode === "script") {
      const cfg = input.config;
      const secretEnv: Record<string, string> = {};
      for (const secretName of cfg.envSecretNames ?? []) {
        const value = input.secrets?.[secretName];
        if (value === undefined) {
          return yield* new IosAccountProviderError({
            reason: "missing_secret",
            message: `Missing required iOS account script secret "${secretName}".`,
          });
        }
        secretEnv[secretName] = value;
      }
      const resolvedCommand = yield* Effect.try({
        try: () => resolveContainedScriptCommand(cfg.command, input.repoPath),
        catch: (cause) =>
          new IosAccountProviderError({
            reason: "script_failed",
            message: `iOS account provider script rejected: ${redactSensitiveText(String(cause), input.secrets)}`,
          }),
      });
      const stdout = yield* Effect.tryPromise({
        try: () =>
          runScript(
            resolvedCommand,
            cfg.args ?? [],
            input.repoPath,
            input.originalRepo ?? input.repoPath,
            secretEnv,
            cfg.timeoutMs ?? 15_000,
            input.secrets,
          ),
        catch: (cause) =>
          new IosAccountProviderError({
            reason: "script_failed",
            message: `iOS account provider script failed: ${redactSensitiveText(String(cause), input.secrets)}`,
          }),
      });
      const parsed = yield* decodeIosAccountPayloadJson(stdout.trim() || "{}").pipe(
        Effect.mapError(
          (err) =>
            new IosAccountProviderError({
              reason: "invalid_response",
              message: `iOS account script returned invalid JSON: ${String(err)}`,
            }),
        ),
      );
      const credentials = parsed.credentials ?? loginCreds;
      return {
        mode: "script",
        loginMode: input.login.mode,
        launchEnv: parsed.launchEnv ?? {},
        ...(credentials !== undefined ? { credentials } : {}),
        cleanup: () => Effect.void,
      };
    }

    const httpCfg = input.config;
    const authToken =
      httpCfg.authSecretName !== undefined ? input.secrets?.[httpCfg.authSecretName] : undefined;
    if (httpCfg.authSecretName !== undefined && authToken === undefined) {
      return yield* new IosAccountProviderError({
        reason: "missing_secret",
        message: `Missing required iOS HTTP fixture secret "${httpCfg.authSecretName}".`,
      });
    }
    const body = yield* Effect.tryPromise({
      try: () =>
        callHttpFixture(
          httpCfg.endpointUrl,
          httpCfg.method ?? "POST",
          authToken,
          httpCfg.timeoutMs ?? 15_000,
          input.secrets,
        ),
      catch: (cause) =>
        new IosAccountProviderError({
          reason: "http_failed",
          message: `iOS HTTP fixture failed: ${redactSensitiveText(String(cause), input.secrets)}`,
        }),
    });
    const parsed = yield* decodeIosAccountPayloadJson(body.trim() || "{}").pipe(
      Effect.mapError(
        (err) =>
          new IosAccountProviderError({
            reason: "invalid_response",
            message: `iOS HTTP fixture returned invalid JSON: ${String(err)}`,
          }),
      ),
    );
    const credentials = parsed.credentials ?? loginCreds;
    return {
      mode: "http_fixture",
      loginMode: input.login.mode,
      launchEnv: parsed.launchEnv ?? {},
      ...(credentials !== undefined ? { credentials } : {}),
      cleanup: () => Effect.void,
    };
  }),
});

export const layerLiveIosAccountProvider = Layer.succeed(
  IosAccountProvider,
  makeLiveIosAccountProvider(),
);

export const makeFakeIosAccountProvider = (
  handler?: (
    input: PrepareIosAccountInput,
  ) => Effect.Effect<IosAccountContext, IosAccountProviderError>,
): IosAccountProvider["Service"] => ({
  prepare: Effect.fn("IosAccountProvider.fake.prepare")(function* (input) {
    if (handler !== undefined) {
      return yield* handler(input);
    }
    const loginCreds = yield* resolveCredentials(input.login, input.secrets);
    return {
      mode: input.config.mode,
      loginMode: input.login.mode,
      launchEnv: {},
      ...(loginCreds !== undefined ? { credentials: loginCreds } : {}),
      cleanup: () => Effect.void,
    };
  }),
});

export const layerFakeIosAccountProvider = (
  handler?: (
    input: PrepareIosAccountInput,
  ) => Effect.Effect<IosAccountContext, IosAccountProviderError>,
) => Layer.succeed(IosAccountProvider, makeFakeIosAccountProvider(handler));
