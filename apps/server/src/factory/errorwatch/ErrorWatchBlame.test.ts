// oxlint-disable effecttsgo/node-builtin-import -- Builds a disposable local git repository as the release history fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { SENTRY_PLUGIN_NAME } from "../plugins/intake/sentry/SentryPlugin.ts";
import { ErrorWatchBlame, layer as blameLayer } from "./ErrorWatchBlame.ts";
import { ErrorWatchRecorder, layer as recorderLayer } from "./ErrorWatchRecorder.ts";

const PROJECT = ProjectId.make("project-error-watch");

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@local",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@local",
      },
    },
  ).trim();

const makeRepo = () => {
  const path = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "error-watch-repo-"));
  git(path, ["init", "-q", "-b", "main"]);
  const commit = (file: string, message: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(path, file)), { recursive: true });
    NodeFS.appendFileSync(NodePath.join(path, file), `${message}\n`);
    git(path, ["add", "-A"]);
    git(path, ["commit", "-q", "-m", message]);
    return git(path, ["rev-parse", "HEAD"]);
  };
  return { path, commit, cleanup: () => NodeFS.rmSync(path, { recursive: true, force: true }) };
};

type Repo = ReturnType<typeof makeRepo>;

const testLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.mergeAll(
    sqlite,
    ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite)),
    recorderLayer.pipe(Layer.provide(sqlite)),
    blameLayer.pipe(Layer.provide(sqlite)),
  );
};

const setup = Effect.gen(function* () {
  yield* runFactoryMigrations();
  yield* runFactoryExecutionMigrations();
});

/** Records a squash-merged Factory change through Delivery's own ledger API. */
const land = (
  repo: Repo,
  input: { readonly id: string; readonly sha: string; readonly pr: number; readonly owner: string },
) =>
  Effect.gen(function* () {
    const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
    yield* ledger.createCorrelation({
      correlationId: input.id,
      projectId: PROJECT,
      requestId: `req-${input.id}`,
      pmActorId: input.owner,
    });
    yield* ledger.updateCorrelation(input.id, {
      prNumber: input.pr,
      prUrl: `https://git.example/org/app/pull/${input.pr}`,
      mergeCommitSha: input.sha,
      mergeMethod: "squash",
      landedBaseSha: git(repo.path, ["rev-parse", `${input.sha}^`]),
      repo: "org/app",
      repoPath: repo.path,
      baseBranch: "main",
      status: "merged",
    });
  });

const sentryEvent = (input: {
  readonly eventId: string;
  readonly issueId: string;
  readonly release: string;
  readonly frames?: ReadonlyArray<string>;
  readonly at?: string;
  readonly undated?: boolean;
}) => ({
  action: "triggered",
  data: {
    event: {
      event_id: input.eventId,
      issue_id: input.issueId,
      ...(input.undated ? {} : { datetime: input.at ?? "2026-12-10T09:00:00.000Z" }),
      release: input.release,
      exception: {
        values: [
          {
            stacktrace: {
              frames: [...(input.frames ?? [])].reverse().map((filename) => ({
                filename,
                in_app: true,
              })),
            },
          },
        ],
      },
    },
  },
});

const deliver = (payload: unknown, receivedAt = "2026-12-10T09:00:00.000Z") =>
  Effect.gen(function* () {
    const recorder = yield* ErrorWatchRecorder;
    return yield* recorder.observeDelivery({
      projectId: PROJECT,
      pluginName: SENTRY_PLUGIN_NAME,
      rawBody: new TextEncoder().encode(JSON.stringify(payload)),
      receivedAtMs: Date.parse(receivedAt),
    });
  });

const blame = Effect.gen(function* () {
  const service = yield* ErrorWatchBlame;
  return yield* service.blamePending(PROJECT);
});

const links = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    incident_key: string;
    release: string;
    blame_status: string;
    blame_reason: string | null;
    correlation_id: string | null;
    merge_commit_sha: string | null;
    owner_actor_id: string | null;
    confidence_json: string | null;
  }>`SELECT incident_key, release, blame_status, blame_reason, correlation_id, merge_commit_sha,
       owner_actor_id, confidence_json
     FROM factory_error_watch_links ORDER BY first_seen_at_ms, incident_key`;
  return rows.map((row) => ({
    ...row,
    confidence:
      row.confidence_json === null
        ? null
        : (JSON.parse(row.confidence_json) as {
            readonly level: string;
            readonly inputs: ReadonlyArray<{ readonly name: string; readonly value: unknown }>;
          }),
  }));
});

// A release token needs a hex letter (digit-only tokens read as versions), so extend past 7 if needed.
const short = (sha: string) => {
  let length = 7;
  while (length < sha.length && !/[a-f]/.test(sha.slice(0, length))) length += 1;
  return sha.slice(0, length);
};

const withRepo = <A, E, R>(body: (repo: Repo) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(Effect.sync(makeRepo), body, (repo) => Effect.sync(repo.cleanup));

describe("ErrorWatchBlame release to landed change", () => {
  it.effect("a known regression links once to the correct release and its landed change", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        yield* setup;
        const base = repo.commit("README.md", "base");
        const change = repo.commit("src/checkout/submitOrder.ts", "factory change A");
        yield* land(repo, { id: "corr-a", sha: change, pr: 11, owner: "pm-alice" });

        // An unrelated error from the earlier release bounds the range of the new one.
        yield* deliver(
          sentryEvent({
            eventId: "old-1",
            issueId: "7000",
            release: `web@${short(base)}`,
            at: "2026-12-09T09:00:00.000Z",
          }),
        );
        const regression = sentryEvent({
          eventId: "evt-1",
          issueId: "9001001",
          release: `web@${short(change)}`,
          frames: ["src/checkout/submitOrder.ts", "src/app/main.tsx"],
        });
        yield* deliver(regression);
        yield* blame;
        yield* deliver(regression);
        // A later event of the same error in the same release adds to the link, never a second link.
        yield* deliver(
          sentryEvent({
            eventId: "evt-2",
            issueId: "9001001",
            release: `web@${short(change)}`,
            frames: ["src/checkout/submitOrder.ts"],
          }),
        );
        yield* blame;

        const rows = (yield* links).filter((row) => row.incident_key === "9001001");
        assert.strictEqual(rows.length, 1);
        const [row] = rows;
        assert.deepStrictEqual(
          [row?.blame_status, row?.correlation_id, row?.merge_commit_sha, row?.owner_actor_id],
          ["assigned", "corr-a", change, "pm-alice"],
        );
        assert.strictEqual(row?.confidence?.level, "high");
        assert.deepStrictEqual(
          Object.fromEntries(
            (row?.confidence?.inputs ?? []).map((input) => [input.name, input.value]),
          ),
          {
            release_commit: change,
            range_base: `release web@${short(base)} at ${base}`,
            factory_changes_in_release: ["corr-a (PR #11)"],
            other_commits_in_release: 0,
            stack_frames_in_changed_files: ["src/checkout/submitOrder.ts"],
          },
        );
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("two landed changes in one release leave blame unassigned and name both", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        yield* setup;
        const base = repo.commit("README.md", "base");
        const a = repo.commit("src/checkout/submitOrder.ts", "factory change A");
        const b = repo.commit("src/cart/subtotal.ts", "factory change B");
        yield* land(repo, { id: "corr-a", sha: a, pr: 11, owner: "pm-alice" });
        yield* land(repo, { id: "corr-b", sha: b, pr: 12, owner: "pm-bob" });
        yield* deliver(
          sentryEvent({
            eventId: "old-1",
            issueId: "7000",
            release: `web@${short(base)}`,
            at: "2026-12-09T09:00:00.000Z",
          }),
        );
        yield* deliver(
          sentryEvent({
            eventId: "evt-1",
            issueId: "9001001",
            release: `web@${short(b)}`,
            frames: ["src/checkout/submitOrder.ts", "src/cart/subtotal.ts"],
          }),
        );
        yield* blame;

        const row = (yield* links).find((link) => link.incident_key === "9001001");
        assert.strictEqual(row?.blame_status, "unassigned");
        assert.strictEqual(row?.correlation_id, null);
        assert.strictEqual(row?.owner_actor_id, null);
        assert.strictEqual(
          row?.blame_reason,
          `2 Factory changes landed in release web@${short(b)}: corr-a (PR #11), corr-b (PR #12). Blame needs exactly one.`,
        );
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("a release that names no commit stays unassigned and says why", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        yield* setup;
        repo.commit("README.md", "base");
        const change = repo.commit("src/checkout/submitOrder.ts", "factory change A");
        yield* land(repo, { id: "corr-a", sha: change, pr: 11, owner: "pm-alice" });
        yield* deliver(sentryEvent({ eventId: "evt-1", issueId: "9001001", release: "2.8.0" }));
        yield* blame;
        const [row] = yield* links;
        assert.deepStrictEqual(
          [row?.blame_status, row?.blame_reason],
          [
            "unassigned",
            "Release 2.8.0 does not name a commit, so it cannot be matched to a landed change.",
          ],
        );
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("one landed change among other commits needs a stack frame in its files", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        yield* setup;
        const base = repo.commit("README.md", "base");
        const change = repo.commit("src/checkout/submitOrder.ts", "factory change A");
        const human = repo.commit("src/profile/avatar.ts", "a person's commit");
        yield* land(repo, { id: "corr-a", sha: change, pr: 11, owner: "pm-alice" });
        yield* deliver(
          sentryEvent({
            eventId: "old-1",
            issueId: "7000",
            release: `web@${short(base)}`,
            at: "2026-12-09T09:00:00.000Z",
          }),
        );
        yield* deliver(
          sentryEvent({
            eventId: "evt-1",
            issueId: "1",
            release: `web@${short(human)}`,
            frames: ["src/profile/avatar.ts"],
          }),
        );
        yield* deliver(
          sentryEvent({
            eventId: "evt-2",
            issueId: "2",
            release: `web@${short(human)}`,
            frames: ["src/checkout/submitOrder.ts"],
          }),
        );
        yield* blame;

        const rows = yield* links;
        const unmatched = rows.find((row) => row.incident_key === "1");
        assert.deepStrictEqual(
          [unmatched?.blame_status, unmatched?.blame_reason],
          [
            "unassigned",
            `Release web@${short(human)} has 1 Factory change (corr-a (PR #11)) and 1 other commit, and no stack frame is in a file that change touched.`,
          ],
        );
        const matched = rows.find((row) => row.incident_key === "2");
        assert.deepStrictEqual(
          [matched?.blame_status, matched?.correlation_id, matched?.confidence?.level],
          ["assigned", "corr-a", "medium"],
        );
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("an error already seen in an earlier release is not blamed on the new one", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        yield* setup;
        const base = repo.commit("README.md", "base");
        const change = repo.commit("src/checkout/submitOrder.ts", "factory change A");
        yield* land(repo, { id: "corr-a", sha: change, pr: 11, owner: "pm-alice" });
        yield* deliver(
          sentryEvent({
            eventId: "evt-0",
            issueId: "9001001",
            release: `web@${short(base)}`,
            at: "2026-12-09T09:00:00.000Z",
          }),
        );
        yield* deliver(
          sentryEvent({
            eventId: "evt-1",
            issueId: "9001001",
            release: `web@${short(change)}`,
            frames: ["src/checkout/submitOrder.ts"],
          }),
        );
        yield* blame;
        const row = (yield* links).find((link) => link.release === `web@${short(change)}`);
        assert.deepStrictEqual(
          [row?.blame_status, row?.blame_reason],
          [
            "unassigned",
            `This error was already seen in release web@${short(base)}, before release web@${short(change)}.`,
          ],
        );
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect("an undated sighting in another release is never compared by its delivery time", () =>
    withRepo((repo) =>
      Effect.gen(function* () {
        yield* setup;
        const base = repo.commit("README.md", "base");
        const change = repo.commit("src/checkout/submitOrder.ts", "factory change A");
        yield* land(repo, { id: "corr-a", sha: change, pr: 11, owner: "pm-alice" });
        yield* deliver(
          sentryEvent({
            eventId: "evt-1",
            issueId: "9001001",
            release: `web@${short(change)}`,
            frames: ["src/checkout/submitOrder.ts"],
          }),
        );
        // The older release's event has no vendor time and arrives an hour later: it may well
        // have happened first, so it must not read as a later sighting.
        yield* deliver(
          sentryEvent({
            eventId: "evt-0",
            issueId: "9001001",
            release: `web@${short(base)}`,
            undated: true,
          }),
          "2026-12-10T10:00:00.000Z",
        );
        yield* blame;
        const row = (yield* links).find((link) => link.release === `web@${short(change)}`);
        assert.deepStrictEqual(
          [row?.blame_status, row?.correlation_id, row?.blame_reason],
          [
            "unassigned",
            null,
            `Release web@${short(base)} has error events without a vendor time, so whether this error was seen before release web@${short(change)} cannot be told.`,
          ],
        );
      }),
    ).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "with no earlier release known, the change at the release commit is medium at most",
    () =>
      withRepo((repo) =>
        Effect.gen(function* () {
          yield* setup;
          repo.commit("README.md", "base");
          const change = repo.commit("src/checkout/submitOrder.ts", "factory change A");
          yield* land(repo, { id: "corr-a", sha: change, pr: 11, owner: "pm-alice" });
          yield* deliver(
            sentryEvent({
              eventId: "evt-1",
              issueId: "9001001",
              release: `web@${short(change)}`,
              frames: ["src/checkout/submitOrder.ts"],
            }),
          );
          yield* blame;
          const [row] = yield* links;
          assert.deepStrictEqual(
            [row?.blame_status, row?.correlation_id, row?.confidence?.level],
            ["assigned", "corr-a", "medium"],
          );
          assert.strictEqual(
            row?.confidence?.inputs.find((input) => input.name === "range_base")?.value,
            `assumed: no earlier release is known, so only the change at the release commit (base ${git(repo.path, ["rev-parse", `${change}^`])})`,
          );
        }),
      ).pipe(Effect.provide(testLayer())),
  );
});
