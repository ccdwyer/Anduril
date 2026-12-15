// oxlint-disable effecttsgo/node-builtin-import -- The broker transport uses bounded, abortable Node TLS/TCP sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { ackSubscription, readSubscription, type JobEvent } from "./Events.ts";

export const jetStreamConsumer = "factory.jetstream.v1";
const stream = "FACTORY_JOBS";
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const invalid = () => new Error("Factory event broker protocol error.");
interface Target {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly token: Redacted.Redacted<string> | undefined;
}

export const jetStreamTarget = Effect.gen(function* () {
  const raw = yield* Config.option(Config.Redacted("T3CODE_FACTORY_NATS_URL"));
  if (Option.isNone(raw)) return null;
  const url = URL.parse(Redacted.value(raw.value));
  const token = Option.getOrUndefined(
    yield* Config.option(Config.Redacted("T3CODE_FACTORY_NATS_TOKEN")),
  );
  if (
    !url ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "" && url.pathname !== "/") ||
    (url.protocol !== "tls:" &&
      !(url.protocol === "nats:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) ||
    (url.protocol === "tls:" && !token) ||
    url.port === "0" ||
    (token && !/^[!-~]{1,1024}$/.test(Redacted.value(token)))
  )
    return yield* Effect.fail("Invalid broker configuration");
  return {
    host: url.hostname === "[::1]" ? "::1" : url.hostname,
    port: Number(url.port || 4222),
    secure: url.protocol === "tls:",
    token,
  };
}).pipe(Effect.mapError(() => "Factory event broker configuration is invalid."));

// Open only when a page is ready. Keep a single outstanding PubAck and a distinct
// reply subject for every event. A timeout or partial page replays with identical IDs.
async function publish(target: Target, events: readonly JobEvent[], signal: AbortSignal) {
  const { host, port, secure, token } = target;
  const socket = secure
    ? NodeTls.connect({
        host,
        port,
        rejectUnauthorized: true,
        ...(NodeNet.isIP(host) ? {} : { servername: host }),
      })
    : NodeNet.connect({ host, port });
  const close = () => {
    socket.destroy();
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const chunks = socket[Symbol.asyncIterator]();
    let received = 0;
    let pending = Buffer.alloc(0);
    const line = async () => {
      while (true) {
        const end = pending.indexOf("\r\n");
        if (end > 16_384) throw invalid();
        if (end >= 0) {
          const value = pending.subarray(0, end).toString("utf8");
          pending = pending.subarray(end + 2);
          return value;
        }
        if (pending.length > 16_385) throw invalid();
        const chunk = await chunks.next();
        if (chunk.done || !Buffer.isBuffer(chunk.value)) throw invalid();
        received += chunk.value.byteLength;
        if (received > 131_072) throw invalid();
        pending = Buffer.concat([pending, chunk.value]);
      }
    };
    const info = await line();
    if (!info.startsWith("INFO ") || JSON.parse(info.slice(5))?.headers !== true) throw invalid();
    const inbox = "_INBOX." + NodeCrypto.randomBytes(18).toString("hex");
    const connect = JSON.stringify({
      verbose: false,
      pedantic: true,
      headers: true,
      protocol: 1,
      tls_required: secure,
      ...(token ? { auth_token: Redacted.value(token) } : {}),
    });
    socket.write(`CONNECT ${connect}\r\nSUB ${inbox}.* 1\r\n`);
    for (const event of events) {
      const reply = inbox + "." + event.cursor;
      const body = JSON.stringify(event);
      const key = hash(JSON.stringify([event.projectId, event.cursor, event.jobId, event.state]));
      const headers = `NATS/1.0\r\nNats-Msg-Id: ${key}\r\nNats-Expected-Stream: ${stream}\r\n\r\n`;
      const head = Buffer.byteLength(headers);
      socket.write(
        `HPUB factory.jobs.${hash(event.projectId)} ${reply} ${head} ${head + Buffer.byteLength(body)}\r\n${headers}${body}\r\n`,
      );
      while (true) {
        const command = await line();
        if (command === "PING") {
          socket.write("PONG\r\n");
          continue;
        }
        if (command === "PONG" || command === "+OK" || command.startsWith("INFO ")) continue;
        const frame = /^MSG (\S+) 1 ([1-9]\d{0,4})$/.exec(command);
        if (!frame || frame[1] !== reply) throw invalid();
        const payload = await line();
        if (Buffer.byteLength(payload) !== Number(frame[2])) throw invalid();
        const ack = JSON.parse(payload);
        if (
          ack?.stream !== stream ||
          ack.error !== undefined ||
          !Number.isSafeInteger(ack.seq) ||
          ack.seq < 1
        )
          throw invalid();
        break;
      }
    }
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

export const relayPage = Effect.fn("Factory.relayPage")(function* (
  target: Target,
  projectId: string,
) {
  const { cursor, events } = yield* readSubscription(projectId, jetStreamConsumer, 16);
  const last = events.at(-1);
  if (!last) return;
  if (last.cursor !== cursor + events.length)
    return yield* Effect.fail("Non-contiguous event page");
  yield* Effect.tryPromise({
    try: (signal) => publish(target, events, signal),
    catch: () => "JetStream did not confirm the event page.",
  }).pipe(Effect.timeout("10 seconds"));
  if (!(yield* ackSubscription(projectId, jetStreamConsumer, cursor, last.cursor)))
    return yield* Effect.fail("JetStream checkpoint changed.");
});

export const runJetStream = Effect.gen(function* () {
  const target = yield* jetStreamTarget;
  if (!target) return;
  const sql = yield* SqlClient.SqlClient;
  let after = "";
  let backoff = 1000;
  while (true) {
    // Rotate between projects even when one has a persistent backlog.
    const result = yield* Effect.gen(function* () {
      const [project] = yield* sql<{
        project_id: string;
      }>`SELECT e.project_id FROM factory_distributed_events e
       LEFT JOIN factory_distributed_subscriptions s ON s.project_id=e.project_id AND s.consumer_id=${jetStreamConsumer}
       WHERE e.cursor=1 AND e.project_id>${after}
       AND EXISTS (SELECT 1 FROM factory_distributed_events n
         WHERE n.project_id=e.project_id AND n.cursor=1+COALESCE(s.cursor,0))
       ORDER BY e.project_id LIMIT 1`;
      if (!project) {
        const wrap = after !== "";
        after = "";
        return wrap ? ("wrap" as const) : ("idle" as const);
      }
      after = project.project_id;
      yield* relayPage(target, after);
      return "sent" as const;
    }).pipe(Effect.orElseSucceed(() => "failed" as const));
    if (result === "failed") {
      if (backoff === 1000)
        yield* Effect.logWarning(
          "Factory event delivery paused. Check the broker and queue. Retrying.",
        );
      yield* Effect.sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    } else if (result === "idle") yield* Effect.sleep(1000);
    else if (result === "sent") backoff = 1000;
  }
}).pipe(
  Effect.catch(() =>
    Effect.logError("Factory event relay disabled. Check the NATS URL and token."),
  ),
);
