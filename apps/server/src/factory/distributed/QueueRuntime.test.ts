import * as PgClient from "@effect/sql-pg/PgClient";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Fleet from "../fleet/registry/FleetRegistryRpc.ts";
import * as Registry from "../fleet/registry/WorkerRegistry.ts";
import * as Leases from "../fleet/leases/LeaseStore.ts";
import * as Roles from "../roles/ProjectRoleStore.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import { readBoardOperations } from "../intake/core/BoardOperations.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { ackSubscription, readSubscription } from "./Events.ts";
import * as Jobs from "./JobStore.ts";
import { acquireQueueWriter, installQueueFence } from "./QueueOwnership.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import { QueueClient } from "./QueueClient.ts";
import { collectQueue, makeQueueMonitor } from "./QueueMaintenance.ts";
import { activateQueue, layer } from "./QueueRuntime.ts";
import { distributedEventsMigration } from "./EventsMigration.ts";
import { distributedMigration } from "./Migration.ts";
import { reviewMigration } from "./ReviewMigration.ts";

const url = HostProcess.Environment.defaultValue().FACTORY_TEST_POSTGRES_URL;
it.effect("fails closed without the authoritative database", () =>
  Effect.gen(function* () {
    yield* runFactoryMigrations();
    const db = yield* SqlClient.SqlClient;
    assert.strictEqual(yield* activateQueue(db), db);
    yield* db`UPDATE factory_queue_authority SET external=1`;
    yield* Effect.flip(activateQueue(db));
    yield* db`UPDATE factory_queue_authority SET external=2`;
    yield* Effect.flip(activateQueue(db));
  }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" }))),
);

it.skipIf(!url)(
  "moves the local queue and its history once, preserving subscriptions and active inputs",
  async () => {
    if (!url) return;
    const schema = "queue_move_" + SecureRandom.uuidV4Unsafe().replaceAll("-", "");
    const pgLayer = PgClient.layer({
      url: Redacted.make(url),
      applicationName: "factory-first",
      startupParameters: { search_path: schema },
    });
    await Effect.gen(function* () {
      const pg = yield* SqlClient.SqlClient;
      yield* Effect.acquireRelease(pg`CREATE SCHEMA ${pg(schema)}`, () =>
        pg`DROP SCHEMA ${pg(schema)} CASCADE`.pipe(Effect.orDie),
      );
      yield* Effect.gen(function* () {
        yield* runFactoryMigrations();
        const db = yield* SqlClient.SqlClient;
        const pin = {
          projectId: "p",
          actionId: "review.codex",
          model: "demo",
          capabilities: ["mac"],
          version: 1,
          contentSha256: "a".repeat(64),
        };
        const job = {
          projectId: "p",
          actionId: pin.actionId,
          version: 1,
          contentSha256: pin.contentSha256,
          requestId: "req",
          runId: "run",
          jobId: "j",
          stepId: "s",
          revision: "a".repeat(40),
          capability: "mac",
          timeoutMs: 60000,
        };
        const offer = { workerId: "w", slots: 1, actions: [pin] };
        const input = { workerId: "w", model: "demo", prompt: "private" };
        yield* Jobs.enqueueReview(job, input);
        yield* Jobs.claim(offer);
        yield* Effect.flip(activateQueue(db, pg));
        yield* Jobs.cancel("j");
        const bytes = new Uint8Array([1, 0, 255]);
        yield* Jobs.enqueueReview({ ...job, jobId: "k", stepId: "t" }, input, bytes);
        assert.isTrue(yield* ackSubscription("p", "c", 0, 2));
        const before = yield* readSubscription("p", "c", 100);
        yield* activateQueue(db, pg);
        yield* Effect.flip(activateQueue(db));
        assert.isEmpty(
          yield* db`SELECT 1 FROM factory_distributed_reviews WHERE input_json IS NOT NULL OR result_json IS NOT NULL`,
        );
        assert.isEmpty(
          yield* db`SELECT 1 FROM factory_distributed_snapshots WHERE pack IS NOT NULL`,
        );
        const remote = Effect.provideService(SqlClient.SqlClient, pg);
        assert.deepStrictEqual(yield* readSubscription("p", "c", 100).pipe(remote), before);
        const claim = yield* Jobs.claim(offer).pipe(remote);
        assert.strictEqual(claim?.review?.prompt, input.prompt);
        assert.deepStrictEqual(
          yield* Jobs.readSnapshot("w", "k", claim!.leaseToken).pipe(remote),
          bytes,
        );
        yield* activateQueue(db, pg);
        assert.strictEqual((yield* Jobs.status("k").pipe(remote))?.state, "running");
        assert.strictEqual(
          (yield* readSubscription("p", "c", 100).pipe(remote)).events.at(-1)?.cursor,
          5,
        );
        const standby = PgClient.layer({
          url: Redacted.make(url),
          applicationName: "factory-standby",
          startupParameters: { search_path: schema },
        });
        const standbyCheck = Effect.gen(function* () {
          const other = yield* SqlClient.SqlClient;
          yield* Effect.flip(acquireQueueWriter(other));
          yield* Effect.flip(
            other`UPDATE factory_distributed_jobs SET state='cancelled' WHERE job_id='k'`,
          );
        }).pipe(Effect.scoped, Effect.provide(standby));
        yield* Effect.gen(function* () {
          yield* acquireQueueWriter(pg);
          yield* installQueueFence(pg);
          yield* pg`UPDATE factory_distributed_jobs SET updated_at_ms=updated_at_ms WHERE job_id='k'`;
          yield* standbyCheck;
        }).pipe(Effect.scoped);
        yield* Effect.flip(
          pg`UPDATE factory_distributed_jobs SET state='cancelled' WHERE job_id='k'`,
        );
        yield* Effect.gen(function* () {
          const other = yield* SqlClient.SqlClient;
          yield* acquireQueueWriter(other);
          yield* Effect.flip(
            pg`UPDATE factory_distributed_jobs SET state='cancelled' WHERE job_id='k'`,
          );
          assert.strictEqual((yield* Jobs.cancel("k")).state, "cancelled");
        }).pipe(Effect.scoped, Effect.provide(standby));
        yield* db`UPDATE factory_queue_authority SET external=0`;
        yield* Effect.flip(activateQueue(db, pg));
        assert.strictEqual(yield* activateQueue(db), db);
        yield* db`UPDATE factory_queue_authority SET external=2,owner='foreign'`;
        yield* Effect.flip(activateQueue(db, pg));
      }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" })));
    }).pipe(Effect.scoped, Effect.provide(pgLayer), Effect.runPromise);
  },
);

// Opt in separately because this test requires CREATEDB on a disposable cluster.
const admin = HostProcess.Environment.defaultValue().FACTORY_TEST_QUEUE_ADMIN_URL;
it.skipIf(!admin)(
  "keeps a running job across PostgreSQL coordinator restarts and reports a database outage on Board and Workers",
  async () => {
    if (!admin) return;
    const name = "queue_boot_" + SecureRandom.uuidV4Unsafe().replaceAll("-", "");
    const target = new URL(admin);
    target.pathname = "/" + name;
    await Effect.gen(function* () {
      const control = yield* SqlClient.SqlClient;
      yield* Effect.acquireRelease(control`CREATE DATABASE ${control(name)}`, () =>
        control`DROP DATABASE ${control(name)}`.pipe(Effect.orDie),
      );
      yield* Effect.gen(function* () {
        yield* runFactoryMigrations();
        const local = yield* SqlClient.SqlClient;
        yield* runFleetMigrations();
        const projectId = ProjectId.make("alpha");
        const pin = { projectId, actionId: "check", version: 1, contentSha256: "a".repeat(64) };
        const job = {
          ...pin,
          jobId: "in-flight",
          stepId: "step",
          requestId: "request",
          runId: "run",
          capability: "mac",
          revision: "a".repeat(40),
          timeoutMs: 60000,
        };
        const offer = {
          workerId: "worker",
          slots: 1,
          actions: [{ ...pin, capabilities: ["mac"] }],
        };
        const boot = (token?: string, afterLockLoss = false) =>
          Effect.gen(function* () {
            const queue = yield* QueueClient;
            assert.notStrictEqual(queue, local);
            const [row] = yield* queue<{ name: string }>`SELECT current_database() AS name`;
            assert.strictEqual(row?.name, name);
            const remote = Effect.provideService(SqlClient.SqlClient, queue);
            assert.strictEqual(yield* collectQueue.pipe(remote), 0);
            if (!token) {
              yield* Jobs.enqueue(job).pipe(remote);
              const claim = yield* Jobs.claim(offer).pipe(remote);
              assert.isNotNull(claim);
              return claim.leaseToken;
            }
            const screens = Effect.gen(function* () {
              const rpc = yield* Fleet.FleetRegistryRpc;
              const board = yield* readBoardOperations(local, projectId, []);
              const fleet = yield* rpc.listWorkers(
                { projectId },
                { subject: "reader", scopes: [] },
              );
              assert.isArray(fleet.workers);
              assert.isDefined(fleet.health);
              if (fleet.health.queueUnavailable)
                assert.notStrictEqual(fleet.health.remoteChecks, "ready");
              return [board.queueUnavailable, fleet.health.queueUnavailable];
            }).pipe(
              Effect.provide(
                Fleet.layer.pipe(
                  Layer.provide([
                    Registry.layerWith({ signingSecret: "queue-test-only" }),
                    Leases.layer,
                    Roles.steeringIdentityLayer.pipe(Layer.provide(Roles.layer)),
                  ]),
                ),
              ),
            );
            assert.deepStrictEqual(yield* screens, [undefined, undefined]);
            const checkWarning = (expected: string) =>
              Effect.gen(function* () {
                const messages: string[] = [];
                const sample = makeQueueMonitor(queue);
                yield* Effect.all([sample, sample]).pipe(
                  Effect.provide(
                    Logger.layer([
                      Logger.make(({ message }) => void messages.push(String(message))),
                    ]),
                  ),
                );
                assert.lengthOf(messages, 1);
                assert.include(messages[0]!, expected);
                assert.notInclude(messages[0]!, target.href);
              });
            if (!afterLockLoss) {
              const holders = yield* queue<{
                pid: number;
              }>`SELECT pid FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
                AND locktype='advisory' AND classid=174322192 AND objid=13 AND objsubid=2 AND granted`;
              assert.lengthOf(holders, 1);
              const [killed] = yield* control<{
                stopped: boolean;
              }>`SELECT pg_terminate_backend(${holders[0]!.pid},5000) AS stopped`;
              assert.isTrue(killed?.stopped);
              assert.deepStrictEqual(
                yield* queue`SELECT state FROM factory_distributed_jobs WHERE job_id=${job.jobId}`,
                [{ state: "running" }],
              );
              assert.strictEqual(
                (yield* Effect.flip(Jobs.renew("worker", job.jobId, token).pipe(remote))).reason,
                "storage",
              );
              assert.deepStrictEqual(yield* screens, ["restart", "restart"]);
              yield* checkWarning("lost ownership");
              return token;
            }
            assert.strictEqual((yield* Jobs.status(job.jobId).pipe(remote))?.state, "running");
            assert.isNull(yield* Jobs.claim({ ...offer, workerId: "other" }).pipe(remote));
            yield* Jobs.renew("worker", job.jobId, token).pipe(remote);
            const receipt = { ok: true, exitCode: 0, outputSha256: "b".repeat(64) };
            const done = yield* Jobs.finish("worker", job.jobId, token, receipt).pipe(remote);
            assert.strictEqual(done.state, "passed");
            assert.deepStrictEqual(
              yield* Jobs.finish("worker", job.jobId, token, receipt).pipe(remote),
              done,
            );

            // Only this test's fresh database. Refuse reconnects before closing its sessions.
            yield* control`ALTER DATABASE ${control(name)} ALLOW_CONNECTIONS false`;
            yield* control`SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname=${name}`;
            assert.deepStrictEqual(yield* screens, ["unreachable", "unreachable"]);
            yield* checkWarning("unreachable");
            return token;
          }).pipe(
            Effect.provide(layer),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({ T3CODE_FACTORY_QUEUE_POSTGRES_URL: target.href }),
            ),
          );
        const token = yield* boot();
        yield* boot(token);
        yield* boot(token, true);
        yield* Effect.flip(activateQueue(local));
      }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" })));
    }).pipe(
      Effect.scoped,
      Effect.provide(PgClient.layer({ url: Redacted.make(admin) })),
      Effect.runPromise,
    );
  },
);

it.skipIf(!url)(
  "upgrades a v1 queue in place once, keeping queued, leased and finished jobs",
  async () => {
    if (!url) return;
    const id = SecureRandom.uuidV4Unsafe().replaceAll("-", "");
    const [v1, fresh] = ["queue_v1_" + id, "queue_fresh_" + id];
    // One connection, so the schema switch below applies to every statement.
    const pgLayer = PgClient.layer({
      url: Redacted.make(url),
      applicationName: "factory-upgrade",
      maxConnections: 1,
    });
    await Effect.gen(function* () {
      const pg = yield* SqlClient.SqlClient;
      for (const schema of [v1, fresh])
        yield* Effect.acquireRelease(pg`CREATE SCHEMA ${pg(schema)}`, () =>
          pg`DROP SCHEMA ${pg(schema)} CASCADE`.pipe(Effect.orDie),
        );
      const remote = Effect.provideService(SqlClient.SqlClient, pg);
      const version = pg<{ version: number }>`SELECT version FROM factory_queue_owner WHERE id=1`;
      const pin = {
        projectId: "p",
        actionId: "check",
        capabilities: ["mac"],
        version: 1,
        contentSha256: "a".repeat(64),
      };
      const job = (jobId: string) => ({
        ...pin,
        jobId,
        stepId: jobId,
        requestId: "req",
        runId: "run",
        revision: "a".repeat(40),
        capability: "mac",
        timeoutMs: 60000,
      });
      const offer = { workerId: "w", slots: 2, actions: [pin] };
      const receipt = { ok: true, exitCode: 0, outputSha256: "c".repeat(64) };
      yield* Effect.gen(function* () {
        yield* runFactoryMigrations();
        const db = yield* SqlClient.SqlClient;
        const [authority] = yield* db<{ owner: string }>`SELECT owner FROM factory_queue_authority`;
        if (!authority) return assert.fail("missing queue authority");
        const { owner } = authority;

        // Exactly what a v1 coordinator created and wrote.
        yield* pg`SET search_path TO ${pg(v1)}`;
        yield* pg.withTransaction(
          Effect.all([distributedMigration, reviewMigration, distributedEventsMigration], {
            discard: true,
          }).pipe(remote),
        );
        yield* pg`CREATE TABLE factory_queue_owner(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,version INTEGER NOT NULL)`;
        yield* pg`INSERT INTO factory_queue_owner VALUES(1,${owner},1)`;
        // Rows as a v1 coordinator wrote them, on the queue's own clock.
        const insertV1 = (jobId: string) =>
          pg`INSERT INTO factory_distributed_jobs (job_id,project_id,request_id,run_id,step_id,action_id,
            content_sha256,revision,capability,version,timeout_ms,state,created_at_ms,updated_at_ms,deadline_ms)
            SELECT ${jobId},'p','req','run',${jobId},'check',${pin.contentSha256},${"a".repeat(40)},'mac',1,60000,
            'queued',now_ms,now_ms,now_ms+60000
            FROM (SELECT FLOOR(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint AS now_ms) t`;
        yield* insertV1("leased");
        yield* insertV1("finished");
        const leased = yield* Jobs.claim({ ...offer, slots: 1 }).pipe(remote);
        const finished = yield* Jobs.claim(offer).pipe(remote);
        assert.strictEqual(leased?.job.jobId, "leased");
        assert.strictEqual(finished?.job.jobId, "finished");
        yield* Jobs.finish("w", "finished", finished!.leaseToken, receipt).pipe(remote);
        yield* insertV1("queued");
        const rows = pg`SELECT job_id,state,worker_id,lease_digest,lease_until_ms,ok,output_sha256
          FROM factory_distributed_jobs ORDER BY job_id`;
        const before = yield* rows;
        yield* db`UPDATE factory_queue_authority SET external=2`;

        assert.strictEqual(yield* activateQueue(db, pg), pg);
        assert.deepStrictEqual(yield* version, [{ version: 3 }]);
        assert.deepStrictEqual(yield* rows, before);
        yield* activateQueue(db, pg);
        assert.deepStrictEqual(yield* version, [{ version: 3 }]);
        assert.deepStrictEqual(yield* rows, before);
        yield* Jobs.renew("w", "leased", leased!.leaseToken).pipe(remote);
        yield* Jobs.abandon("w", "leased", leased!.leaseToken, "snapshot_integrity").pipe(remote);
        assert.strictEqual(
          (yield* Jobs.status("leased").pipe(remote))?.indeterminateReason,
          "snapshot_integrity",
        );
        assert.strictEqual((yield* Jobs.status("finished").pipe(remote))?.state, "passed");
        assert.strictEqual((yield* Jobs.status("queued").pipe(remote))?.state, "queued");
      }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" })));

      // A first cutover copies stored reasons and starts the queue at v3.
      yield* Effect.gen(function* () {
        yield* runFactoryMigrations();
        const db = yield* SqlClient.SqlClient;
        yield* Jobs.enqueue(job("given-back"));
        const claim = yield* Jobs.claim(offer);
        yield* Jobs.abandon("w", "given-back", claim!.leaseToken, "snapshot_missing");
        yield* Jobs.enqueue(job("not-run"));
        const unrun = yield* Jobs.claim(offer);
        const missing = ["check_tool_missing", "bwrap"] as const;
        yield* Jobs.reportNotRun("w", "not-run", unrun!.leaseToken, ...missing);
        yield* pg`SET search_path TO ${pg(fresh)}`;
        yield* activateQueue(db, pg);
        assert.deepStrictEqual(yield* version, [{ version: 3 }]);
        assert.strictEqual(
          (yield* Jobs.status("given-back").pipe(remote))?.indeterminateReason,
          "snapshot_missing",
        );
        assert.deepInclude(yield* Jobs.status("not-run").pipe(remote), {
          state: "indeterminate",
          checkNotRun: { reason: "check_tool_missing", program: "bwrap" },
        });
      }).pipe(Effect.provide(Sqlite.layer({ filename: ":memory:" })));
    }).pipe(Effect.scoped, Effect.provide(pgLayer), Effect.runPromise);
  },
);
