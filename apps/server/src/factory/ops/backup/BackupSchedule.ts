// oxlint-disable effecttsgo/node-builtin-import -- The server owns a small atomic settings file and starts an isolated copy process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { BackupStatus, type BackupCommand } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Schedule from "effect/Schedule";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../../../config.ts";
import { storagePath } from "./StoragePath.ts";
import { cleanStage, latestBackup, lockBackup, savePrivate } from "./BackupStorage.ts";

const Preferences = Schema.Struct({
  daily: Schema.Boolean,
  dismissed: Schema.Boolean,
  keep: BackupStatus.fields.keep,
  attempted: Schema.Number,
  running: Schema.Boolean,
  failure: BackupStatus.fields.failure,
  notify: Schema.Boolean,
});
type Preferences = typeof Preferences.Type;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Preferences));
const messages = {
  busy: "Another backup is running. Wait for it to finish, then try again.",
  changed: "Files kept changing. Wait for changes to finish, then try again.",
  space: "Free space on the server, then try again.",
  proof: "A build proof file is missing or damaged. Check the server’s proof files and try again.",
  failed:
    "Check free space, folder permissions and missing chat files on the server, then try again.",
  interrupted: "The backup stopped before it finished. Try again.",
};
export function readPreferences(base: string): Preferences {
  const file = storagePath(base, ".backup-settings.json");
  return NodeFS.existsSync(file)
    ? decode(NodeFS.readFileSync(file, "utf8"))
    : {
        daily: false,
        keep: 7,
        dismissed: false,
        running: false,
        attempted: 0,
        failure: null,
        notify: false,
      };
}

export const due = (state: Preferences, now: number) =>
  state.daily && !state.running && now - state.attempted >= 86_400_000;

export const makeBackupSchedule = Effect.fn("BackupSchedule.make")(function* () {
  const { baseDir: base, stateDir } = yield* ServerConfig;
  const executable = yield* HostProcess.ExecutablePath;
  const standalone = yield* HostProcess.IsExecutable;
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../../../bin.ts" : "./bin.mjs", import.meta.url),
  );
  const enabled = NodePath.resolve(stateDir) === NodePath.resolve(base, "userdata");
  const launch = (keep: number) =>
    Effect.promise<string>(
      (signal) =>
        new Promise((resolve) => {
          NodeChildProcess.execFile(
            executable,
            [...(standalone ? [] : [entry]), "__factory-backup", base, String(keep)],
            {
              env: { ELECTRON_RUN_AS_NODE: "1" },
              windowsHide: true,
              signal,
              encoding: "utf8",
              maxBuffer: 8192,
            },
            (error, stdout) => resolve(error ? "failed" : stdout.trim()),
          );
        }),
    );
  return yield* backupSchedule(base, enabled, launch);
});

export const backupSchedule = Effect.fn("BackupSchedule.create")(function* (
  base: string,
  enabled: boolean,
  launch: (keep: number) => Effect.Effect<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  let active = false;
  let waiting = false;
  const save = (state: Preferences) =>
    savePrivate(storagePath(base, ".backup-settings.json"), state);
  const finish = (result: string, now: number) => {
    const state = readPreferences(base);
    const message = Object.hasOwn(messages, result)
      ? messages[result as keyof typeof messages]
      : messages.failed;
    save({
      ...state,
      running: false,
      failure: result === "ok" ? null : { message, at: now },
      notify: result !== "ok",
    });
  };
  const run = Effect.fn("BackupSchedule.run")(
    function* (keep: number) {
      const result = yield* launch(keep);
      finish(result, yield* Clock.currentTimeMillis);
    },
    Effect.ensuring(
      Effect.sync(() => {
        active = false;
      }),
    ),
  );
  const start = Effect.fn("BackupSchedule.start")(function* (now: number, automatic: boolean) {
    const state = readPreferences(base);
    if (active || state.running || (automatic && !due(state, now))) return;
    save({ ...state, attempted: now, running: true });
    active = true;
    waiting = false;
    yield* run(state.keep).pipe(Effect.forkIn(scope));
  });
  const tick = Effect.gen(function* () {
    if (!enabled || active) return;
    const state = readPreferences(base);
    const now = yield* Clock.currentTimeMillis;
    if (state.running && !active) {
      const lock = lockBackup(base);
      if (!lock) return;
      try {
        cleanStage(base);
        finish((latestBackup(base).latest?.at ?? 0) >= state.attempted ? "ok" : "interrupted", now);
      } finally {
        lock.close();
      }
      return;
    }
    if (!due(state, now)) return;
    const busy =
      yield* sql`SELECT 1 WHERE EXISTS(SELECT 1 FROM factory_candidate_jobs WHERE status IN ('pending','running'))
      OR EXISTS(SELECT 1 FROM factory_project_checks WHERE status IN ('pending','running'))`;
    waiting = busy.length > 0;
    if (!waiting) yield* start(now, true);
  });
  yield* tick.pipe(
    Effect.catchCause(() => Effect.logWarning("Could not check the daily backup.")),
    Effect.repeat({ schedule: Schedule.spaced("1 minute") }),
    Effect.forkScoped,
  );
  return Effect.fn("BackupSchedule.command")(function* (command: BackupCommand) {
    if (!enabled) return null;
    if (command.action === "start") yield* start(yield* Clock.currentTimeMillis, false);
    let state = readPreferences(base);
    if (command.action === "alert") {
      if (!state.notify || !state.failure) return null;
      save({ ...state, notify: false });
      return state.failure;
    }
    if (command.action === "keep") state = { ...state, keep: command.count };
    if (command.action === "daily") {
      state = { ...state, daily: command.enabled };
      if (!state.daily) waiting = false;
    }
    if (command.action === "dismiss") state = { ...state, dismissed: true };
    if (command.action !== "status" && command.action !== "start") save(state);
    const { daily, dismissed, keep, running, failure } = state;
    return {
      daily,
      dismissed,
      keep,
      running,
      failure,
      waiting,
      ...latestBackup(base),
    } satisfies BackupStatus;
  });
});
