// oxlint-disable effecttsgo/node-builtin-import -- Disposable loopback test broker and local protocol fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { readSubscription } from "./Events.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import { jetStreamConsumer, jetStreamTarget, relayPage, runJetStream } from "./JetStream.ts";
import * as Jobs from "./JobStore.ts";
import { distributedMigration } from "./Migration.ts";
import { reviewMigration } from "./ReviewMigration.ts";

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const projectId = "alpha.💡";
const seed = Effect.gen(function* () {
  yield* distributedMigration;
  yield* reviewMigration;
  yield* distributedEventsMigration;
  yield* Jobs.enqueueReview(
    {
      projectId,
      jobId: "job",
      actionId: "review.codex",
      version: 1,
      contentSha256: "a".repeat(64),
      revision: "b".repeat(40),
      capability: "node.build",
      requestId: "request",
      runId: "run",
      stepId: "step",
      timeoutMs: 60_000,
    },
    { workerId: "reviewer", model: "codex", prompt: "not for broadcast" },
  );
  yield* Jobs.cancel("job");
});
const pending = readSubscription(projectId, jetStreamConsumer, 100);
const host = "127.0.0.1";
const token = "test-only";
const config = (url?: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({
      env: url ? { T3CODE_FACTORY_NATS_URL: url, T3CODE_FACTORY_NATS_TOKEN: token } : {},
    }),
  );
it.effect("only permits a literal loopback plaintext broker and rejects inline secrets", () =>
  Effect.gen(function* () {
    assert.isNull(yield* jetStreamTarget.pipe(config()));
    for (const bad of [
      "nats://remote",
      "http://127.0.0.1",
      "tls://x:y@example.org",
      "tls://example.org/?token=x",
      "tls://example.org/path",
      "nats://127.0.0.1:0",
    ]) {
      yield* Effect.flip(jetStreamTarget.pipe(config(bad)));
    }
    assert.isTrue((yield* jetStreamTarget.pipe(config("tls://broker.example.org")))?.secure);
  }),
);

it("does not checkpoint partial, failed or misdirected acknowledgments and retries stable IDs", async () => {
  const sent: Array<{ id: string; body: string; subject: string }> = [];
  const replies = ["partial", "error", "wrong", "invalid", "ack", "hold"];
  const hold = Promise.withResolvers<void>();
  const server = NodeNet.createServer((socket) => {
    const mode = replies.shift();
    socket.on("error", () => {});
    socket.write('INFO {"headers":true}\r\n');
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      const msg =
        /HPUB (\S+) (\S+) \d+ \d+\r\nNATS\/1\.0\r\nNats-Msg-Id: (\w+)\r\nNats-Expected-Stream: FACTORY_JOBS\r\n\r\n([^\r]+)\r\n/.exec(
          buffer,
        );
      if (!msg) return;
      buffer = "";
      const [, subject, reply, id, body] = msg;
      if (!subject || !reply || !id || !body) return socket.destroy();
      if (mode === "hold") {
        hold.resolve();
        return;
      }
      sent.push({ subject, id, body });
      if (mode === "partial" && reply.endsWith(".2")) return socket.destroy();
      const payload = JSON.stringify({
        stream: "FACTORY_JOBS",
        seq: mode === "invalid" ? 0 : 1,
        duplicate: true,
        ...(mode === "error" ? { error: { description: "do not log provider error" } } : {}),
      });
      socket.write(
        `PING\r\nMSG ${mode === "wrong" ? "other" : reply} 1 ${Buffer.byteLength(payload)}\r\n`,
      );
      socket.write(payload + "\r\n");
    });
  });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, host, resolve),
  );
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    const target = { host, port: address.port, token: Redacted.make(token), secure: false };
    await Effect.gen(function* () {
      yield* seed;
      for (let i = 0; i < 4; i++) {
        const failure = yield* Effect.flip(relayPage(target, projectId));
        assert.strictEqual(failure, "JetStream did not confirm the event page.");
        assert.strictEqual((yield* pending).cursor, 0);
      }
      const previous = yield* Jobs.status("job");
      assert.isNotNull(previous);
      yield* Jobs.enqueue({ ...previous.job, jobId: "other", projectId: "beta", actionId: "lint" });
      const relay = yield* runJetStream.pipe(
        config("nats://127.0.0.1:" + address.port),
        Effect.forkChild,
      );
      yield* Effect.promise(() => hold.promise);
      yield* Fiber.interrupt(relay);
      assert.deepStrictEqual(yield* pending, { cursor: 2, events: [] });
      assert.strictEqual((yield* readSubscription("beta", jetStreamConsumer, 1)).cursor, 0);
    }).pipe(Effect.provide(db), Effect.runPromise);
    assert.lengthOf(sent, 7);
    assert.strictEqual(new Set(sent.map((m) => m.id)).size, 2);
    assert.strictEqual(sent[0]?.id, sent.at(-2)?.id);
    for (const item of sent) {
      assert.match(item.subject, /^factory\.jobs\.[a-f0-9]{64}$/);
      assert.deepStrictEqual(Object.keys(JSON.parse(item.body)).sort(), [
        "atMs",
        "cursor",
        "jobId",
        "projectId",
        "state",
      ]);
      assert.notInclude(item.body, "not for broadcast");
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const binary = HostProcess.Environment.defaultValue().FACTORY_TEST_NATS_SERVER;
// The test broker is bound to an ephemeral loopback port with a disposable store.
it.skipIf(!binary)(
  "proves JetStream stream persistence and duplicate suppression with a real broker",
  async () => {
    if (!binary) return;
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-nats-"));
    const auth = NodeCrypto.randomBytes(24).toString("hex");
    const cfg = NodePath.join(root, "broker.conf");
    const tlsDir = HostProcess.Environment.defaultValue().FACTORY_TEST_NATS_TLS_DIR;
    const tls = tlsDir
      ? `tls {
      cert_file: ${JSON.stringify(NodePath.join(tlsDir, "cert.pem"))}
      key_file: ${JSON.stringify(NodePath.join(tlsDir, "key.pem"))}
      handshake_first: true
    }`
      : "";
    await NodeFSP.writeFile(cfg, `authorization {token: "${auth}"}\n${tls}\n`, { mode: 0o600 });
    const broker = NodeChildProcess.spawn(
      binary,
      ["-a", host, "-p", "-1", "-js", "-sd", root, "-c", cfg],
      { env: {}, stdio: ["ignore", "ignore", "pipe"] },
    );
    const closed = new Promise<void>((resolve) => broker.once("close", () => resolve()));
    try {
      const port = await new Promise<number>((resolve, reject) => {
        broker.once("error", reject);
        broker.once("exit", () => reject(new Error("Broker stopped")));
        let output = "";
        broker.stderr.setEncoding("utf8").on("data", (chunk) => {
          output += chunk;
          const match = /Listening for client connections on 127\.0\.0\.1:(\d+)/.exec(output);
          if (match) resolve(Number(match[1]));
        });
      });
      const admin = async (action: string, body: object) => {
        const socket = tlsDir ? NodeTls.connect({ host, port }) : NodeNet.connect({ host, port });
        const json = JSON.stringify(body);
        try {
          socket.write(
            `CONNECT ${JSON.stringify({ verbose: false, auth_token: auth })}\r\nSUB _INBOX.test 1\r\nPUB $JS.API.STREAM.${action}.FACTORY_JOBS _INBOX.test ${Buffer.byteLength(json)}\r\n${json}\r\n`,
          );
          let buffer = "";
          for await (const chunk of socket) {
            buffer += chunk.toString();
            const payload = /MSG _INBOX\.test 1 \d+\r\n([^\r]+)\r\n/.exec(buffer)?.[1];
            if (payload) return JSON.parse(payload);
            if (buffer.includes("-ERR") || buffer.length > 65536) break;
          }
          throw new Error("JetStream API unavailable");
        } finally {
          socket.destroy();
        }
      };
      const created = await admin("CREATE", {
        name: "FACTORY_JOBS",
        subjects: ["factory.jobs.*"],
        storage: "file",
        num_replicas: 1,
      });
      assert.strictEqual(created.state?.messages, 0);
      await Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const target = { host, port, secure: !!tlsDir, token: Redacted.make(auth) };
        // Simulate a crash after PubAck but before durable checkpoint commit.
        const rollback = yield* Effect.flip(
          sql.withTransaction(
            relayPage(target, projectId).pipe(Effect.andThen(Effect.fail("rollback"))),
          ),
        );
        assert.strictEqual(rollback, "rollback");
        assert.strictEqual((yield* pending).cursor, 0);
        yield* relayPage(target, projectId);
        assert.strictEqual((yield* pending).cursor, 2);
      }).pipe(Effect.provide(db), Effect.runPromise);
      const info = await admin("INFO", {});
      assert.strictEqual(info.state?.messages, 2);
    } finally {
      broker.kill("SIGTERM");
      await closed;
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
