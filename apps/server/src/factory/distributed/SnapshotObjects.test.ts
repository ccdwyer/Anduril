// oxlint-disable effecttsgo/node-builtin-import -- Independent SigV4 verifier running on loopback with disposable credentials.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as Store from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import { reviewMigration } from "./ReviewMigration.ts";

const secret = "disposable-secret";
const credentials = {
  bucket: "private-bucket",
  region: "test-region",
  accessKeyId: "test-key",
  secretAccessKey: secret,
  sessionToken: "disposable-token",
};
const hash = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const mac = (key: string | Buffer, text: string) =>
  NodeCrypto.createHmac("sha256", key).update(text).digest();
function valid(req: NodeHttp.IncomingMessage, body: Buffer) {
  const time = req.headers["x-amz-date"];
  if (
    typeof time !== "string" ||
    !/^\d{8}T\d{6}Z$/.test(time) ||
    req.headers["x-amz-security-token"] !== credentials.sessionToken ||
    req.headers["x-amz-content-sha256"] !== hash(body)
  )
    return false;
  const day = time.slice(0, 8);
  const scope = day + "/test-region/s3/aws4_request";
  const names = ["host", "x-amz-content-sha256", "x-amz-date", "x-amz-security-token"];
  const canonical = names.map((name) => name + ":" + req.headers[name]).join("\n");
  const request = [req.method, req.url, "", canonical, "", names.join(";"), hash(body)].join("\n");
  const key = [day, "test-region", "s3", "aws4_request"].reduce<Buffer>(
    mac,
    Buffer.from("AWS4" + secret),
  );
  const signature = mac(key, ["AWS4-HMAC-SHA256", time, scope, hash(request)].join("\n")).toString(
    "hex",
  );
  return (
    req.headers.authorization ===
    `AWS4-HMAC-SHA256 Credential=test-key/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`
  );
}

async function mock() {
  const objects = new Map<string, Buffer>();
  const calls: string[] = [];
  const gate: { beforeRead?: () => Promise<void>; redirect?: boolean; oversized?: boolean } = {};
  const server = NodeHttp.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const path = req.url ?? "";
    calls.push(req.method + " " + path);
    if (!valid(req, body) || (req.method === "PUT" && req.headers["if-none-match"] !== "*")) {
      res.writeHead(403).end();
      return;
    }
    if (gate.redirect) {
      res.writeHead(307, { location: "/unsafe" }).end();
      return;
    }
    if (req.method === "PUT") {
      if (objects.has(path)) {
        res.writeHead(412).end();
        return;
      }
      objects.set(path, body);
      res.writeHead(200).end();
      return;
    }
    await gate.beforeRead?.();
    const data = objects.get(path);
    if (!data) {
      res.writeHead(404).end();
      return;
    }
    if (gate.oversized) {
      res.write(data);
      res.end("unexpected");
      return;
    }
    res.end(data);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback socket");
  const endpoint = "http://127.0.0.1:" + address.port;
  return {
    endpoint,
    calls,
    objects,
    gate,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
    raw: JSON.stringify({ ...credentials, endpoint }),
  };
}

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const configure = (raw: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env: { T3CODE_FACTORY_SNAPSHOT_S3: raw } }),
  );
const setup = Effect.gen(function* () {
  yield* distributedMigration;
  yield* reviewMigration;
  yield* distributedEventsMigration;
  return yield* Effect.acquireRelease(Effect.promise(mock), (m) => Effect.sync(m.close));
});
const pin = {
  projectId: "private/project",
  actionId: "test",
  version: 1,
  contentSha256: "a".repeat(64),
};
const job = {
  ...pin,
  jobId: "job",
  stepId: "step",
  requestId: "req",
  runId: "run",
  revision: "0".repeat(40),
  capability: "node.build",
  timeoutMs: 60000,
};
const offer = { workerId: "w", slots: 1, actions: [{ ...pin, capabilities: [job.capability] }] };
const bytes = new Uint8Array([0, 255, 128, 90]);

it.live(
  "signs immutable, project-scoped PUTs, checks existing bytes and refuses bad leases before I/O",
  () =>
    Effect.gen(function* () {
      const m = yield* setup;
      const enabled = configure(m.raw);
      const queued = yield* Store.enqueue(job, bytes).pipe(enabled);
      assert.deepStrictEqual(yield* Store.enqueue(job, bytes).pipe(enabled), queued);
      assert.lengthOf(m.calls, 2);
      const key = [...m.objects.keys()][0];
      assert.isDefined(key);
      assert.isTrue(
        key.startsWith("/private-bucket/factory/snapshots/v1/" + hash(pin.projectId) + "/"),
      );
      assert.isTrue(key.endsWith("/" + hash(bytes)));
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{
        pack: null;
        object_scope: string;
        pack_bytes: number;
      }>`SELECT pack,object_scope,pack_bytes FROM factory_distributed_snapshots`;
      assert.isNull(row?.pack);
      assert.strictEqual(row?.pack_bytes, bytes.length);
      assert.match(row?.object_scope ?? "", /^[0-9a-f]{64}\/\d+$/);
      const other = { ...job, jobId: "other", stepId: "other" };
      yield* Store.enqueue(other, bytes).pipe(enabled);
      assert.strictEqual(m.objects.size, 1);
      yield* Store.enqueue(
        { ...other, projectId: "another", jobId: "third", stepId: "third" },
        bytes,
      ).pipe(enabled);
      assert.strictEqual(m.objects.size, 2);
      const claim = yield* Store.claim(offer);
      assert.isNotNull(claim);
      const read = Store.readSnapshot("w", "job", claim.leaseToken);
      const before = m.calls.length;
      yield* Effect.flip(Store.readSnapshot("w", "job", "wrong").pipe(enabled));
      yield* Effect.flip(
        read.pipe(
          configure(
            JSON.stringify({ ...credentials, bucket: "wrong-bucket", endpoint: m.endpoint }),
          ),
        ),
      );
      assert.lengthOf(m.calls, before);
      assert.deepStrictEqual(yield* read.pipe(enabled), bytes);
      m.gate.oversized = true;
      yield* Effect.flip(read.pipe(enabled));
      m.gate.oversized = false;
      m.objects.set(key, Buffer.from("bad!"));
      yield* Effect.flip(read.pipe(enabled));
      yield* Effect.flip(
        Store.enqueue({ ...job, jobId: "tampered", stepId: "tampered" }, bytes).pipe(enabled),
      );
      assert.isNull(yield* Store.status("tampered"));
    }).pipe(Effect.scoped, Effect.provide(db)),
);

it.live("rejects an in-flight read after cancellation without holding a queue lock", () =>
  Effect.gen(function* () {
    const m = yield* setup;
    const enabled = configure(m.raw);
    yield* Store.enqueue(job, bytes).pipe(enabled);
    const claim = yield* Store.claim(offer);
    assert.isNotNull(claim);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    m.gate.beforeRead = () => {
      started.resolve();
      return release.promise;
    };
    const read = yield* Store.readSnapshot("w", "job", claim.leaseToken).pipe(
      enabled,
      Effect.flip,
      Effect.forkChild,
    );
    yield* Effect.promise(() => started.promise);
    yield* Store.cancel("job");
    release.resolve();
    assert.strictEqual((yield* Fiber.join(read)).reason, "lease");
  }).pipe(Effect.scoped, Effect.provide(db)),
);

it.live(
  "fails closed on bad configuration and redirects without disclosing object credentials",
  () =>
    Effect.gen(function* () {
      const m = yield* setup;
      m.gate.redirect = true;
      for (const raw of [
        "",
        secret,
        JSON.stringify({ ...credentials, endpoint: "http://example.invalid" }),
        JSON.stringify({ ...credentials, endpoint: m.endpoint + "/path" }),
        m.raw,
      ]) {
        const failure = yield* Effect.flip(Store.enqueue(job, bytes).pipe(configure(raw)));
        assert.strictEqual(failure.reason, "storage");
        for (const forbidden of [secret, credentials.sessionToken, m.endpoint])
          assert.notInclude(String(failure), forbidden);
        assert.isNull(yield* Store.status("job"));
      }
      assert.lengthOf(m.calls, 1);
      assert.strictEqual(m.objects.size, 0);
    }).pipe(Effect.scoped, Effect.provide(db)),
);
