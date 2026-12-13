// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fixed-size, path-safe Vault scope identifiers.
import * as NodeCrypto from "node:crypto";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CredentialStatusPortError } from "../../e/ports/CredentialStatusPort.ts";
import type { CredentialSecretBackend } from "./CredentialVaultManager.ts";

const key = "T3CODE_FACTORY_VAULT_KV_V2";
const segment = /^[a-zA-Z0-9_-]{1,128}$/;
const secret = Schema.NonEmptyString.check(
  Schema.makeFilter((value) => Buffer.byteLength(value) <= 65536),
);
const configuration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      endpoint: Schema.NonEmptyString,
      mount: Schema.String.check(Schema.isPattern(segment)),
      token: Schema.NonEmptyString.check(Schema.isPattern(/^[!-~]+$/)),
      namespace: Schema.optionalKey(
        Schema.NonEmptyString.check(Schema.isPattern(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/)),
      ),
    }),
  ),
  { onExcessProperty: "error" },
);
type Settings = Effect.Success<ReturnType<typeof configuration>>;
const writeBody = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      options: Schema.Struct({ cas: Schema.Literal(0) }),
      data: Schema.Struct({ value: secret }),
    }),
  ),
);
const decodeRead = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Struct({
        data: Schema.Struct({ value: secret }),
        metadata: Schema.Struct({
          version: Schema.Int.check(Schema.isGreaterThan(0)),
          destroyed: Schema.Literal(false),
          deletion_time: Schema.Literal(""),
        }),
      }),
    }),
  ),
);
const failure = () =>
  new CredentialStatusPortError({
    reason: "store",
    message: "External credential storage unavailable.",
  });
const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const scope = (project: string, actor: string) => hash(project) + "/" + hash(actor);
const managed = /^[a-f0-9]{64}\/[a-f0-9]{64}\/[a-f0-9]{64}\/[a-f0-9-]{36}$/;

async function send(
  config: Settings,
  path: string,
  method: "GET" | "POST" | "DELETE",
  signal: AbortSignal,
  value?: string,
) {
  const root = method === "DELETE" ? "metadata" : "data";
  // @effect-diagnostics-next-line globalFetch:off -- The Vault client forbids redirects and bounds the credential response.
  const res = await fetch(`${config.endpoint}/v1/${config.mount}/${root}/factory/${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    headers: {
      "X-Vault-Token": config.token,
      "Content-Type": "application/json",
      "X-Vault-Request": "true",
      ...(config.namespace ? { "X-Vault-Namespace": config.namespace } : {}),
    },
    ...(value === undefined ? {} : { body: writeBody({ options: { cas: 0 }, data: { value } }) }),
  });
  if (res.status === 404 && method !== "POST") {
    await res.body?.cancel();
    return Option.none<string>();
  }
  if (method !== "GET" || res.status !== 200) {
    await res.body?.cancel();
    if (method === "GET" || !(res.status === 200 || res.status === 204)) throw failure();
    return Option.none<string>();
  }
  if (!res.body) throw failure();
  const limit = 448 * 1024;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw failure();
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = decodeRead(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
  if (path.startsWith("managed/") && body.data.metadata.version !== 1) throw failure();
  return Option.some(body.data.data.value);
}

function make(config: Settings) {
  const location = hash([config.endpoint, config.mount, config.namespace ?? ""].join("\n"));
  const prefix = (project: string, actor: string, name: string) =>
    location + "/" + scope(project, actor) + "/" + hash(name) + "/";
  const request = (method: "GET" | "POST" | "DELETE", path: string, value?: string) =>
    Effect.tryPromise({
      try: (signal) => send(config, path, method, signal, value),
      catch: failure,
    });
  const managedRequest = (
    method: "GET" | "POST" | "DELETE",
    backendKey: string,
    value?: string,
  ) => {
    const path = backendKey.slice(location.length + 1);
    return backendKey.startsWith(location + "/") && managed.test(path)
      ? request(method, "managed/" + path, value)
      : Effect.fail(failure());
  };
  const backend: CredentialSecretBackend = {
    kind: "vault_kv_v2",
    putSecret: (backendKey, plaintext) =>
      Effect.asVoid(managedRequest("POST", backendKey, plaintext)),
    getSecret: (backendKey) => managedRequest("GET", backendKey),
    deleteSecret: (backendKey) => Effect.asVoid(managedRequest("DELETE", backendKey)),
  };
  return {
    backend,
    prefix,
    lookup: (project: string, actor: string, alias: string) =>
      segment.test(alias) && project.trim() && actor.trim()
        ? request("GET", "import/" + scope(project, actor) + "/" + alias)
        : Effect.fail(failure()),
  };
}

export const configuredVault = Effect.gen(function* () {
  const provider = yield* ConfigProvider.ConfigProvider;
  const raw = yield* provider.load([key]);
  if (raw === undefined) {
    const root = yield* provider.load([]);
    const parent = yield* provider.load(["T3CODE", "FACTORY", "VAULT", "KV"]);
    if (
      (root?._tag === "Record" && root.keys.has(key)) ||
      (parent?._tag === "Record" && parent.keys.has("V2"))
    )
      return yield* failure();
    return undefined;
  }
  if (raw._tag !== "Value") return yield* failure();
  const parsed = yield* configuration(raw.value);
  const url = URL.parse(parsed.endpoint);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))
    )
  )
    return yield* failure();
  return make({ ...parsed, endpoint: url.origin });
}).pipe(Effect.catch(() => Effect.die(failure())));
