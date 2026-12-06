// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off - A host-side trial driver; plain Node keeps it small.
/**
 * B1-20: runs R4/R5 fixtures as unscored live trials, one guarded pilot home and server per trial,
 * and writes TrialRecords whose command keys are per-trial ordinals. Usage: `run <out> <harness>
 * <model> <ids|R4|R5|all> [--concurrency N] [--base-port P] [--display]`, `hashes`, `report <out>`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { FactoryEvent } from "@t3tools/contracts";

import { type DisplayRecord, type DisplaySession, openDisplay } from "./display.ts";
import {
  checkEditFile,
  type FileChangeEvidence,
  fileChangeEvidence,
  LONG_EDIT_FILE,
  type QualificationFixture,
  type QualificationHarness,
  qualificationFixtures,
  WORKLOAD_FILES,
} from "./fixtures.ts";
import { analyzeTrial, renderReport, type SteeringChecks, type TrialRecord } from "./report.ts";

const REPO = NodePath.resolve(import.meta.dirname, "../../../..");
const PILOT = NodePath.join(REPO, "docs/factory/b1/pilot/pilot.sh");

/** Stable JSON: object keys sorted at every level. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).toSorted(([a], [b]) => a.localeCompare(b)))
      : inner,
  );

interface FileChangePaths {
  readonly fileName?: unknown;
  readonly changes?: ReadonlyArray<{ readonly path?: unknown; readonly oldPath?: unknown }>;
}

/** Sol B7 S1: Codex names a multi-file change after its first path, so every path counts. */
export const touchesEditFile = (change: FileChangePaths) => {
  const name = LONG_EDIT_FILE.split("/").at(-1);
  return [
    change.fileName,
    ...(change.changes ?? []).flatMap((each) => [each.path, each.oldPath]),
  ].some((path) => typeof path === "string" && path.split("/").at(-1) === name);
};

/**
 * The hash recorded in the register: the resolved fixture, every workload file it adds, and the
 * script that makes the base workload (its `scripts/build.mjs` runs every quiet build).
 */
export const fixtureHash = (fixture: QualificationFixture) =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        fixture,
        workloadFiles: WORKLOAD_FILES,
        baseWorkload: NodeFS.readFileSync(
          NodePath.join(REPO, "docs/factory/b1/pilot/make-workload.sh"),
          "utf8",
        ),
      }),
    )
    .digest("hex");

const pilot = (script: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("bash", ["-c", `source "${PILOT}" && ${script}`, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

const pilotAsync = (script: string, args: ReadonlyArray<string>, input?: string) =>
  new Promise<{ readonly code: number | null; readonly stdout: string }>((resolve) => {
    const child = NodeChildProcess.spawn(
      "bash",
      ["-c", `source "${PILOT}" && ${script}`, ...args],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("exit", (code) => resolve({ code, stdout }));
    child.stdin.end(input ?? "");
  });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

/** The last upstream event sequence in this home, or 0. */
function headSequence(home: string): number {
  const db = openDb(home);
  try {
    return (
      db.prepare("SELECT COALESCE(MAX(sequence), 0) AS head FROM orchestration_events").get() as {
        head: number;
      }
    ).head;
  } finally {
    db.close();
  }
}

/** Whether steering's unheld-Send scan has seeded its cursor in this home. */
function hasScanCursor(home: string): boolean {
  const db = openDb(home);
  try {
    return (
      db.prepare("SELECT 1 FROM factory_steering_unheld_scan WHERE id = 1").get() !== undefined
    );
  } catch {
    // No steering tables, or not migrated yet.
    return false;
  } finally {
    db.close();
  }
}

/**
 * Fable 16:53, 17:17 and 17:24 UTC: what steering's detection found in this home. The trial's own
 * upstream event range, (setupThrough, last], unheld Sends, agent messages with no allowed send on
 * record, and detection gaps by their exact sequence range. Null when the server has no
 * unheld-Send scan.
 */
function readSteeringChecks(
  home: string,
  trial: { readonly setupThrough: number; readonly last: number },
): SteeringChecks | null {
  const db = openDb(home);
  try {
    const has = (table: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
      undefined;
    if (!has("factory_steering_unheld_scan") || !has("factory_steering_agent_sends")) return null;
    const { setupThrough, last } = trial;
    const scan = db
      .prepare("SELECT scanned_through AS through FROM factory_steering_unheld_scan WHERE id = 1")
      .get() as { through: number } | undefined;
    const unheldSends = db
      .prepare(
        "SELECT request_id AS requestId, sequence FROM factory_steering_unheld_sends ORDER BY sequence",
      )
      .all() as Array<{ requestId: string; sequence: number }>;
    // FactoryAgentSendGate.unrecordedAgentMessages' query for a one-request pilot home. As in
    // d062f9ba88, a root thread's launch prompt (message id = thread id, and that thread is the
    // request id of an attempt) is not a send into a request.
    const unrecorded = db
      .prepare(
        `SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages m
         WHERE m.role = 'user'
           AND json_extract(m.payload_json, '$.createdBy') = 'agent'
           AND json_extract(m.payload_json, '$.creationSource') = 'mcp'
           AND NOT EXISTS (
             SELECT 1 FROM factory_steering_agent_sends s
             WHERE s.message_id = m.message_id AND s.outcome = 'allowed'
           )
           AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
           AND m.message_id NOT LIKE 'message:delegated-task:%'
           AND NOT (
             m.message_id = m.thread_id
             AND EXISTS (SELECT 1 FROM factory_attempts a WHERE a.request_id = m.thread_id)
           )`,
      )
      .get() as { count: number };
    const gaps = db
      .prepare(
        "SELECT cause, request_id AS requestId, after_sequence AS afterSequence, through_sequence AS throughSequence FROM factory_steering_unheld_gaps ORDER BY gap_id",
      )
      .all() as Array<{
      cause: string;
      requestId: string | null;
      afterSequence: number;
      throughSequence: number;
    }>;
    return {
      trialSequences: last <= setupThrough ? null : { first: setupThrough + 1, last },
      scannedThrough: scan?.through ?? null,
      scanCovered: scan !== undefined && scan.through >= last,
      unheldSends,
      unrecordedAgentMessages: unrecorded.count,
      gaps,
    };
  } finally {
    db.close();
  }
}

/** The workload for this fixture: its scripts and package scripts, committed. */
function prepareWorkload(workload: string, fixture: QualificationFixture) {
  for (const [path, body] of Object.entries(WORKLOAD_FILES)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(workload, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(workload, path), body);
  }
  const manifestPath = NodePath.join(workload, "package.json");
  const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
    scripts: Record<string, string>;
  };
  manifest.scripts = { ...manifest.scripts, ...fixture.packageScripts };
  NodeFS.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-C",
        workload,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );
  git("add", "-A");
  git("commit", "-q", "-m", `Qualification fixture ${fixture.id}`);
}

/** Launch settings as recorded with each run; configured MCP server names never leave the home. */
function harnessSettings(home: string, harness: TrialRecord["harness"]): string {
  const settings = JSON.parse(
    NodeFS.readFileSync(NodePath.join(home, "userdata/settings.json"), "utf8"),
  ) as { providerInstances: Record<string, { config: { launchArgs: string } }> };
  const launchArgs = settings.providerInstances[harness]?.config.launchArgs ?? "";
  if (harness === "claudeAgent") {
    const claude = NodeFS.readFileSync(NodePath.join(home, "claude-nohooks.json"), "utf8").trim();
    return `${launchArgs.replace(home, "<home>")} ${claude}`;
  }
  let servers = 0;
  const redacted = launchArgs.replace(/mcp_servers\.[^.\s]+\.enabled=false/g, () => {
    servers += 1;
    return "mcp_servers.<redacted>.enabled=false";
  });
  return `${redacted} (${servers} MCP servers off)`;
}

const openDb = (home: string) =>
  new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata/statev2.sqlite"), { readOnly: true });

async function runTrial(
  fixture: QualificationFixture,
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  display: boolean,
): Promise<void> {
  const home = pilot("pilot_setup").trim().split("\n").at(-1)!;
  console.log(`${fixture.id}: home ${home}, port ${port}`);
  const server = NodeChildProcess.spawn(
    "bash",
    ["-c", `source "${PILOT}" && pilot_serve "$0" "$1"`, home, String(port)],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  // R3: the panel, opened in a browser once the request registers, closed when the thread ends.
  let session: Promise<DisplaySession> | null = null;
  try {
    prepareWorkload(NodePath.join(home, "workload"), fixture);
    // `project add` works without a server, so readiness is the server's port accepting.
    let ready = false;
    for (let tries = 0; tries < 120 && !ready; tries += 1) {
      ready = await listening(port);
      if (!ready) await sleep(500);
    }
    if (!ready) throw new Error(`${fixture.id}: the server never listened on ${port}`);
    // The guard can race the server's own files here too, so `project add` gets three tries.
    let added = { code: null as number | null };
    for (let tries = 1; tries <= 3 && added.code !== 0; tries += 1) {
      if (tries > 1) await sleep(1_000);
      added = await pilotAsync(
        'pilot_t3 "$0" project add "$0/workload" --title "Qualification fixture"',
        [home],
      );
    }
    if (added.code !== 0) throw new Error(`${fixture.id}: project add exited ${added.code}`);
    // A pairing link made for this test inside the pilot home (Fable 16:59); never logged.
    const origin = `http://127.0.0.1:${port}`;
    // A pairing setup failure is a display failure; the R4/R5 trial still runs and is exported.
    let pairUrl = "";
    let displayFailure: string | undefined;
    if (display) {
      try {
        pairUrl = String(
          (
            JSON.parse(
              pilot(
                'pilot_t3 "$0" auth pairing create --base-url "$1" --label "B1 R3 display client" --json',
                home,
                origin,
              ),
            ) as { pairUrl?: unknown }
          ).pairUrl ?? "",
        );
        if (!pairUrl.startsWith(`${origin}/pair`)) throw new Error("no pairing link");
      } catch {
        displayFailure = "pairing link could not be made";
      }
    }

    // Registration time: the attempt row's first-read timestamp, polled while the thread runs. Its
    // request is the thread the panel shows.
    let registeredAt: number | null = null;
    const poll = setInterval(() => {
      if (registeredAt !== null) return;
      try {
        const db = openDb(home);
        const row = db
          .prepare(
            "SELECT request_id AS requestId, updated_at AS at FROM factory_attempts ORDER BY updated_at LIMIT 1",
          )
          .get() as { requestId: string; at: number } | undefined;
        db.close();
        if (row === undefined) return;
        registeredAt = row.at;
        if (display && displayFailure === undefined) {
          const opening = openDisplay({ home, origin, pairUrl, threadId: row.requestId });
          // Handled where it is awaited; this only keeps an early failure from crashing the run.
          opening.catch(() => undefined);
          session = opening;
        }
      } catch {
        // Not created yet.
      }
    }, 250);
    // Sol B6 S4: the scan seeds its cursor at the head when it first runs and never reads what came
    // before, so the thread starts only once the cursor exists. Without it the check is not recorded.
    let scanSeeded = false;
    for (let tries = 0; tries < 40 && !scanSeeded; tries += 1) {
      scanSeeded = hasScanCursor(home);
      if (!scanSeeded) await sleep(500);
    }
    // Sol B6 S1: setup's own events (the project, the server's start) are not the trial's.
    const setupThrough = headSequence(home);
    const started = await pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, fixture.id, harness, model],
      fixture.request,
    );
    clearInterval(poll);
    const status = (() => {
      try {
        return String((JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown");
      } catch {
        console.error(
          `${fixture.id}: thread start exited ${started.code}: ${started.stdout.trim()}`,
        );
        return `exit ${started.code}`;
      }
    })();
    // Let the attempt's closing events land; closing the panel then gives them time to paint.
    await sleep(5_000);
    let displayRecord: DisplayRecord | { readonly error: string } | undefined =
      displayFailure === undefined ? undefined : { error: displayFailure };
    if (session !== null) {
      const opened: Promise<DisplaySession> = session;
      session = null;
      // A failed session, opening or closing, is recorded; the R4/R5 trial is still exported.
      displayRecord = await opened
        .then((each) => each.close())
        .catch((cause: unknown) => ({ error: redact(String(cause), pairUrl) }));
    }

    // Fable 16:53 and 17:17: the unheld-Send scan must have read through the trial before its
    // findings count. It scans every 5 s; give it up to 20 s past the drain. The trial ends at the
    // drain, so later events are not its own (Sol B6 S1).
    const trial = { setupThrough, last: headSequence(home) };
    for (let tries = 0; tries < 40 && scanSeeded; tries += 1) {
      const checks = readSteeringChecks(home, trial);
      if (checks === null || checks.scanCovered) break;
      await sleep(500);
    }
    const steering = scanSeeded ? readSteeringChecks(home, trial) : null;

    const db = openDb(home);
    const rows = db.prepare("SELECT event_json FROM factory_events ORDER BY seq").all() as Array<{
      event_json: string;
    }>;
    // Fable 17:47 condition 3: the written file is checked before the home is removed. The hash
    // covers the file's own bytes.
    let editFile: TrialRecord["editFile"];
    let text: string | undefined;
    if (fixture.shape === "long_edit") {
      const path = NodePath.join(home, "workload", LONG_EDIT_FILE);
      // A directory or an unreadable path counts as missing; the trial is still exported (Sol S8).
      let read: { bytes: Buffer; mtimeMs: number } | undefined;
      try {
        const stat = NodeFS.statSync(path, { throwIfNoEntry: false });
        if (stat?.isFile() === true)
          read = { bytes: NodeFS.readFileSync(path), mtimeMs: stat.mtimeMs };
      } catch {
        read = undefined;
      }
      text = read?.bytes.toString("utf8");
      editFile =
        read === undefined || text === undefined
          ? { missing: true }
          : {
              ...checkEditFile(text),
              sha256: NodeCrypto.createHash("sha256").update(read.bytes).digest("hex"),
              mtimeMs: read.mtimeMs,
            };
    }
    // Condition 5: a long edit's commands are read here, keyed by the wait each opened, for their
    // length and how many of the file's lines each carries verbatim (condition 4). Never their text.
    const commands: Record<string, { length: number; carriedLines: number }> = {};
    if (fixture.shape === "long_edit") {
      const lines = (text ?? "").split("\n").filter((line) => line.trim() !== "");
      const items = db
        .prepare(
          "SELECT turn_item_id AS id, payload_json AS payload FROM orchestration_v2_projection_turn_items WHERE type = 'command_execution'",
        )
        .all() as Array<{ id: string; payload: string }>;
      for (const item of items) {
        const input = (JSON.parse(item.payload) as { input?: unknown }).input;
        if (typeof input !== "string") continue;
        commands[`item:${item.id}`] = {
          length: input.length,
          carriedLines: lines.filter((line) => input.includes(line)).length,
        };
      }
    }
    // Fable 18:23 rule (3): each completed file change to the edit file, in order, as counts from
    // its stored diff. Never its text.
    const fileChanges: Array<FileChangeEvidence> = [];
    if (fixture.shape === "long_edit") {
      const items = db
        .prepare(
          "SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items WHERE type = 'file_change' AND status = 'completed' ORDER BY ordinal, rowid",
        )
        .all() as Array<{ payload: string }>;
      for (const item of items) {
        const change = JSON.parse(item.payload) as FileChangePaths & { diffStr?: unknown };
        if (!touchesEditFile(change)) continue;
        fileChanges.push(
          fileChangeEvidence(typeof change.diffStr === "string" ? change.diffStr : "", text ?? ""),
        );
      }
    }
    db.close();
    const ordinals = new Map<string, string>();
    const events = rows.map((row) => {
      const event = JSON.parse(row.event_json) as FactoryEvent & {
        payload: Record<string, unknown>;
      };
      const key = event.payload["commandKey"];
      if (typeof key !== "string") return event;
      const ordinal = ordinals.get(key) ?? `command-${ordinals.size + 1}`;
      ordinals.set(key, ordinal);
      return { ...event, payload: { ...event.payload, commandKey: ordinal } };
    });
    const record: TrialRecord = {
      fixtureId: fixture.id,
      fixtureHash: fixtureHash(fixture),
      harness,
      model,
      harnessSettings: harnessSettings(home, harness),
      nodeVersion: pilot('env -i PATH="$PILOT_PATH" node --version').trim(),
      registeredAt,
      status,
      events,
      ...(displayRecord === undefined ? {} : { display: displayRecord }),
      ...(editFile === undefined ? {} : { editFile, commands, fileChanges }),
      steering,
    };
    NodeFS.mkdirSync(NodePath.join(outDir, harness), { recursive: true });
    // Every attempt keeps its own record: a rerun never replaces the trial it reruns (Fable 17:47
    // rule 4(2) counts a false stall in any trial).
    for (let attempt = 1; ; attempt += 1) {
      const name = attempt === 1 ? `${fixture.id}.json` : `${fixture.id}.attempt-${attempt}.json`;
      try {
        NodeFS.writeFileSync(
          NodePath.join(outDir, harness, name),
          `${JSON.stringify(record, null, 2)}\n`,
          { flag: "wx" },
        );
        break;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      }
    }
    console.log(`${fixture.id}: ${status}`);
  } finally {
    if (session !== null) {
      await (session as Promise<DisplaySession>).then(
        (each) => each.close(),
        () => undefined,
      );
    }
    const exited = new Promise((resolve) =>
      server.exitCode === null ? server.on("exit", resolve) : resolve(null),
    );
    if (!(await guarded('pilot_stop "$0"', home))) {
      // pilot_stop refused every time: this driver's own child is the server.
      server.kill("SIGTERM");
    }
    await exited;
    if (!(await guarded('pilot_clean "$0"', home))) {
      throw new Error(`${fixture.id}: pilot_clean refused ${home}; check it before removing it`);
    }
  }
}

/** The pairing link and its token never reach a trial record. */
function redact(message: string, pairUrl: string): string {
  const token =
    pairUrl === "" ? "" : new URLSearchParams(new URL(pairUrl).hash.slice(1)).get("token");
  let out = pairUrl === "" ? message : message.replaceAll(pairUrl, "<pairing link>");
  if (token) out = out.replaceAll(token, "<pairing token>");
  return out;
}

/**
 * A helper whose guard can race the server's own files (a SQLite journal removed mid-scan), run
 * again in full up to three times. Every try is the unchanged guard on a fresh call.
 */
async function guarded(script: string, home: string): Promise<boolean> {
  for (let tries = 1; tries <= 3; tries += 1) {
    try {
      pilot(script, home);
      return true;
    } catch {
      if (tries < 3) await sleep(1_000);
    }
  }
  return false;
}

const selectFixtures = (selector: string, harness: QualificationHarness) => {
  const fixtures = qualificationFixtures(harness);
  return selector
    .split(",")
    .flatMap((part) =>
      part === "all"
        ? fixtures
        : part === "R4" || part === "R5"
          ? fixtures.filter((fixture) => fixture.suite === part)
          : fixtures.filter((fixture) => fixture.id === part),
    );
};

async function main(argv: ReadonlyArray<string>) {
  const [command, ...rest] = argv;
  if (command === "hashes") {
    // Fable 18:23: the long edits differ by harness, so each harness's fixtures are hashed.
    for (const harness of ["claudeAgent", "codex"] as const) {
      for (const fixture of qualificationFixtures(harness))
        console.log(`${fixtureHash(fixture)}  ${harness}  ${fixture.id}`);
    }
    return;
  }
  if (command === "report") {
    const outDir = rest[0]!;
    const analyses = ["claudeAgent", "codex"].flatMap((harness) => {
      const dir = NodePath.join(outDir, harness);
      if (!NodeFS.existsSync(dir)) return [];
      return NodeFS.readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .map(
          (name) =>
            JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")) as TrialRecord,
        )
        .map((record) => {
          const fixture = qualificationFixtures(record.harness).find(
            (each) => each.id === record.fixtureId,
          );
          if (fixture === undefined) throw new Error(`unknown fixture ${record.fixtureId}`);
          if (fixtureHash(fixture) !== record.fixtureHash) {
            throw new Error(`${record.fixtureId}: ran a different fixture than the one registered`);
          }
          return analyzeTrial(fixture, record);
        });
    });
    NodeFS.writeFileSync(
      NodePath.join(outDir, "report.json"),
      `${JSON.stringify(analyses, null, 2)}\n`,
    );
    console.log(renderReport(analyses));
    return;
  }
  if (command !== "run") throw new Error("usage: driver.ts run|hashes|report ...");
  const [outDir, harness, model, selector] = rest;
  if (outDir === undefined || model === undefined || selector === undefined) {
    throw new Error("usage: driver.ts run <out-dir> <claudeAgent|codex> <model> <fixtures>");
  }
  if (harness !== "claudeAgent" && harness !== "codex")
    throw new Error(`unknown harness ${harness}`);
  const option = (name: string, fallback: number) => {
    const index = rest.indexOf(name);
    return index === -1 ? fallback : Number(rest[index + 1]);
  };
  const concurrency = option("--concurrency", 1);
  const basePort = option("--base-port", 47_500);
  const display = rest.includes("--display");
  const queue = [...selectFixtures(selector, harness)];
  await Promise.all(
    Array.from({ length: concurrency }, async (_unused, lane) => {
      for (let fixture = queue.shift(); fixture !== undefined; fixture = queue.shift()) {
        await runTrial(fixture, harness, model, basePort + lane, outDir, display);
      }
    }),
  );
}

if (import.meta.main) await main(process.argv.slice(2));
