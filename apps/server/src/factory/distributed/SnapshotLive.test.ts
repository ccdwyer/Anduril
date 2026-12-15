// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Opt-in disposable, loopback-only SeaweedFS process with fresh credentials.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";

import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { buildSignedS3Request } from "../ops/storage/S3CompatibleBlobStore.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import * as Store from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import { reviewMigration } from "./ReviewMigration.ts";

// Point only to a verified SeaweedFS binary. Never read a production S3 endpoint or credentials.
const binary = HostProcess.Environment.defaultValue().FACTORY_TEST_SEAWEEDFS;
const sha = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

it.skipIf(!binary)(
  "stores and retries a private immutable snapshot against SeaweedFS mini",
  async () => {
    if (!binary) return;
    assert.isTrue(NodePath.isAbsolute(binary));
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-snapshot-"));
    const port = NodeCrypto.randomInt(20000, 35000);
    const config = {
      endpoint: "http://127.0.0.1:" + port,
      region: "us-east-1",
      bucket: "factory-artifacts",
      accessKeyId: NodeCrypto.randomBytes(10).toString("hex"),
      secretAccessKey: NodeCrypto.randomBytes(32).toString("hex"),
    };
    const args = [
      "mini",
      "-dir=" + root,
      "-ip=127.0.0.1",
      "-ip.bind=127.0.0.1",
      "-master.telemetry=false",
      "-admin.allowInsecureBind=false",
      "-webdav.allowInsecureBind=false",
      "-admin.port.legacy=0",
      "-s3.port.iceberg=0",
      "-s3.port.lance=0",
      ...["s3", "master", "volume", "filer", "webdav", "admin", "vector"].map(
        (name, i) => "-" + name + ".port=" + (port + i),
      ),
    ];
    const child = NodeChildProcess.spawn(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: root,
      env: {
        HOME: root,
        TMPDIR: root,
        PATH: "/usr/bin:/bin",
        AWS_ACCESS_KEY_ID: config.accessKeyId,
        AWS_SECRET_ACCESS_KEY: config.secretAccessKey,
        S3_BUCKET: config.bucket,
      },
    });
    const closed = new Promise<void>((resolve) => {
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    });
    try {
      // The mini process prints a readiness banner after creating its embedded S3 bucket.
      // Only watch for this milestone. Never surface or retain provider diagnostics.
      await new Promise<void>((resolve, reject) => {
        const signal = AbortSignal.timeout(30000);
        const fail = () =>
          reject(new Error("SeaweedFS failed to initialize its isolated services."));
        signal.addEventListener("abort", fail, { once: true });
        child.once("close", fail);
        for (const stream of [child.stdout, child.stderr]) {
          let tail = "";
          const receive = (chunk: Buffer) => {
            const data = tail + chunk.toString("utf8");
            if (data.includes("All enabled components are running and ready to use")) {
              signal.removeEventListener("abort", fail);
              child.off("close", fail);
              child.stdout.removeAllListeners("data");
              child.stderr.removeAllListeners("data");
              child.stdout.resume();
              child.stderr.resume();
              resolve();
            }
            tail = data.slice(-64);
          };
          stream.on("data", receive);
        }
      });
      const pin = {
        projectId: "private-project",
        actionId: "check",
        version: 1,
        contentSha256: "a".repeat(64),
      };
      const job = {
        ...pin,
        jobId: "job",
        stepId: "step",
        requestId: "request",
        runId: "run",
        revision: "a".repeat(40),
        capability: "node.build",
        timeoutMs: 60000,
      };
      const bytes = new Uint8Array(NodeCrypto.randomBytes(4096));
      const enabled = Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: { T3CODE_FACTORY_SNAPSHOT_S3: JSON.stringify(config) } }),
      );
      const db = NodeSqliteClient.layer({ filename: NodePath.join(root, "queue.sqlite") });
      const { scope, nowMs } = await Effect.gen(function* () {
        yield* distributedMigration;
        yield* reviewMigration;
        yield* distributedEventsMigration;
        const original = yield* Store.enqueue(job, bytes);
        assert.deepStrictEqual(yield* Store.enqueue(job, bytes), original);
        yield* Store.enqueue({ ...job, jobId: "retry", stepId: "retry" }, bytes);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{
          pack: null;
          object_scope: string;
          pack_bytes: number;
        }>`SELECT pack,object_scope,pack_bytes FROM factory_distributed_snapshots`;
        assert.lengthOf(rows, 2);
        assert.isTrue(rows.every((row) => row.pack === null && row.pack_bytes === bytes.length));
        return { scope: rows[0]!.object_scope, nowMs: yield* Clock.currentTimeMillis };
      }).pipe(enabled, Effect.provide(db), Effect.runPromise);
      const day = scope.split("/")[1];
      const objectKey = ["factory/snapshots/v1", sha(pin.projectId), day, sha(bytes)].join("/");
      const other = new Uint8Array([1, 2, 3]);
      const request = buildSignedS3Request({
        config,
        method: "PUT",
        objectKey,
        nowMs,
        body: other,
        contentType: "application/octet-stream",
      });
      const denied = await fetch(request.url, {
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });
      await denied.body?.cancel();
      assert.strictEqual(denied.status, 403);
      const conflict = await fetch(request.url, {
        method: "PUT",
        redirect: "error",
        headers: { ...request.headers, "if-none-match": "*" },
        body: other,
        signal: AbortSignal.timeout(2000),
      });
      await conflict.body?.cancel();
      assert.strictEqual(conflict.status, 412);
      await Effect.gen(function* () {
        const claim = yield* Store.claim({
          workerId: "worker",
          slots: 1,
          actions: [{ ...pin, capabilities: [job.capability] }],
        });
        assert.isNotNull(claim);
        const read = Store.readSnapshot("worker", claim.job.jobId, claim.leaseToken);
        assert.deepStrictEqual(yield* read, bytes);
        yield* Store.cancel(claim.job.jobId);
        assert.strictEqual((yield* Effect.flip(read)).reason, "lease");
      }).pipe(enabled, Effect.provide(db), Effect.runPromise);
    } finally {
      child.kill("SIGKILL");
      await closed;
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
