// oxlint-disable-next-line effecttsgo/node-builtin-import -- Opaque Redis project and client keys.
import * as NodeCrypto from "node:crypto";
import * as NodeRedis from "@effect/platform-node/NodeRedis";
import type { ProjectRoleError } from "../roles/ProjectRolePort.ts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Redis from "effect/persistence/Redis";
import * as SqlClient from "effect/sql/SqlClient";

export const presenceTtlMs = 45_000;
const id = Schema.NonEmptyString.check(Schema.isMaxLength(512));
const row = Schema.Struct({
  project: id,
  request: id,
  actor: id,
  client: Schema.String.check(Schema.isUUID()),
  run: Schema.NullOr(id),
  at_ms: Schema.Int,
  left: Schema.Boolean,
});
export type PresenceChange = typeof row.Type;
const parseRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.fromJsonString(row)).check(Schema.isMaxLength(500)),
);
const encodeChange = Schema.encodeEffect(Schema.fromJsonString(row));
const encodeRows = Schema.encodeSync(Schema.fromJsonString(Schema.Array(row)));
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const identity = (change: PresenceChange) =>
  hash(JSON.stringify([change.actor, change.request, change.client]));

class Presence extends Context.Service<
  Presence,
  { readonly redis: Redis.Redis["Service"] | null }
>()("t3/factory/collaboration/Presence") {}
const options = (value: Redacted.Redacted<string>) => {
  const url = new URL(Redacted.value(value));
  if (
    url.protocol !== "rediss:" &&
    !(url.protocol === "redis:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
  )
    return null;
  if (url.search || url.hash || !/^\/?[0-9]*$/.test(url.pathname)) return null;
  return NodeRedis.layer({
    url: url.href,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 128,
    socket: { connectTimeout: 500 },
  });
};

// A failed connection must not prevent local Factory startup. Keep the URL,
// authentication failures and driver diagnostics out of user-facing logs.
export const presenceLayer = Layer.effect(
  Presence,
  Effect.gen(function* () {
    const value = yield* Config.Redacted("T3CODE_FACTORY_REDIS_URL").pipe(Config.option);
    if (Option.isNone(value)) return { redis: null };
    const layer = yield* Effect.try({
      try: () => options(value.value),
      catch: () => "invalid-redis-url" as const,
    });
    if (!layer) return { redis: null };
    const services = yield* Layer.build(layer).pipe(
      Effect.provideService(References.MinimumLogLevel, "None"),
      Effect.timeout("1 second"),
    );
    return { redis: Context.get(services, Redis.Redis) };
  }).pipe(Effect.catchCause(() => Effect.succeed({ redis: null }))),
);

// Both keys share a Redis cluster slot. Bound the working set even if a client
// rotates UUIDs. Leave tombstones suppress older SQLite rows on other hosts.
const script = `
local index,rows = KEYS[1],KEYS[2]
local now,ttl = tonumber(ARGV[1]),tonumber(ARGV[2])
local function remove(ids)
 if #ids > 0 then
  redis.call("HDEL", rows, unpack(ids))
  redis.call("ZREM", index, unpack(ids))
 end
end
remove(redis.call("ZRANGEBYSCORE", index, "-inf", now-ttl, "LIMIT", 0, 500))
if ARGV[3] then
 local prior = redis.call("ZSCORE",index,ARGV[3])
 if not prior or tonumber(prior)<=now then
  redis.call("ZADD",index,now,ARGV[3])
  redis.call("HSET",rows,ARGV[3],ARGV[4])
 end
 remove(redis.call("ZRANGE",index,0,-501))
 redis.call("PEXPIRE",index,ttl)
 redis.call("PEXPIRE",rows,ttl)
 return {}
end
local ids=redis.call("ZREVRANGE",index,0,499)
if #ids==0 then return {} end
return redis.call("HMGET",rows,unpack(ids))
`;
const exchange = Effect.fn("Presence.exchange")(
  function* (redis: Redis.Redis["Service"], project: string, now: number, change?: PresenceChange) {
    const key = "factory:presence:v1:{" + hash(project) + "}";
    const args = change ? [identity(change), yield* encodeChange(change)] : [];
    const values = yield* redis.send(
      "EVAL",
      script,
      "2",
      key + ":times",
      key + ":rows",
      String(now),
      String(presenceTtlMs),
      ...args,
    );
    return yield* parseRows(values);
  },
  Effect.timeout("250 millis"),
  Effect.orElseSucceed(() => []),
);

export const readSharedPresence = Effect.fn("Presence.readSharedPresence")(function* (
  project: string,
  now: number,
  authorize: Effect.Effect<unknown, ProjectRoleError>,
) {
  const redis = Option.getOrUndefined(yield* Effect.serviceOption(Presence))?.redis;
  if (!redis) return [];
  yield* authorize;
  return yield* exchange(redis, project, now);
});

export const publishPresence = Effect.fn("Presence.publishPresence")(function* (
  change: PresenceChange,
) {
  const redis = Option.getOrUndefined(yield* Effect.serviceOption(Presence))?.redis;
  if (redis) yield* exchange(redis, change.project, change.at_ms, change);
});

// Redis is a hint. Recheck current request ownership and run binding in the
// caller's authorized SQL transaction. Callers also intersect with the roster.
export const activePresence = Effect.fn("Presence.activePresence")(function* (
  project: string,
  now: number,
  shared: readonly PresenceChange[],
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = shared.filter(
    (r) => r.project === project && r.at_ms > now - presenceTtlMs && r.at_ms <= now + 5000,
  );
  const validRun = rows.some((r) => r.run !== null)
    ? sql`AND (a.run IS NULL OR EXISTS (SELECT 1 FROM factory_execution_correlations c WHERE c.project_id=${project} AND c.request_id=a.request AND c.interpreted_run_id=a.run))`
    : sql``;
  return yield* sql<{ actor: string; request: string; run: string | null }>`
 WITH entries AS (
 SELECT actor,request,client,run,at_ms,0 AS departed FROM factory_collab_presence WHERE project=${project} AND at_ms>${now - presenceTtlMs}
 UNION ALL
 SELECT json_extract(value,'$.actor'),json_extract(value,'$.request'),json_extract(value,'$.client'),json_extract(value,'$.run'),json_extract(value,'$.at_ms'),json_extract(value,'$.left')
 FROM json_each(${encodeRows(rows)})
 ), ranked AS (
 SELECT *,ROW_NUMBER() OVER(PARTITION BY actor,request,client ORDER BY at_ms DESC,departed DESC) AS rank FROM entries
 )
 SELECT a.actor,a.request,a.run FROM ranked a JOIN factory_request_project_map b ON b.project_id=${project} AND b.request_id=a.request
 WHERE a.rank=1 AND a.departed=0 ${validRun}
 GROUP BY a.actor,a.request,a.run ORDER BY MAX(a.at_ms) DESC LIMIT 500`;
});
