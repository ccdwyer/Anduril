/**
 * Short-lived setup grants (#40): only the owner's CLI issues or revokes one. A grant is bound to a
 * project, scopes, an expiry and one claiming thread. Each use is recorded before it runs, every
 * write rechecks the grant, and an action stops when the grant is revoked or expires.
 */
import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type FactorySetupAction,
  type FactorySetupGrantRequest,
  FactorySetupGrantScope,
  type FactorySetupGrantUse,
  type FactorySetupIssuedGrant,
} from "@t3tools/contracts/factorySetup";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { isSetupGrantPublicKey, newSetupGrantId, verifySetupGrantUse } from "./setupGrantProof.ts";

const MAX_SETUP_GRANT_MINUTES = 120;

/** The claim of a call made outside any Anduril thread, such as Claude Code run directly. */
const OUTSIDE_THREADS = "outside-anduril-threads";

/** The scope each action needs. Status needs none; issuing and revoking grants is the owner's. */
const SCOPE_FOR_ACTION: Record<FactorySetupAction, FactorySetupGrantScope | "read" | "owner"> = {
  status: "read",
  bind_repository: "bind",
  set_verifier: "verifier",
  bind_secret: "secrets",
  unbind_secret: "secrets",
  publish_workflow: "publish",
  grant_setup: "owner",
  revoke_setup_grants: "owner",
  use_devices: "devices",
};

export const setupGrantsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_setup_grants (
    grant_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    bound_thread_id TEXT,
    claimed_by TEXT,
    issued_by TEXT NOT NULL,
    issued_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER
  )`;
  yield* sql`CREATE TABLE factory_setup_grant_uses (
    use_id INTEGER PRIMARY KEY AUTOINCREMENT,
    grant_id TEXT NOT NULL,
    thread_id TEXT,
    project_id TEXT NOT NULL,
    action TEXT NOT NULL,
    outcome TEXT NOT NULL,
    detail TEXT,
    started_at_ms INTEGER NOT NULL,
    finished_at_ms INTEGER
  )`;
  yield* sql`CREATE INDEX factory_setup_grant_uses_by_grant
    ON factory_setup_grant_uses(grant_id, use_id)`;
});

interface GrantRow {
  readonly grant_id: string;
  readonly project_id: string;
  readonly public_key: string;
  readonly scopes_json: string;
  readonly bound_thread_id: string | null;
  readonly claimed_by: string | null;
  readonly expires_at_ms: number;
  readonly revoked_at_ms: number | null;
}

const ScopesJson = Schema.fromJsonString(Schema.Array(FactorySetupGrantScope));
const decodeScopes = Schema.decodeUnknownSync(ScopesJson);
const encodeScopes = Schema.encodeSync(ScopesJson);

export class SetupGrantRefused extends Schema.TaggedError<SetupGrantRefused>()(
  "SetupGrantRefused",
  { message: Schema.String },
) {}

const refuse = (message: string) => new SetupGrantRefused({ message });

type GrantEnd = "revoked" | "expired";

const endedMessage = (reason: GrantEnd, saved: boolean) =>
  saved
    ? `This change was saved, then the setup grant ${reason === "revoked" ? "was revoked" : "expired"}.`
    : `The setup grant ${reason === "revoked" ? "was revoked" : "expired"} before this change was saved, so nothing changed.`;

/** The grant ended while its action ran; `saved` says whether the action's write landed first. */
export class SetupGrantEnded extends Schema.TaggedError<SetupGrantEnded>()("SetupGrantEnded", {
  reason: Schema.Literals(["revoked", "expired"]),
  saved: Schema.Boolean,
  message: Schema.String,
}) {}

const isEnded = Schema.is(SetupGrantEnded);

const ended = (reason: GrantEnd, saved: boolean) =>
  new SetupGrantEnded({ reason, saved, message: endedMessage(reason, saved) });

const endOf = (row: Pick<GrantRow, "revoked_at_ms" | "expires_at_ms"> | undefined, now: number) =>
  row === undefined || row.revoked_at_ms !== null
    ? ("revoked" as const)
    : row.expires_at_ms <= now
      ? ("expired" as const)
      : null;

const claimRefusal = (claimant: string | null, threadId: string | null) =>
  claimant === OUTSIDE_THREADS
    ? "An agent outside Anduril threads already used this setup grant. It works for one thread only, and agents outside Anduril threads share a single claim."
    : threadId === null
      ? `Thread ${claimant} already used this setup grant. It works for one thread only, and agents outside Anduril threads share a single claim, so ask the owner for a grant of your own.`
      : `Thread ${claimant} already used this setup grant. It works for one thread only.`;

/** Closes every use still open on grants that are expired or revoked, so none stays half-done. */
const closeEndedUses = (sql: SqlClient.SqlClient, now: number) =>
  sql`UPDATE factory_setup_grant_uses SET outcome = 'closed: grant ended', finished_at_ms = ${now}
    WHERE outcome = 'started' AND grant_id IN (
      SELECT grant_id FROM factory_setup_grants
      WHERE revoked_at_ms IS NOT NULL OR expires_at_ms <= ${now}
    )`;

export const issue = Effect.fn("SetupGrants.issue")(function* (input: {
  readonly projectId: ProjectId;
  readonly request: FactorySetupGrantRequest;
  readonly issuedBy: string;
}) {
  const { request } = input;
  if (request.minutes > MAX_SETUP_GRANT_MINUTES)
    return yield* refuse(`A setup grant lasts at most ${MAX_SETUP_GRANT_MINUTES} minutes.`);
  if (request.scopes.length === 0) return yield* refuse("A setup grant needs at least one scope.");
  if (!isSetupGrantPublicKey(request.publicKey))
    return yield* refuse("The setup grant's public key is not a P-384 key.");
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const grantId = newSetupGrantId();
  const scopes = [...new Set(request.scopes)].sort();
  const expiresAtMs = now + request.minutes * 60_000;
  // The CLI keeps one grant file, so a new grant replaces every earlier one.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE factory_setup_grants SET revoked_at_ms = ${now}
        WHERE revoked_at_ms IS NULL AND expires_at_ms > ${now}`;
      yield* closeEndedUses(sql, now);
      yield* sql`INSERT INTO factory_setup_grants (
          grant_id, project_id, public_key, scopes_json, bound_thread_id, claimed_by,
          issued_by, issued_at_ms, expires_at_ms, revoked_at_ms
        ) VALUES (
          ${grantId}, ${input.projectId}, ${request.publicKey}, ${encodeScopes(scopes)},
          ${request.threadId ?? null}, NULL, ${input.issuedBy}, ${now}, ${expiresAtMs}, NULL
        )`;
    }),
  );
  return {
    grantId: TrimmedNonEmptyString.make(grantId),
    projectId: input.projectId,
    scopes,
    threadId: request.threadId ?? null,
    expiresAtMs,
  } satisfies FactorySetupIssuedGrant;
});

/** Revokes every grant still in force on this server; returns how many. */
export const revokeAll = Effect.fn("SetupGrants.revokeAll")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const revoked = yield* sql<{ readonly grant_id: string }>`UPDATE factory_setup_grants
        SET revoked_at_ms = ${now}
        WHERE revoked_at_ms IS NULL AND expires_at_ms > ${now}
        RETURNING grant_id`;
      yield* closeEndedUses(sql, now);
      return revoked.length;
    }),
  );
});

const record = (
  sql: SqlClient.SqlClient,
  use: {
    readonly grantId: string;
    readonly threadId: string | null;
    readonly projectId: string;
    readonly action: string;
    readonly outcome: string;
    readonly detail: string | null;
    readonly now: number;
  },
) =>
  sql<{ readonly use_id: number }>`INSERT INTO factory_setup_grant_uses (
      grant_id, thread_id, project_id, action, outcome, detail, started_at_ms, finished_at_ms
    ) VALUES (
      ${use.grantId}, ${use.threadId}, ${use.projectId}, ${use.action}, ${use.outcome},
      ${use.detail}, ${use.now}, ${use.outcome === "started" ? null : use.now}
    ) RETURNING use_id`.pipe(Effect.map(([row]) => row?.use_id ?? 0));

/**
 * Checks a call made under a grant and records it: as started when it may run, or as refused.
 * The record is written before the action, and the action does not run if it cannot be written.
 */
export const begin = Effect.fn("SetupGrants.begin")(function* <E, R>(input: {
  readonly use: FactorySetupGrantUse;
  readonly sessionId: string;
  readonly projectId: ProjectId;
  readonly action: FactorySetupAction;
  /** Why the calling thread may not use any grant, such as a Factory-run thread; null if it may. */
  readonly threadRefusal: Effect.Effect<string | null, E, R>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const { use } = input;
  const [row] = yield* sql<GrantRow>`SELECT grant_id, project_id, public_key, scopes_json,
      bound_thread_id, claimed_by, expires_at_ms, revoked_at_ms
    FROM factory_setup_grants WHERE grant_id = ${use.grantId}`;
  if (row === undefined) return yield* refuse("This setup grant does not exist on this server.");
  const fail = (message: string) =>
    record(sql, {
      grantId: row.grant_id,
      threadId: use.threadId,
      projectId: input.projectId,
      action: input.action,
      outcome: "refused",
      detail: message,
      now,
    }).pipe(Effect.andThen(Effect.fail(refuse(message))));
  if (row.revoked_at_ms !== null) return yield* fail("This setup grant was revoked.");
  if (row.expires_at_ms <= now) {
    yield* closeEndedUses(sql, now);
    return yield* fail("This setup grant has expired. Ask the owner for a new one.");
  }
  if (
    !verifySetupGrantUse(row.public_key, use.proof, {
      grantId: row.grant_id,
      sessionId: input.sessionId,
      threadId: use.threadId,
      projectId: input.projectId,
    })
  )
    return yield* fail("The setup grant's signature does not match this session.");
  if (row.project_id !== input.projectId)
    return yield* fail(`This setup grant is for project ${row.project_id}.`);
  if (row.bound_thread_id !== null && row.bound_thread_id !== use.threadId)
    return yield* fail(`This setup grant is for thread ${row.bound_thread_id} only.`);
  const scope = SCOPE_FOR_ACTION[input.action];
  if (scope === "owner")
    return yield* fail("A setup grant cannot issue, extend or revoke grants. The owner does that.");
  const scopes = decodeScopes(row.scopes_json);
  if (scope !== "read" && !scopes.includes(scope))
    return yield* fail(`This setup grant does not include the ${scope} scope.`);
  const refusal = yield* input.threadRefusal;
  if (refusal !== null) return yield* fail(refusal);
  const claim = use.threadId ?? OUTSIDE_THREADS;
  const started = yield* sql.withTransaction(
    Effect.gen(function* () {
      // One thread claims the grant, atomically, and only while it is in force: a revocation
      // that lands after the checks above still stops the claim.
      const claimed = yield* sql<{ readonly grant_id: string }>`UPDATE factory_setup_grants
        SET claimed_by = ${claim}
        WHERE grant_id = ${row.grant_id} AND (claimed_by IS NULL OR claimed_by = ${claim})
          AND revoked_at_ms IS NULL AND expires_at_ms > ${now}
        RETURNING grant_id`;
      if (claimed.length === 0) return null;
      const useId = yield* record(sql, {
        grantId: row.grant_id,
        threadId: use.threadId,
        projectId: input.projectId,
        action: input.action,
        outcome: "started",
        detail: null,
        now,
      });
      return { useId, grantId: row.grant_id, expiresAtMs: row.expires_at_ms, scopes };
    }),
  );
  if (started !== null) return started;
  const [now_] = yield* sql<GrantRow>`SELECT grant_id, project_id, public_key, scopes_json,
      bound_thread_id, claimed_by, expires_at_ms, revoked_at_ms
    FROM factory_setup_grants WHERE grant_id = ${row.grant_id}`;
  const end = endOf(now_, now);
  return yield* fail(
    end === "revoked"
      ? "This setup grant was revoked."
      : end === "expired"
        ? "This setup grant has expired. Ask the owner for a new one."
        : claimRefusal(now_?.claimed_by ?? null, use.threadId),
  );
});

export type StartedUse = Effect.Success<ReturnType<typeof begin>>;

/**
 * Records how a use ended. A revocation or expiry closes uses still open, so a change that landed
 * anyway overwrites that with what really happened.
 */
const finish = Effect.fn("SetupGrants.finish")(function* (useId: number, outcome: string) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const late =
    outcome === "done" || outcome === "failed" ? `${outcome}, then the grant ended` : outcome;
  yield* sql`UPDATE factory_setup_grant_uses
    SET outcome = CASE WHEN outcome = 'started' THEN ${outcome} ELSE ${late} END,
      finished_at_ms = ${now}
    WHERE use_id = ${useId} AND outcome IN ('started', 'closed: grant ended')`;
});

/** How often a running action checks that its grant was not revoked. */
export const REVOCATION_POLL = Duration.seconds(1);

const endNow = Effect.fn("SetupGrants.endNow")(function* (grantId: string) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const [row] = yield* sql<Pick<GrantRow, "revoked_at_ms" | "expires_at_ms">>`SELECT
      revoked_at_ms, expires_at_ms FROM factory_setup_grants WHERE grant_id = ${grantId}`;
  return endOf(row, now);
});

/** Waits until the grant is revoked or expires. */
const awaitEnd = Effect.fn("SetupGrants.awaitEnd")(function* (use: StartedUse) {
  const now = yield* Clock.currentTimeMillis;
  const expiry = Effect.sleep(Math.max(0, use.expiresAtMs - now)).pipe(
    Effect.as<GrantEnd>("expired"),
  );
  const revocation = Effect.gen(function* () {
    while (true) {
      const end = yield* endNow(use.grantId).pipe(Effect.orElseSucceed(() => null));
      if (end !== null) return end;
      yield* Effect.sleep(REVOCATION_POLL);
    }
  });
  return yield* Effect.race(expiry, revocation);
});

/** Runs `write` only while the grant is in force, and never stops it halfway. */
export type GuardWrite = <A, E, R>(
  write: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | SetupGrantEnded | SqlError.SqlError, R | SqlClient.SqlClient>;

/**
 * Runs a started use's action while its grant is in force. Every write goes through `guardWrite`,
 * which rechecks the grant first; the action is stopped when the grant is revoked or expires; and
 * the use is recorded with what really happened.
 */
export const runWhileInForce = Effect.fn("SetupGrants.runWhileInForce")(
  function* <A, E, R>(use: StartedUse, action: (guardWrite: GuardWrite) => Effect.Effect<A, E, R>) {
    const saved = yield* Ref.make(false);
    const guardWrite: GuardWrite = (write) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const end = yield* endNow(use.grantId);
          if (end !== null) return yield* ended(end, false);
          const result = yield* write;
          yield* Ref.set(saved, true);
          return result;
        }),
      );
    const outcome = yield* Effect.race(
      action(guardWrite).pipe(
        Effect.exit,
        Effect.map((exit) => ({ _tag: "finished" as const, exit })),
      ),
      awaitEnd(use).pipe(Effect.map((reason) => ({ _tag: "ended" as const, reason }))),
    );
    const record = (result: string) => finish(use.useId, result).pipe(Effect.ignore({ log: true }));
    if (outcome._tag === "ended") {
      const landed = yield* Ref.get(saved);
      yield* record(landed ? "done" : `stopped: grant ${outcome.reason}`);
      return yield* ended(outcome.reason, landed);
    }
    const { exit } = outcome;
    if (Exit.isSuccess(exit)) {
      yield* record("done");
      return exit.value;
    }
    const stop = exit.cause.reasons.flatMap((reason) =>
      reason._tag === "Fail" && isEnded(reason.error) ? [reason.error] : [],
    )[0];
    yield* record(stop ? `stopped: grant ${stop.reason}` : "failed");
    return yield* exit;
  },
  (effect, use) =>
    effect.pipe(Effect.onInterrupt(() => finish(use.useId, "interrupted").pipe(Effect.ignore))),
);
