// @effect-diagnostics nodeBuiltinImport:off -- Runs real loopback HTTP S3 mock server & SHA-256 verification.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { BlobStorageBackendPort } from "../../e/ports/BlobStorageBackendPort.ts";
import {
  buildSignedS3Request,
  layerWith as s3BlobStoreLayerWith,
  objectKeyForBlob,
} from "./S3CompatibleBlobStore.ts";

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

interface LoopbackS3Mock {
  readonly endpoint: string;
  readonly objects: Map<string, Uint8Array>;
  readonly authHeaders: Array<string>;
  readonly close: () => Promise<void>;
}

const startLoopbackS3Mock = (): Promise<LoopbackS3Mock> =>
  new Promise((resolve, reject) => {
    const objects = new Map<string, Uint8Array>();
    const authHeaders: Array<string> = [];

    const server = NodeHttp.createServer((req, res) => {
      const key = req.url ?? "/";
      const auth = req.headers.authorization;
      if (typeof auth === "string") {
        authHeaders.push(auth);
      }

      if (req.method === "PUT") {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          objects.set(key, new Uint8Array(Buffer.concat(chunks)));
          res.writeHead(200, { etag: `"mock-etag"` });
          res.end();
        });
        return;
      }

      if (req.method === "GET") {
        const body = objects.get(key);
        if (body === undefined) {
          res.writeHead(404);
          res.end("NoSuchKey");
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from(body));
        return;
      }

      if (req.method === "HEAD") {
        const body = objects.get(key);
        res.writeHead(body === undefined ? 404 : 200);
        res.end();
        return;
      }

      if (req.method === "DELETE") {
        const existed = objects.delete(key);
        res.writeHead(existed ? 204 : 404);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Unexpected loopback address"));
        return;
      }
      resolve({
        endpoint: `http://127.0.0.1:${address.port}`,
        objects,
        authHeaders,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });

describe("S3CompatibleBlobStore", () => {
  it.effect(
    "round-trips PUT/HEAD/GET/DELETE against a loopback S3 endpoint, signs SigV4, and detects tampering",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => startLoopbackS3Mock()),
        (mock) => {
          const config = {
            endpoint: mock.endpoint,
            bucket: "factory-team-blobs",
            region: "us-east-1",
            accessKeyId: "AKIAEXAMPLE000000001",
            secretAccessKey: "example-secret-key-for-loopback-test-only",
            keyPrefix: "org/artifacts",
            forcePathStyle: true,
          };

          const payload = new TextEncoder().encode("verification-screenshot-bytes-v1");
          const digest = sha256Hex(payload);
          const expectedKey = objectKeyForBlob(digest, config.keyPrefix);
          const signedSample = buildSignedS3Request({
            config,
            method: "PUT",
            objectKey: expectedKey,
            nowMs: Date.UTC(2026, 11, 8, 12, 0, 0),
            body: payload,
          });
          assert.include(
            signedSample.headers.Authorization ?? "",
            "AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE000000001/20261208/us-east-1/s3/aws4_request",
          );

          return Effect.gen(function* () {
            const store = yield* BlobStorageBackendPort;

            assert.isFalse(yield* store.hasBlob(digest));
            assert.isTrue(Option.isNone(yield* store.getBlob(digest)));

            // Rejects mismatched SHA-256 before uploading
            const badPut = yield* Effect.exit(store.putBlob("f".repeat(64), payload));
            assert.isTrue(Exit.isFailure(badPut));

            // PUT -> HEAD -> GET round-trip
            yield* store.putBlob(digest, payload);
            assert.isTrue(yield* store.hasBlob(digest));
            const fetched = yield* store.getBlob(digest);
            assert.isTrue(Option.isSome(fetched));
            if (Option.isSome(fetched)) {
              assert.deepStrictEqual(Array.from(fetched.value), Array.from(payload));
            }

            // Verify SigV4 headers reached mock server
            assert.isAbove(mock.authHeaders.length, 0);
            assert.isTrue(
              mock.authHeaders.every((header) => header.startsWith("AWS4-HMAC-SHA256 ")),
            );

            // Corrupt 1 byte in object storage -> getBlob MUST fail loudly with tamper detection
            const storedUrlPath = `/factory-team-blobs/${expectedKey}`;
            const storedBytes = mock.objects.get(storedUrlPath);
            assert.isDefined(storedBytes);
            const corrupted = new Uint8Array(storedBytes!);
            corrupted[0] = (corrupted[0]! ^ 0xff) & 0xff;
            mock.objects.set(storedUrlPath, corrupted);

            const tamperedExit = yield* Effect.exit(store.getBlob(digest));
            assert.isTrue(Exit.isFailure(tamperedExit));

            // DELETE removes object cleanly and returns false on second delete
            assert.isTrue(yield* store.deleteBlob(digest));
            assert.isFalse(yield* store.hasBlob(digest));
            assert.isFalse(yield* store.deleteBlob(digest));
          }).pipe(Effect.provide(s3BlobStoreLayerWith(config)));
        },
        (mock) => Effect.promise(() => mock.close()),
      ),
  );

  it.effect(
    "S3-27: aborts hung endpoints within requestTimeoutMs, rejects redirects, and enforces maxResponseBytes",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(
          () =>
            new Promise<{
              readonly endpoint: string;
              readonly setMode: (mode: "hang" | "redirect" | "oversize") => void;
              readonly close: () => Promise<void>;
            }>((resolve, reject) => {
              let mode: "hang" | "redirect" | "oversize" = "hang";
              const openResponses: Array<NodeHttp.ServerResponse> = [];
              const server = NodeHttp.createServer((_req, res) => {
                if (mode === "hang") {
                  openResponses.push(res);
                  return;
                }
                if (mode === "redirect") {
                  res.writeHead(302, { location: "http://127.0.0.1/redirected" });
                  res.end();
                  return;
                }
                res.writeHead(200, { "content-type": "application/octet-stream" });
                res.end(Buffer.alloc(2048, 0x41));
              });
              server.on("error", reject);
              server.listen(0, "127.0.0.1", () => {
                const address = server.address();
                if (address === null || typeof address === "string") {
                  reject(new Error("Unexpected address"));
                  return;
                }
                resolve({
                  endpoint: `http://127.0.0.1:${address.port}`,
                  setMode: (next) => {
                    mode = next;
                  },
                  close: () =>
                    new Promise<void>((resClose) => {
                      for (const r of openResponses) {
                        r.destroy();
                      }
                      server.close(() => resClose());
                    }),
                });
              });
            }),
        ),
        (srv) => {
          const config = {
            endpoint: srv.endpoint,
            bucket: "factory-team-blobs",
            region: "us-east-1",
            accessKeyId: "AKIAEXAMPLE000000001",
            secretAccessKey: "example-secret-key",
            requestTimeoutMs: 120,
            maxResponseBytes: 256,
          };
          const sha = "a".repeat(64);
          return Effect.gen(function* () {
            const store = yield* BlobStorageBackendPort;

            // 1. Hung endpoint -> times out with io_error quickly
            srv.setMode("hang");
            const hangExit = yield* Effect.exit(store.getBlob(sha));
            assert.isTrue(Exit.isFailure(hangExit));

            // 2. Redirect -> refused with io_error (redirect: "error")
            srv.setMode("redirect");
            const redirExit = yield* Effect.exit(store.getBlob(sha));
            assert.isTrue(Exit.isFailure(redirExit));

            // 3. Oversized payload -> refused with io_error
            srv.setMode("oversize");
            const bigExit = yield* Effect.exit(store.getBlob(sha));
            assert.isTrue(Exit.isFailure(bigExit));
          }).pipe(Effect.provide(s3BlobStoreLayerWith(config)));
        },
        (srv) => Effect.promise(() => srv.close()),
      ),
  );
});
