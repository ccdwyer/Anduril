// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 content verification & AWS SigV4 HMAC-SHA256 signing.
import * as NodeCrypto from "node:crypto";

import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { BlobStorageBackendPort, BlobStorageBackendPortError } from "./BlobStorageBackendPort.ts";

const SHA256_RE = /^[a-f0-9]{64}$/;
const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const sha256Hex = (bytes: Uint8Array | string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const hmacSha256 = (key: Uint8Array | string, data: string): Buffer =>
  NodeCrypto.createHmac("sha256", key).update(data, "utf8").digest();

const encodeS3PathSegment = (segment: string): string =>
  encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const formatAmzDate = (nowMs: number): { readonly amzDate: string; readonly dateStamp: string } => {
  const iso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const dateStamp = iso.slice(0, 10).replaceAll("-", "");
  const timeStamp = iso.slice(11, 19).replaceAll(":", "");
  return { amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp };
};

export interface S3HttpRequest {
  readonly method: "PUT" | "GET" | "HEAD" | "DELETE";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
}

export interface S3HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface S3HttpTransport {
  readonly send: (request: S3HttpRequest) => Promise<S3HttpResponse>;
}

export interface S3CompatibleBlobStoreConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly keyPrefix?: string;
  readonly forcePathStyle?: boolean;
  readonly transport?: S3HttpTransport;
  /** Request timeout in milliseconds for the default fetch transport (default: 30_000). */
  readonly requestTimeoutMs?: number;
  /** Maximum response payload size in bytes for the default fetch transport (default: 128 MiB). */
  readonly maxResponseBytes?: number;
}

const DEFAULT_S3_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_S3_MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

const readBoundedResponseBytes = async (
  response: Response,
  maxResponseBytes: number,
): Promise<Uint8Array> => {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancel error
      }
      throw new Error(
        `S3 response Content-Length (${declaredBytes} bytes) exceeds maxResponseBytes (${maxResponseBytes}).`,
      );
    }
  }

  if (response.body === null) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxResponseBytes) {
      throw new Error(
        `S3 response body (${buffer.byteLength} bytes) exceeds maxResponseBytes (${maxResponseBytes}).`,
      );
    }
    return new Uint8Array(buffer);
  }

  const reader = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxResponseBytes) {
        await reader.cancel();
        throw new Error(
          `S3 response stream exceeded maxResponseBytes (${maxResponseBytes} bytes).`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
};

/** Default Fetch-based HTTP transport for S3-compatible endpoints (MinIO, S3, R2, Ceph RGW). */
const makeDefaultS3HttpTransport = (options: {
  readonly requestTimeoutMs: number;
  readonly maxResponseBytes: number;
}): S3HttpTransport => ({
  async send(request) {
    const bodyInit =
      request.body !== undefined
        ? new Uint8Array(
            request.body.buffer.slice(
              request.body.byteOffset,
              request.body.byteOffset + request.body.byteLength,
            ),
          )
        : undefined;
    // oxlint-disable-next-line effecttsgo/global-fetch -- Default S3 HTTP transport when no custom transport is injected.
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      redirect: "error",
      signal: AbortSignal.timeout(options.requestTimeoutMs),
      ...(bodyInit !== undefined ? { body: bodyInit } : {}),
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body =
      request.method === "HEAD"
        ? new Uint8Array(0)
        : await readBoundedResponseBytes(response, options.maxResponseBytes);
    return {
      status: response.status,
      headers,
      body,
    };
  },
});

export const objectKeyForBlob = (sha256: Sha256Hex, keyPrefix?: string): string => {
  const cleanPrefix = (keyPrefix ?? "factory/blobs").replace(/^\/+|\/+$/g, "");
  const shard = sha256.slice(0, 2);
  return cleanPrefix.length > 0 ? `${cleanPrefix}/${shard}/${sha256}` : `${shard}/${sha256}`;
};

export const buildSignedS3Request = (input: {
  readonly config: S3CompatibleBlobStoreConfig;
  readonly method: S3HttpRequest["method"];
  readonly objectKey: string;
  readonly nowMs: number;
  readonly body?: Uint8Array;
  readonly contentType?: string;
}): S3HttpRequest => {
  const endpointUrl = new URL(input.config.endpoint);
  const forcePathStyle = input.config.forcePathStyle ?? true;
  const encodedKey = input.objectKey.split("/").map(encodeS3PathSegment).join("/");
  const encodedBucket = encodeS3PathSegment(input.config.bucket);

  let host: string;
  let canonicalUri: string;
  if (forcePathStyle) {
    host = endpointUrl.host;
    const basePath = endpointUrl.pathname.replace(/\/+$/, "");
    canonicalUri = `${basePath}/${encodedBucket}/${encodedKey}`;
  } else {
    host = `${input.config.bucket}.${endpointUrl.host}`;
    const basePath = endpointUrl.pathname.replace(/\/+$/, "");
    canonicalUri = `${basePath}/${encodedKey}`;
  }

  const url = `${endpointUrl.protocol}//${host}${canonicalUri}`;
  const payloadHash = input.body !== undefined ? sha256Hex(input.body) : EMPTY_PAYLOAD_SHA256;
  const { amzDate, dateStamp } = formatAmzDate(input.nowMs);

  const canonicalHeadersEntries: Array<readonly [string, string]> = [
    ["host", host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ];
  if (input.config.sessionToken !== undefined) {
    canonicalHeadersEntries.push(["x-amz-security-token", input.config.sessionToken]);
  }
  canonicalHeadersEntries.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalHeaders = canonicalHeadersEntries
    .map(([key, value]) => `${key}:${value.trim()}\n`)
    .join("");
  const signedHeaders = canonicalHeadersEntries.map(([key]) => key).join(";");

  const canonicalRequest = [
    input.method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.config.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${input.config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.config.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${input.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers: Record<string, string> = {
    Authorization: authorization,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (input.config.sessionToken !== undefined) {
    headers["x-amz-security-token"] = input.config.sessionToken;
  }
  if (input.contentType !== undefined) {
    headers["content-type"] = input.contentType;
  }

  return {
    method: input.method,
    url,
    headers,
    ...(input.body !== undefined ? { body: input.body } : {}),
  };
};

const validateSha256Key = (sha256: Sha256Hex) =>
  SHA256_RE.test(sha256)
    ? Effect.void
    : Effect.fail(
        new BlobStorageBackendPortError({
          reason: "invalid_key",
          sha256,
          message: `Invalid SHA-256 content-addressed blob key: ${sha256}`,
        }),
      );

/**
 * Live S3-compatible implementation of `BlobStorageBackendPort` (`E-8`).
 * Verifies SHA-256 content addressing on both `putBlob` and `getBlob` (catching silent storage
 * corruption or tampering) and signs requests with AWS Signature Version 4.
 */
const make = (config: S3CompatibleBlobStoreConfig): BlobStorageBackendPort["Service"] => {
  const transport =
    config.transport ??
    makeDefaultS3HttpTransport({
      requestTimeoutMs: config.requestTimeoutMs ?? DEFAULT_S3_REQUEST_TIMEOUT_MS,
      maxResponseBytes: config.maxResponseBytes ?? DEFAULT_S3_MAX_RESPONSE_BYTES,
    });

  const sendSigned = Effect.fn("S3CompatibleBlobStore.sendSigned")(function* (input: {
    readonly method: S3HttpRequest["method"];
    readonly sha256: Sha256Hex;
    readonly body?: Uint8Array;
    readonly contentType?: string;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const objectKey = objectKeyForBlob(input.sha256, config.keyPrefix);
    const req = buildSignedS3Request({
      config,
      method: input.method,
      objectKey,
      nowMs,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
    });
    return yield* Effect.tryPromise({
      try: () => transport.send(req),
      catch: (cause) =>
        new BlobStorageBackendPortError({
          reason: "io_error",
          sha256: input.sha256,
          message: `S3 ${input.method} failed for ${objectKey}: ${String(cause)}`,
        }),
    });
  });

  const putBlob: BlobStorageBackendPort["Service"]["putBlob"] = Effect.fn(
    "S3CompatibleBlobStore.putBlob",
  )(function* (sha256, bytes) {
    yield* validateSha256Key(sha256);
    const actualSha = sha256Hex(bytes);
    if (actualSha !== sha256) {
      return yield* new BlobStorageBackendPortError({
        reason: "invalid_key",
        sha256,
        message: `Blob bytes SHA-256 mismatch before upload: expected ${sha256}, computed ${actualSha}.`,
      });
    }
    const res = yield* sendSigned({
      method: "PUT",
      sha256,
      body: bytes,
      contentType: "application/octet-stream",
    });
    if (res.status < 200 || res.status >= 300) {
      return yield* new BlobStorageBackendPortError({
        reason: "io_error",
        sha256,
        message: `S3 PUT returned HTTP ${res.status} for blob ${sha256}.`,
      });
    }
  });

  const getBlob: BlobStorageBackendPort["Service"]["getBlob"] = Effect.fn(
    "S3CompatibleBlobStore.getBlob",
  )(function* (sha256) {
    yield* validateSha256Key(sha256);
    const res = yield* sendSigned({ method: "GET", sha256 });
    if (res.status === 404) {
      return Option.none();
    }
    if (res.status < 200 || res.status >= 300) {
      return yield* new BlobStorageBackendPortError({
        reason: "io_error",
        sha256,
        message: `S3 GET returned HTTP ${res.status} for blob ${sha256}.`,
      });
    }
    const actualSha = sha256Hex(res.body);
    if (actualSha !== sha256) {
      return yield* new BlobStorageBackendPortError({
        reason: "store",
        sha256,
        message: `S3 blob integrity failure (tampered or corrupted payload): expected ${sha256}, received ${actualSha}.`,
      });
    }
    return Option.some(new Uint8Array(res.body));
  });

  const deleteBlob: BlobStorageBackendPort["Service"]["deleteBlob"] = Effect.fn(
    "S3CompatibleBlobStore.deleteBlob",
  )(function* (sha256) {
    yield* validateSha256Key(sha256);
    const existed = yield* hasBlob(sha256);
    if (!existed) return false;
    const res = yield* sendSigned({ method: "DELETE", sha256 });
    if (res.status === 404) return false;
    if (res.status < 200 || res.status >= 300) {
      return yield* new BlobStorageBackendPortError({
        reason: "io_error",
        sha256,
        message: `S3 DELETE returned HTTP ${res.status} for blob ${sha256}.`,
      });
    }
    return true;
  });

  const hasBlob: BlobStorageBackendPort["Service"]["hasBlob"] = Effect.fn(
    "S3CompatibleBlobStore.hasBlob",
  )(function* (sha256) {
    yield* validateSha256Key(sha256);
    const res = yield* sendSigned({ method: "HEAD", sha256 });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 300) return true;
    return yield* new BlobStorageBackendPortError({
      reason: "io_error",
      sha256,
      message: `S3 HEAD returned HTTP ${res.status} for blob ${sha256}.`,
    });
  });

  return BlobStorageBackendPort.of({
    putBlob,
    getBlob,
    deleteBlob,
    hasBlob,
  });
};

export const layerWith = (
  config: S3CompatibleBlobStoreConfig,
): Layer.Layer<BlobStorageBackendPort> => Layer.sync(BlobStorageBackendPort, () => make(config));
