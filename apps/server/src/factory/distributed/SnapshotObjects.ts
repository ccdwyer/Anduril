// oxlint-disable-next-line effecttsgo/node-builtin-import -- Scope immutable object keys and verify downloaded Git packs.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { buildSignedS3Request, type S3HttpRequest } from "../ops/storage/S3CompatibleBlobStore.ts";

export const maxPackBytes = 16 * 1024 * 1024;
const ascii = Schema.NonEmptyString.check(Schema.isPattern(/^[!-~]+$/));
const settings = Schema.Struct({
  endpoint: Schema.NonEmptyString,
  bucket: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)),
  region: Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,64}$/)),
  accessKeyId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,256}$/)),
  secretAccessKey: ascii,
  sessionToken: Schema.optionalKey(ascii),
});
type Settings = typeof settings.Type;
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(settings), {
  onExcessProperty: "error",
});
const unavailable = () => "Snapshot object storage unavailable." as const;
const config = Effect.gen(function* () {
  const provider = yield* ConfigProvider.ConfigProvider;
  const key = "T3CODE_FACTORY_SNAPSHOT_S3";
  const raw = yield* provider.load([key]);
  if (raw === undefined) {
    const root = yield* provider.load([]);
    const parent = yield* provider.load(["T3CODE", "FACTORY", "SNAPSHOT"]);
    if (
      (root?._tag === "Record" && root.keys.has(key)) ||
      (parent?._tag === "Record" && parent.keys.has("S3"))
    )
      return yield* Effect.fail(unavailable());
    return undefined;
  }
  if (raw._tag !== "Value") return yield* Effect.fail(unavailable());
  const value = yield* decode(raw.value);
  const url = URL.parse(value.endpoint);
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
    ) ||
    value.bucket.includes("..")
  )
    return yield* Effect.fail(unavailable());
  return { ...value, endpoint: url.origin };
}).pipe(Effect.mapError(unavailable));

const sha = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");
const scopeFor = (value: Settings) => sha([value.endpoint, value.bucket, value.region].join("\n"));

async function send(req: S3HttpRequest, size: number, digest: string, signal: AbortSignal) {
  const { method, body: payload } = req;
  // oxlint-disable-next-line effecttsgo/global-fetch -- Signed conditional upload and cancellable, bounded S3 reads.
  const response = await fetch(req.url, {
    method,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    headers: {
      ...req.headers,
      "accept-encoding": "identity",
      ...(payload ? { "if-none-match": "*" } : {}),
    },
    ...(payload ? { body: new Uint8Array(payload) } : {}),
  });
  if (payload) {
    await response.body?.cancel();
    // A retry or another enqueue may already own the key. Verify stored bytes either way.
    if (
      response.status !== 200 &&
      response.status !== 201 &&
      response.status !== 204 &&
      response.status !== 412
    )
      throw new Error(unavailable());
    return payload;
  }
  const length = response.headers.get("content-length");
  if (
    !response.body ||
    response.status !== 200 ||
    (length !== null && Number(length) !== size) ||
    (response.headers.get("content-encoding") ?? "identity") !== "identity"
  ) {
    await response.body?.cancel();
    throw new Error(unavailable());
  }
  const result = new Uint8Array(size);
  let offset = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      if (offset + chunk.length > size) {
        await reader.cancel();
        throw new Error(unavailable());
      }
      result.set(chunk, offset);
      offset += chunk.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== size || sha(result) !== digest) throw new Error(unavailable());
  return result;
}

// Lifecycle policy: expire current and noncurrent objects under factory/snapshots/v1/
// after at least three days. Day partitioning bounds the age of a reused object.
// This also collects failed submissions without giving the server DeleteObject rights.
const transfer = Effect.fn("SnapshotObjects.transfer")(function* (
  value: Settings,
  projectId: string,
  scope: string,
  digest: string,
  size: number,
  payload?: Uint8Array,
) {
  const [location, day, ...extra] = scope.split("/");
  if (
    location !== scopeFor(value) ||
    !day ||
    !/^\d{1,10}$/.test(day) ||
    extra.length ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > maxPackBytes
  )
    return yield* Effect.fail(unavailable());
  const objectKey = `factory/snapshots/v1/${sha(projectId)}/${day}/${digest}`;
  const method = payload ? "PUT" : "GET";
  const req = buildSignedS3Request({
    config: value,
    method,
    objectKey,
    nowMs: yield* Clock.currentTimeMillis,
    ...(payload ? { body: payload, contentType: "application/octet-stream" } : {}),
  });
  return yield* Effect.tryPromise({
    try: (signal) => send(req, size, digest, signal),
    catch: unavailable,
  });
});

export const uploadSnapshot = Effect.fn("SnapshotObjects.upload")(function* (
  projectId: string,
  bytes: Uint8Array,
  digest: string,
) {
  const value = yield* config;
  if (!value) return null;
  const day = Math.floor((yield* Clock.currentTimeMillis) / 86400000);
  const scope = `${scopeFor(value)}/${day}`;
  yield* transfer(value, projectId, scope, digest, bytes.length, bytes);
  yield* transfer(value, projectId, scope, digest, bytes.length);
  return scope;
});

export const downloadSnapshot = Effect.fn("SnapshotObjects.download")(function* (
  projectId: string,
  scope: string,
  digest: string,
  size: number,
) {
  const value = yield* config;
  if (!value) return yield* Effect.fail(unavailable());
  return yield* transfer(value, projectId, scope, digest, size);
});
