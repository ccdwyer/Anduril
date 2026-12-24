// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generate OIDC nonce, state and PKCE verifier using the host CSPRNG.
import * as NodeCrypto from "node:crypto";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Schema from "effect/Schema";
import { createLocalJWKSet, jwtVerify } from "jose";

const atom = Schema.NonEmptyString.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[^\p{Cc}\s]+$/u),
);
const base64 = Schema.NonEmptyString.check(Schema.isPattern(/^[a-zA-Z0-9_-]+$/));
const publicKey = Schema.Union([
  Schema.Struct({
    kty: Schema.Literal("RSA"),
    kid: atom,
    n: base64,
    e: base64,
    alg: Schema.optionalKey(Schema.Literal("RS256")),
    use: Schema.optionalKey(Schema.Literal("sig")),
  }),
  Schema.Struct({
    kty: Schema.Literal("EC"),
    kid: atom,
    crv: Schema.Literal("P-256"),
    x: base64,
    y: base64,
    alg: Schema.optionalKey(Schema.Literal("ES256")),
    use: Schema.optionalKey(Schema.Literal("sig")),
  }),
]);
const parse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      issuer: atom,
      clientId: atom,
      authorizationEndpoint: atom,
      tokenEndpoint: atom,
      redirectUri: atom,
      jwks: Schema.Struct({ keys: Schema.NonEmptyArray(publicKey) }),
      members: Schema.NonEmptyArray(Schema.Struct({ subject: atom, actorId: SteeringAuthorId })),
      requiredAmr: Schema.optionalKey(Schema.NonEmptyArray(atom)),
      requiredAcr: Schema.optionalKey(atom),
    }),
  ),
  { onExcessProperty: "error" },
);
const config = Effect.gen(function* () {
  const provider = yield* ConfigProvider.ConfigProvider;
  const key = "T3CODE_FACTORY_OIDC";
  const raw = yield* provider.load([key]);
  if (raw === undefined) {
    const root = yield* provider.load([]);
    const parent = yield* provider.load(["T3CODE", "FACTORY"]);
    if (
      (root?._tag === "Record" && root.keys.has(key)) ||
      (parent?._tag === "Record" && parent.keys.has("OIDC"))
    )
      return null;
    return undefined;
  }
  if (raw._tag !== "Value" || raw.value.length > 256 * 1024) return null;
  const settings = yield* parse(raw.value);
  for (const [index, endpoint] of [
    settings.issuer,
    settings.authorizationEndpoint,
    settings.tokenEndpoint,
    settings.redirectUri,
  ].entries()) {
    if (!URL.canParse(endpoint)) return null;
    const url = new URL(endpoint);
    const localCallback =
      index === 3 &&
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !localCallback) ||
      url.username ||
      url.password ||
      endpoint.includes("?") ||
      endpoint.includes("#")
    )
      return null;
  }
  if (
    new Set(settings.members.map((m) => m.subject)).size !== settings.members.length ||
    new Set(settings.members.map((m) => m.actorId)).size !== settings.members.length ||
    new Set(settings.jwks.keys.map((k) => k.kid)).size !== settings.jwks.keys.length
  )
    return null;
  return { ...settings, keySet: createLocalJWKSet({ keys: [...settings.jwks.keys] }) };
}).pipe(Effect.orElseSucceed(() => null));
const random = () => NodeCrypto.randomBytes(32).toString("base64url");
const challengeMs = 5 * 60_000;
const lifetimeMs = 15 * 60_000;
const tokenResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ id_token: Schema.NonEmptyString })),
);
const exchangeCode = Effect.fn("Factory.exchangeCode")(
  function* (endpoint: string, body: URLSearchParams) {
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(endpoint).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.bodyText(body.toString(), "application/x-www-form-urlencoded"),
      ),
    );
    if (
      response.status !== 200 ||
      response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    )
      return yield* Effect.fail("denied");
    let bytes = 0;
    const text = yield* response.stream.pipe(
      Stream.mapEffect((chunk) => {
        bytes += chunk.byteLength;
        return bytes > 64 * 1024 ? Effect.fail("denied") : Effect.succeed(chunk);
      }),
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (current, chunk) => current + chunk,
      ),
    );
    return (yield* tokenResponse(text)).id_token;
  },
  Effect.withTracerEnabled(false),
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", credentials: "omit" }),
  Effect.timeout(10_000),
);
type Challenge = {
  state: string;
  nonce: string;
  verifier: string;
  deadline: number;
  exchanging: boolean;
};
type Binding = { actorId: SteeringAuthorId; expiresAtMs: number };

// One instance per role store. No token persists, and a process restart requires fresh proof.
// The same clock and binding apply to synchronous steering and asynchronous permissions.
/** True when an identity provider is configured, even an invalid one, which also refuses sign-in. */
export const memberIdentityConfigured = config.pipe(
  Effect.map((settings) => settings !== undefined),
  Effect.orElseSucceed(() => true),
);

export const makeMemberIdentity = Effect.fn("Factory.makeMemberIdentity")(function* (
  now: () => number,
) {
  const settings = yield* config;
  const pending = new Map<string, Challenge>();
  const bindings = new Map<string, Binding>();
  const required = new Set(settings?.members.map((m) => m.actorId));
  const active = (id: string | null) => {
    if (!id) return undefined;
    const proof = bindings.get(id);
    if (proof && proof.expiresAtMs <= now()) {
      bindings.delete(id);
      return undefined;
    }
    return proof;
  };
  const select = (id: string | null, paired: SteeringAuthorId | null) => {
    if (settings === null) return null;
    const proof = active(id);
    if (proof) return paired && paired !== proof.actorId ? null : proof.actorId;
    return paired && required.has(paired) ? null : paired;
  };
  return {
    enabled: settings !== undefined,
    invalid: settings === null,
    protectsSubject: (subject: string) =>
      settings?.members.some((member) => member.actorId === subject.trim()) ?? false,
    select,
    matchesSubject: (id: string | null, subject: string) => {
      const proof = active(id);
      return (
        !!proof &&
        !!settings?.members.some((m) => m.actorId === proof.actorId && m.subject === subject)
      );
    },
    status: (id: string, paired: SteeringAuthorId | null) => {
      const proof = active(id);
      const verified = proof && select(id, paired) === proof.actorId ? proof : undefined;
      return {
        enabled: !!settings && (!paired || required.has(paired)),
        authenticated: !!verified,
        actorId: verified?.actorId ?? null,
        expiresAtMs: verified?.expiresAtMs ?? null,
        required: !!settings && (!paired || required.has(paired)),
      };
    },
    logout: (id: string) => {
      pending.delete(id);
      bindings.delete(id);
    },
    start: (id: string, paired: SteeringAuthorId | null) => {
      if (!settings || (paired && !required.has(paired))) return null;
      const time = now();
      for (const [key, item] of pending) if (item.deadline <= time) pending.delete(key);
      for (const [key, item] of bindings) if (item.expiresAtMs <= time) bindings.delete(key);
      if (pending.size >= 512 && !pending.has(id)) return null;
      const challenge = {
        state: random(),
        nonce: random(),
        verifier: random(),
        deadline: time + challengeMs,
        exchanging: false,
      };
      pending.set(id, challenge);
      const url = new URL(settings.authorizationEndpoint);
      url.search = new URLSearchParams({
        client_id: settings.clientId,
        redirect_uri: settings.redirectUri,
        response_type: "code",
        scope: "openid",
        state: challenge.state,
        nonce: challenge.nonce,
        code_challenge_method: "S256",
        code_challenge: NodeCrypto.createHash("sha256")
          .update(challenge.verifier)
          .digest("base64url"),
        ...(settings.requiredAcr ? { acr_values: settings.requiredAcr } : {}),
      }).toString();
      return { authorizationUrl: url.href, redirectUri: settings.redirectUri };
    },
    exchange: Effect.fn("Factory.verifyIdentity")(
      function* (id: string, code: string, state: string) {
        const item = pending.get(id);
        if (!settings || !item || item.state !== state || item.exchanging || item.deadline <= now())
          return null;
        item.exchanging = true;
        const token = yield* exchangeCode(
          settings.tokenEndpoint,
          new URLSearchParams({
            grant_type: "authorization_code",
            client_id: settings.clientId,
            redirect_uri: settings.redirectUri,
            code,
            code_verifier: item.verifier,
          }),
        );
        const { payload, protectedHeader } = yield* Effect.tryPromise({
          try: () =>
            jwtVerify(token, settings.keySet, {
              algorithms: ["RS256", "ES256"],
              issuer: settings.issuer,
              audience: settings.clientId,
              requiredClaims: ["sub", "exp", "iat", "nonce"],
              maxTokenAge: 300,
              currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(now())),
            }),
          catch: () => "denied",
        });
        if (
          !protectedHeader.kid ||
          payload.nonce !== item.nonce ||
          ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) &&
            payload.azp !== settings.clientId) ||
          (settings.requiredAcr && payload.acr !== settings.requiredAcr) ||
          settings.requiredAmr?.some(
            (method) => !Array.isArray(payload.amr) || !payload.amr.includes(method),
          )
        )
          return null;
        const actorId = settings.members.find((m) => m.subject === payload.sub)?.actorId;
        if (
          !actorId ||
          !payload.exp ||
          !payload.iat ||
          !Number.isSafeInteger(payload.exp) ||
          !Number.isSafeInteger(payload.iat) ||
          payload.exp <= payload.iat
        )
          return null;
        const expiresAtMs = Math.min(payload.exp * 1000, now() + lifetimeMs);
        return {
          actorId,
          commit: (paired: SteeringAuthorId | null) => {
            if (
              pending.get(id) !== item ||
              item.deadline <= now() ||
              expiresAtMs <= now() ||
              (paired && paired !== actorId)
            )
              return false;
            const existing = active(id);
            if (existing && existing.actorId !== actorId) return false;
            pending.delete(id);
            bindings.set(id, { actorId, expiresAtMs });
            return true;
          },
        };
      },
      Effect.withTracerEnabled(false),
      Effect.orElseSucceed(() => null),
    ),
  };
});
export type MemberIdentity = Effect.Success<ReturnType<typeof makeMemberIdentity>>;
