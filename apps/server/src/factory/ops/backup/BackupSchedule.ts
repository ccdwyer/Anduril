// oxlint-disable effecttsgo/node-builtin-import -- The server owns a small atomic settings file and starts an isolated copy process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { BackupStatus, type BackupCommand } from "@t3tools/contracts/computerSetup";
import * as Clock from "effect/Clock";
import * as Schedule from "effect/Schedule";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "node:crypto";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../../../config.ts";
import { storagePath } from "./StoragePath.ts";
import {
  type Preferences,
  loadSettings,
  settingsFile,
  cleanStage,
  latestBackup,
  lockBackup,
  savePrivate,
} from "./BackupStorage.ts";

const messages = {
  busy: "Another backup is running. Wait for it to finish, then try again.",
  changed: "Files kept changing. Wait for changes to finish, then try again.",
  space: "Free space on the server, then try again.",
  proof: "A build proof file is missing or damaged. Check the server’s proof files and try again.",
  failed:
    "Check free space, folder permissions and missing chat files on the server, then try again.",
  interrupted: "The backup stopped before it finished. Try again.",
};
const defaults: Preferences = {
  daily: false,
  keep: 7,
  dismissed: false,
  running: false,
  attempted: 0,
  failure: null,
  notify: false,
};
export function readPreferences(base: string) {
  const stat = NodeFS.statSync(settingsFile(base), { throwIfNoEntry: false });
  if (!stat) return defaults;
  try {
    return loadSettings(base);
  } catch {
    return {
      ...defaults,
      corrupt: true,
      failure: { message: messages.interrupted, at: stat.mtimeMs },
    };
  }
}

export function workerResult(stdout: string) {
  const token =
    stdout
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .at(-1) ?? "";
  return token === "ok" || token === "saved" || Object.hasOwn(messages, token) ? token : "failed";
}

export const due = (state: Preferences, now: number) =>
  state.daily && !state.running && now - state.attempted >= 86_400_000;

export const makeBackupSchedule = Effect.fn("BackupSchedule.make")(function* () {
  const { baseDir: base, stateDir } = yield* ServerConfig;
  const executable = yield* HostProcess.ExecutablePath;
  const { SystemRoot, TEMP, TMP, TMPDIR, PATH } = yield* HostProcess.Environment;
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
              env: { SystemRoot, TEMP, TMP, TMPDIR, PATH, ELECTRON_RUN_AS_NODE: "1" },
              windowsHide: true,
              signal,
              encoding: "utf8",
              maxBuffer: 1024 * 1024,
              timeout: 7_200_000,
              killSignal: "SIGKILL",
            },
            (error, stdout) =>
              resolve(
                error
                  ? error.signal || error.killed
                    ? "interrupted"
                    : "failed"
                  : workerResult(stdout),
              ),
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
  const windows = yield* HostProcess.isWindows;
  let active = false;
  let waiting = false;
  let busyUntil = 0;
  const save = (state: Preferences) => {
    const file = settingsFile(base);
    if ("corrupt" in state) NodeFS.renameSync(file, file + ".invalid-" + NodeCrypto.randomUUID());
    savePrivate(file, state);
  };
  const settle = (now: number, outcome?: string, previous = 0, forced = false) => {
    let result = "interrupted";
    const lock = lockBackup(base);
    if (!lock && !outcome) return;
    try {
      if (lock) cleanStage(base);
      result =
        outcome ??
        ((latestBackup(base, windows).latest?.at ?? 0) >= readPreferences(base).attempted
          ? "ok"
          : "interrupted");
    } catch {
      result = "interrupted";
    } finally {
      lock?.close();
      const state = readPreferences(base);
      if (!("corrupt" in state)) {
        if (result === "busy") {
          busyUntil = now + 15_000;
          save({ ...state, running: false, attempted: previous });
        } else {
          const ok = result === "ok" || result === "saved";
          const message = messages[result as keyof typeof messages] ?? messages.failed;
          const notice = [
            result === "saved" && "Backup saved. Older copies could not be removed.",
            forced &&
              "Build checks were still running after six hours, so the backup started anyway.",
          ]
            .filter(Boolean)
            .join(" ");
          save({
            ...state,
            running: false,
            notice,
            failure: ok ? null : { message, at: now },
            notify: !ok,
          });
        }
      }
    }
  };
  const run = Effect.fn("BackupSchedule.run")(
    function* (state: Preferences, forced: boolean) {
      const result = yield* launch(state.keep).pipe(
        Effect.catchCause(() => Effect.succeed("interrupted")),
      );
      settle(yield* Clock.currentTimeMillis, result, state.attempted, forced);
    },
    Effect.ensuring(
      Effect.sync(() => {
        active = false;
      }),
    ),
  );
  const start = Effect.fn("BackupSchedule.start")(function* (
    now: number,
    automatic: boolean,
    forced = false,
  ) {
    const state = readPreferences(base);
    if (active || state.running) {
      if (!automatic) busyUntil = now + 15_000;
      return;
    }
    if (automatic && !due(state, now)) return;
    busyUntil = 0;
    save({ ...state, attempted: now, running: true });
    active = true;
    waiting = false;
    yield* run(state, forced).pipe(Effect.forkIn(scope));
  });
  const tick = Effect.gen(function* () {
    if (!enabled || active) return;
    const state = readPreferences(base);
    const now = yield* Clock.currentTimeMillis;
    if (
      state.running ||
      ("corrupt" in state && NodeFS.existsSync(storagePath(base, ".backup-stage")))
    ) {
      settle(now);
      return;
    }
    if (!due(state, now)) return;
    const busy =
      yield* sql`SELECT 1 WHERE EXISTS(SELECT 1 FROM factory_candidate_jobs WHERE status IN ('pending','running'))
      OR EXISTS(SELECT 1 FROM factory_project_checks WHERE status IN ('pending','running'))`;
    waiting = busy.length > 0 && now - state.attempted < 30 * 3_600_000;
    if (!waiting) yield* start(now, true, busy.length > 0);
  });
  yield* tick.pipe(
    Effect.catchCause(() => Effect.logWarning("Could not check the daily backup.")),
    Effect.repeat({ schedule: Schedule.spaced("1 minute") }),
    Effect.forkScoped,
  );
  return Effect.fn("BackupSchedule.command")(function* (command: BackupCommand) {
    if (!enabled) return null;
    const now = yield* Clock.currentTimeMillis;
    if (command.action === "start") yield* start(now, false);
    let state = readPreferences(base);
    if (command.action === "alert") {
      if (!state.notify || !state.failure) return null;
      save({ ...state, notify: false });
      return state.failure;
    }
    if (command.action === "keep") state = { ...state, keep: command.count };
    if (command.action === "daily") {
      state = { ...state, daily: command.enabled, attempted: state.attempted || now - 86_400_000 };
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
      notice: now < busyUntil ? messages.busy : state.notice,
      ...latestBackup(base, windows),
    } satisfies BackupStatus;
  });
});
