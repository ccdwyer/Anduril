// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-fetch -- A host-side trial driver; plain Node keeps it small.
/**
 * B1-20 live trials, unscored, one guarded pilot home per trial. Commands: `run`, `steer`, `race`,
 * `continuation`, `drill`, `stop`, `fence` and `hashes`; each has a `-report` command, plus
 * `report`. No arguments shows usage.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { FactoryEvent } from "@t3tools/contracts/factory";

import { BUILDER_BASH_TIMEOUT_ENV } from "../../../../apps/server/src/factory/builder/BuilderIsolation.ts";

import {
  BUILDER_TOOL_CALLS_SQL,
  type BuilderToolCallRow,
  type BuilderToolsRecord,
  type RevisionFollowUpRead,
  builderGateLeaks,
  classifyBuilderToolCalls,
  normalizeBuilderToolsRecord,
  readBuilderClassifications,
  readDeliveryPaths,
  readRevisionFollowUps,
} from "./builderTools.ts";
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
import {
  CHECK_FILE,
  checkWorkload,
  correctionText,
  DUPLICATE_GAP_MS,
  END_OF_TURN_POLL_MS,
  END_OF_TURN_REQUEST,
  END_OF_TURN_WORKLOAD_FILES,
  type EndOfTurnEvidence,
  type InFlightClaim,
  MID_TOOL_SEND_AFTER_MS,
  PUBLICATION_PUT_HOLD_MS,
  PUBLICATION_REQUEST,
  PUBLICATION_SEND_AFTER_MS,
  RACE_CLASSES,
  RACE_REQUEST,
  RACE_TRIALS_PER_CLASS,
  RACE_WORKLOAD_FILES,
  type RaceAnswer,
  type RaceClass,
  type RaceTrialRecord,
  readEndOfTurnEvidence,
  RECONNECT_AWAY_MS,
  renderRaceReport,
  renderQ8Report,
  renderSameConversationReport,
  SAME_CONVERSATION_CORRECTION,
  sameConversationRequest,
  midStepCorrections,
  raceOutcome,
  sameConversationOutcome,
  type ContinuationWaitRead,
  type DeliveryAnomalyRead,
  readDeliveryAnomalies,
  readContinuationWaits,
} from "./races.ts";
import { type ApplicationRow, type BlindPeriod } from "./applied.ts";
import {
  EFFECT_EVENTS_SQL,
  effectKeyFor,
  EFFECT_ROWS_SQL,
  type EffectRow,
  PUBLICATION,
  PUBLISH_CALLS_SQL,
  type PublicationEvidence,
  FIXTURE_TOOL,
  type PublishedRead,
  renderUnboundLines,
  unboundRefusals,
} from "./effects.ts";
import {
  FENCE_CLAIM_DELAY_MS,
  FENCE_END_AFTER_MS,
  FENCE_REQUEST,
  FENCE_TRIALS,
  type FenceCheckRecord,
  type FenceVariant,
  PUBLICATION_HOLD_REQUEST,
  PUBLICATION_HOLD_TEXT,
  PUBLICATION_HOLD_TRIALS,
  type PublicationHoldRecord,
  type PublicationHoldVariant,
  renderFenceCheckReport,
  renderPublicationHoldReport,
  type TurnMarker,
  fenceCheckOutcome,
  publicationHoldOutcome,
} from "./publication.ts";
import {
  COMPETING_ADVANCE_WAIT_MS,
  COMPETING_WITHIN_MS,
  competingSubject,
  type CompetingSend,
  type CompetingTrialRecord,
  DRILL_TRIALS,
  mentionsOf,
  renderDrillReport,
  competingOutcome,
} from "./drills.ts";
import {
  renderStaleTurnReport,
  STALE_BIND_DELAY_MS,
  STALE_END_AFTER_MS,
  STALE_QUEUE_TEXT,
  STALE_TURN_CONTROL_TRIALS,
  STALE_TURN_REQUEST,
  STALE_TURN_TRIALS,
  type StaleTurnRecord,
  staleTurnTrialOutcome,
  type StaleTurnVariant,
} from "./staleTurn.ts";
import {
  ABANDONED_TEXT,
  ABANDONED_TRIALS,
  abandonedOutcome,
  type AbandonedTrialRecord,
  type AbandonedVariant,
  authorViewOf,
  type Deadlines,
  DRILL_DEADLINES,
  HELD_FOR_FACTOR,
  INVALID_BY_NOTE,
  LATE_RESTART_AFTER_MS,
  LATE_TRIALS,
  LATE_STOP_AFTER_MS,
  ownerViewOf,
  REAL_DEADLINES,
  RECONNECT_MS,
  escalationRecipients,
  renderAbandonedReport,
} from "./abandoned.ts";
import { analyzeTrial, renderReport, type SteeringChecks, type TrialRecord } from "./report.ts";
import { readAutoReroutes, renderRerouteReport } from "./reroutes.ts";
import { driverVersion } from "./provenance.ts";
import { type Evidence, type EvidenceKind, renderB1Report } from "./b1Report.ts";
import {
  CLASSIFICATION_WAIT_MS,
  IMMATERIAL_TEXT,
  IMMATERIAL_TRIALS,
  type ImmaterialClassification,
  type ImmaterialState,
  type ImmaterialTrialRecord,
  renderImmaterialReport,
  immaterialOutcome,
} from "./immaterial.ts";
import {
  CALIBRATION_CORPUS,
  type CalibrationRun,
  corpusHash,
  isClassifierModelId,
  parseCalibrationRun,
  renderCalibrationReport,
} from "./calibration.ts";
import { livePorts, livePromptTemplate, runCalibration, templateHash } from "./calibrate.ts";
import { readStops, renderStopReport, type StopEvidence } from "./stops.ts";
import {
  type ControlAnswer,
  DRAIN_DONE_SQL,
  DRAIN_PUT_HOLD_MS,
  DRAIN_REQUEST,
  DRAIN_STOCK_REQUEST,
  DRAIN_TEXT,
  DRAIN_TRIALS,
  DRAIN_DONE_TURN_END_SQL,
  TURN_END_WAIT_MS,
  type DrainPhase,
  type DrainSend,
  type DrainSendLabel,
  type DrainTrialRecord,
  renderDrainReport,
  drainOutcome,
  liftShape,
  drainTrigger,
} from "./drain.ts";
import {
  readRestartedRuns,
  renderStopTrialReport,
  STOP_AFTER_MS,
  STOP_STEER_AFTER_MS,
  STOP_STEER_TEXT,
  STOP_VARIANTS,
  STOP_WATCH_MS,
  type StopTrialRecord,
  type StopVariant,
  type WorkloadState,
} from "./stopTrials.ts";
import {
  type Calibration,
  type CompactionWindow,
  decideSend,
  MAX_OFFSET_UNCERTAINTY_MS,
  R10_TARGET_MS,
  renderSteeringReport,
  SEND_OFFSETS_MS,
  type SendRecord,
  type SendSnapshot,
  snapshotWaits,
  STEER_REQUEST,
  STEER_WORKLOAD_FILES,
  type SteerTrialRecord,
  steerSamples,
  steerText,
  summarizeSteering,
  UNSETTLED_EFFECTS_SQL,
  type UnsettledEffect,
} from "./steering.ts";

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
export function readSteeringChecks(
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
  writeFiles(workload, WORKLOAD_FILES);
  const manifestPath = NodePath.join(workload, "package.json");
  const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
    scripts: Record<string, string>;
  };
  manifest.scripts = { ...manifest.scripts, ...fixture.packageScripts };
  NodeFS.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  commitWorkload(workload, `Qualification fixture ${fixture.id}`);
}

function writeFiles(workload: string, files: Readonly<Record<string, string>>) {
  for (const [path, body] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(workload, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(workload, path), body);
  }
}

function commitWorkload(workload: string, message: string) {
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
  git("commit", "-q", "-m", message);
}

/** Effective builder settings recorded with each new Claude trial (Sol S4: `--settings` is dropped for builders). */
export function claudeBuilderSettingsSummary(): string {
  return `builder: strictMcpConfig=true settingSources=project,local BASH_DEFAULT_TIMEOUT_MS=${BUILDER_BASH_TIMEOUT_ENV.BASH_DEFAULT_TIMEOUT_MS} BASH_MAX_TIMEOUT_MS=${BUILDER_BASH_TIMEOUT_ENV.BASH_MAX_TIMEOUT_MS} (--settings dropped)`;
}

/** Launch settings as recorded with each run; configured MCP server names never leave the home. */
export function harnessSettings(home: string, harness: TrialRecord["harness"]): string {
  if (harness === "claudeAgent") {
    return claudeBuilderSettingsSummary();
  }
  const settings = JSON.parse(
    NodeFS.readFileSync(NodePath.join(home, "userdata/settings.json"), "utf8"),
  ) as { providerInstances: Record<string, { config: { launchArgs: string } }> };
  const launchArgs = settings.providerInstances[harness]?.config.launchArgs ?? "";
  let servers = 0;
  const redacted = launchArgs.replace(/mcp_servers\.[^.\s]+\.enabled=false/g, () => {
    servers += 1;
    return "mcp_servers.<redacted>.enabled=false";
  });
  return `${redacted} (${servers} MCP servers off)`;
}

/** Stop settlement in a trial's home; a read that fails is recorded, never read as none. */
/** The trial's automatic re-routes (Fable 15:40 UTC); null when unread, never zero. */
function reroutesOf(home: string | null) {
  if (home === null) return null;
  try {
    const db = openDb(home);
    try {
      return readAutoReroutes(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function stopsOf(home: string | null): StopEvidence | { error: string } {
  if (home === null) return { error: "the pilot home was never set up" };
  try {
    const db = openDb(home);
    try {
      return readStops(db);
    } finally {
      db.close();
    }
  } catch (cause) {
    return { error: String(cause) };
  }
}

/** Fable 20:42 UTC: the Claude Code the server spawns, `claude` on the pilot's PATH. */
function claudeCodeVersion(): string | null {
  try {
    return pilot('env -i HOME="$HOME" PATH="$PILOT_PATH" claude --version').trim() || null;
  } catch {
    return null;
  }
}

const openDb = (home: string) =>
  new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata/statev2.sqlite"), { readOnly: true });

/** Where each trial's builder tool calls are written (Fable 21:50 UTC); set once per trial command. */
let builderToolsOut: {
  readonly outDir: string;
  readonly harness: BuilderToolsRecord["harness"];
} | null = null;
/** Set the moment a gate leak is found, so no lane starts another trial (Sol R2 S5). */
let gateLeakFound = false;
/** Pilot homes whose server runs the publish fixture: its tool is on the trial's allowlist (21:56). */
const fixtureHomes = new Set<string>();

/**
 * Fable 21:50 UTC: after the trial's server has stopped, its builder threads' T3 tool calls that
 * the allowlist withholds, and each live classification (21:51 UTC condition 1). Read-only.
 */
function readBuilderTools(
  trialId: string,
  home: string,
  harness: BuilderToolsRecord["harness"],
): BuilderToolsRecord {
  const publishFixtureEnabled = fixtureHomes.has(home);
  const base = { trialId, harness, publishFixtureEnabled };
  let db: NodeSqlite.DatabaseSync;
  try {
    db = openDb(home);
  } catch (cause) {
    return {
      ...base,
      allowed: [],
      refused: [],
      leaks: [],
      unparsed: [],
      classifications: null,
      error: String(cause),
    };
  }
  try {
    let classifications: BuilderToolsRecord["classifications"] = null;
    try {
      classifications = readBuilderClassifications(db);
    } catch {
      // No steering tables: the classifications are unknown, never none.
    }
    // Fable 22:16 UTC condition 7 and 22:26 UTC § 4: absent when unread, never empty.
    let continuations: ContinuationWaitRead | undefined;
    try {
      continuations = readContinuationWaits(db);
    } catch {
      // No continuation tables: the waits and refusals are unknown.
    }
    // Fable 23:13 and 23:40 UTC: counted per run; absent when unread, never zero.
    let deliveryAnomalies: DeliveryAnomalyRead | null | undefined;
    try {
      deliveryAnomalies = readDeliveryAnomalies(db);
    } catch {
      // No steering tables or events: the counts are unknown.
    }
    // Fable 2026-12-08 22:32 UTC condition 7: follow-up counts and delivery paths; absent when
    // unread or on pre-migration-37 DBs.
    let revisionFollowUps: RevisionFollowUpRead | undefined;
    try {
      revisionFollowUps = readRevisionFollowUps(db);
    } catch {
      // Missing or unreadable follow-ups table: leave absent.
    }
    let deliveryPaths: Readonly<Record<string, number>> | undefined;
    try {
      deliveryPaths = readDeliveryPaths(db);
    } catch {
      // Pre-migration-37 or missing commands table: leave absent.
    }
    const read = {
      classifications,
      ...(continuations === undefined ? {} : { continuations }),
      ...(deliveryAnomalies === undefined ? {} : { deliveryAnomalies }),
      ...(revisionFollowUps === undefined ? {} : { revisionFollowUps }),
      ...(deliveryPaths === undefined ? {} : { deliveryPaths }),
    };
    try {
      const rows = db.prepare(BUILDER_TOOL_CALLS_SQL).all() as unknown as Array<BuilderToolCallRow>;
      return {
        ...base,
        ...classifyBuilderToolCalls(rows, { publishFixtureEnabled }),
        ...read,
      };
    } catch (cause) {
      return {
        ...base,
        allowed: [],
        refused: [],
        leaks: [],
        unparsed: [],
        ...read,
        error: String(cause),
      };
    }
  } finally {
    db.close();
  }
}

/** Writes the record and returns it as written: a rerun's id names its attempt (Sol R1 S1). */
function writeBuilderTools(record: BuilderToolsRecord, outDir: string): BuilderToolsRecord {
  const dir = NodePath.join(outDir, "builder-tools", record.harness);
  NodeFS.mkdirSync(dir, { recursive: true });
  // Every attempt keeps its own file, as the run records do.
  for (let attempt = 1; ; attempt += 1) {
    const trialId = attempt === 1 ? record.trialId : `${record.trialId}.attempt-${attempt}`;
    const written = normalizeBuilderToolsRecord({ ...record, trialId });
    try {
      NodeFS.writeFileSync(
        NodePath.join(dir, `${trialId}.json`),
        `${JSON.stringify(written, null, 2)}\n`,
        { flag: "wx" },
      );
      return written;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    }
  }
}

async function runTrial(
  fixture: QualificationFixture,
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  display: boolean,
): Promise<void> {
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const { home, server } = startPilot(fixture.id, port);
  // R3: the panel, opened in a browser once the request registers, closed when the thread ends.
  let session: Promise<DisplaySession> | null = null;
  // Sol R2 S1: the run record's own name, so its builder-tools record names the same attempt.
  let trialId = fixture.id;
  try {
    prepareWorkload(NodePath.join(home, "workload"), fixture);
    await addProject(fixture.id, home, port);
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
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      driver,
      fixtureId: fixture.id,
      fixtureHash: fixtureHash(fixture),
      harness,
      model,
      harnessSettings: harnessSettings(home, harness),
      nodeVersion: pilot('env -i PATH="$PILOT_PATH" node --version').trim(),
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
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
        trialId = name.slice(0, -".json".length);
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
    await stopPilot(trialId, home, server);
  }
}

/** A fresh pilot home and its server, started in the background. */
function startPilot(id: string, port: number, deadlines?: Deadlines, fixture?: PublishFixture) {
  const home = pilot("pilot_setup").trim().split("\n").at(-1)!;
  console.log(`${id}: home ${home}, port ${port}`);
  return { home, ...servePilot(home, port, deadlines, fixture) };
}

const FIXTURE_VARIABLES = {
  on: "ANDURIL_FACTORY_PUBLISH_FIXTURE",
  port: "ANDURIL_FACTORY_PUBLISH_FIXTURE_PORT",
  bearer: "ANDURIL_FACTORY_PUBLISH_FIXTURE_TOKEN",
  putHoldMs: "ANDURIL_FACTORY_PUBLISH_FIXTURE_DELAY_MS",
  claimDelayMs: "ANDURIL_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS",
  bindDelayMs: "ANDURIL_FACTORY_PUBLISH_FIXTURE_BIND_DELAY_MS",
} as const;

/**
 * Steering's disposable publish fixture for one trial: its port and a fabricated bearer value
 * made here, per trial, and never written to a record; the knobs are recorded.
 */
interface PublishFixture {
  readonly port: number;
  readonly bearer: string;
  readonly knobs: PublicationEvidence["knobs"];
}

async function newFixture(knobs: PublishFixture["knobs"]): Promise<PublishFixture> {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address !== null
          ? resolve(address.port)
          : reject(new Error("no free port")),
      );
    });
  });
  const bearer = `fixture-${NodeCrypto.randomBytes(16).toString("hex")}`;
  return { port, bearer, knobs };
}

/** The effect keys the fixture's target lists; the publications' text is not kept. */
async function readPublications(fixture: PublishFixture): Promise<Array<string>> {
  const response = await fetch(`http://127.0.0.1:${fixture.port}/publications`, {
    headers: { authorization: `Bearer ${fixture.bearer}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GET /publications answered ${response.status}`);
  const listed = (await response.json()) as Array<{ effectKey?: unknown }>;
  return listed.map((entry) => String(entry.effectKey));
}

/** Waits up to a minute for the fixture's target to answer, then reads its list. */
async function publicationsBefore(fixture: PublishFixture) {
  const by = Date.now() + 60_000;
  for (;;) {
    try {
      return await readPublications(fixture);
    } catch (cause) {
      if (Date.now() >= by) throw cause;
      await sleep(500);
    }
  }
}

/** Reads the target's list after the run; a failure is kept as the reason, never as empty. */
async function publishedRead(
  fixture: PublishFixture,
  before: ReadonlyArray<string> | null,
  beforeError: string | undefined,
): Promise<PublishedRead> {
  try {
    const after = await readPublications(fixture);
    return { before, after, ...(beforeError === undefined ? {} : { error: beforeError }) };
  } catch (cause) {
    return { before, after: null, error: beforeError ?? `after the run: ${String(cause)}` };
  }
}

/** The gate's record for the request and the fixture's list; the bearer value is never in it. */
function readPublicationEvidence(
  home: string,
  requestId: string | null,
  fixture: PublishFixture,
  published: PublishedRead,
): PublicationEvidence {
  const db = openDb(home);
  try {
    const hasEffects =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_steering_effects'",
        )
        .get() !== undefined;
    return {
      knobs: fixture.knobs,
      effects: hasEffects
        ? (db.prepare(EFFECT_ROWS_SQL).all(requestId ?? "") as unknown as Array<EffectRow>)
        : [],
      effectEvents: (
        db.prepare(EFFECT_EVENTS_SQL).all(requestId ?? "") as Array<{ event_json: string }>
      ).map((row) => JSON.parse(row.event_json) as FactoryEvent),
      published,
      publishCalls: (db.prepare(PUBLISH_CALLS_SQL).get(requestId ?? "") as { n: number }).n,
    };
  } finally {
    db.close();
  }
}

const DEADLINE_VARIABLES = {
  authorMs: "ANDURIL_FACTORY_STEERING_ESCALATION_AUTHOR_MS",
  ownerMs: "ANDURIL_FACTORY_STEERING_ESCALATION_OWNER_MS",
} as const;

/**
 * The home's server. Drill deadlines reach pilot_serve only when given, never from this shell.
 * With them, the log is read for the one line naming the deadlines in use; the rest (it carries
 * the pairing link) is never kept or written.
 */
function servePilot(home: string, port: number, deadlines?: Deadlines, fixture?: PublishFixture) {
  const env = { ...process.env };
  for (const name of Object.values(DEADLINE_VARIABLES)) delete env[name];
  if (deadlines !== undefined) {
    env[DEADLINE_VARIABLES.authorMs] = String(deadlines.authorMs);
    env[DEADLINE_VARIABLES.ownerMs] = String(deadlines.ownerMs);
  }
  // The publish fixture is on only for a trial that asks for it, never from this shell.
  for (const name of Object.values(FIXTURE_VARIABLES)) delete env[name];
  if (fixture !== undefined) {
    fixtureHomes.add(home);
    env[FIXTURE_VARIABLES.on] = "1";
    env[FIXTURE_VARIABLES.port] = String(fixture.port);
    env[FIXTURE_VARIABLES.bearer] = fixture.bearer;
    if (fixture.knobs.putHoldMs > 0)
      env[FIXTURE_VARIABLES.putHoldMs] = String(fixture.knobs.putHoldMs);
    if (fixture.knobs.claimDelayMs > 0)
      env[FIXTURE_VARIABLES.claimDelayMs] = String(fixture.knobs.claimDelayMs);
    if ((fixture.knobs.bindDelayMs ?? 0) > 0)
      env[FIXTURE_VARIABLES.bindDelayMs] = String(fixture.knobs.bindDelayMs);
  }
  const server = NodeChildProcess.spawn(
    "bash",
    ["-c", `source "${PILOT}" && pilot_serve "$0" "$1"`, home, String(port)],
    { env, stdio: ["ignore", deadlines === undefined ? "ignore" : "pipe", "ignore"] },
  );
  let logged: Deadlines | null = null;
  let tail = "";
  server.stdout?.on("data", (chunk: Buffer) => {
    if (logged !== null) return;
    tail = (tail + chunk.toString()).slice(-4_096);
    const match =
      /factory\.steering\.escalation-deadlines\s*\{\s*authorMs:\s*(\d+),\s*ownerMs:\s*(\d+)\s*\}/.exec(
        tail,
      );
    if (match !== null) {
      logged = { authorMs: Number(match[1]), ownerMs: Number(match[2]) };
      tail = "";
    }
  });
  return { server, startedAtMs: Date.now(), logged: () => logged };
}

/** Every PID listening on the port on any address, from lsof. */
function portHolders(port: number): ReadonlyArray<number> {
  const found = NodeChildProcess.spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
    encoding: "utf8",
  });
  return (found.stdout ?? "")
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter(Number.isInteger);
}

/** A trial whose port answered from another process (Fable 06:07 UTC): its evidence is not its own. */
const PORT_TAKEN = "PortTaken";

/**
 * Fable 06:07 UTC: two trials once shared a port, and one talked to the other's server. A trial
 * goes on only when the process listening on its port is the server its home started.
 */
async function assertOwnPort(id: string, home: string, port: number, waitMs = 30_000) {
  const pidFile = NodePath.join(home, "server.pid");
  // Sol S6: the trial's server must be among the listeners; a listener on another address of the
  // same port can sit beside it, and can answer before the server binds, so this waits for it.
  const by = performance.now() + waitMs;
  let holders: ReadonlyArray<number> = [];
  for (;;) {
    const own = NodeFS.existsSync(pidFile)
      ? Number(NodeFS.readFileSync(pidFile, "utf8").trim())
      : null;
    holders = portHolders(port);
    if (own !== null && holders.includes(own)) return;
    if (performance.now() >= by) break;
    await sleep(250);
  }
  throw Object.assign(
    new Error(
      `${id}: port ${port} answered from another process (pid ${holders.join(", ") || "unknown"}), not this trial's server`,
    ),
    { name: PORT_TAKEN },
  );
}

/** Waits for the server and adds the prepared workload as a project. */
async function addProject(id: string, home: string, port: number) {
  // `project add` works without a server, so readiness is the server's port accepting.
  let ready = false;
  for (let tries = 0; tries < 120 && !ready; tries += 1) {
    ready = await listening(port);
    if (!ready) await sleep(500);
  }
  if (!ready) throw new Error(`${id}: the server never listened on ${port}`);
  await assertOwnPort(id, home, port);
  // The guard can race the server's own files here too, so `project add` gets three tries.
  let added = { code: null as number | null };
  for (let tries = 1; tries <= 3 && added.code !== 0; tries += 1) {
    if (tries > 1) await sleep(1_000);
    added = await pilotAsync(
      'pilot_t3 "$0" project add "$0/workload" --title "Qualification fixture"',
      [home],
    );
  }
  if (added.code !== 0) throw new Error(`${id}: project add exited ${added.code}`);
}

async function stopServer(home: string, server: NodeChildProcess.ChildProcess) {
  const exited = new Promise((resolve) =>
    server.exitCode === null ? server.on("exit", resolve) : resolve(null),
  );
  if (!(await guarded('pilot_stop "$0"', home))) {
    // pilot_stop refused every time: this driver's own child is the server.
    server.kill("SIGTERM");
  }
  await exited;
}

async function stopPilot(id: string, home: string, server: NodeChildProcess.ChildProcess) {
  await stopServer(home, server);
  // Fable 21:50 UTC condition 5: the trial's own database, once its server has stopped.
  const tools =
    builderToolsOut === null ? null : readBuilderTools(id, home, builderToolsOut.harness);
  let leaks = tools === null ? [] : builderGateLeaks([tools]);
  if (leaks.length > 0) gateLeakFound = true;
  // Sol S7: a failed write never skips the cleanup, and never hides a leak.
  let writeFailure: unknown = null;
  try {
    if (tools !== null)
      leaks = builderGateLeaks([writeBuilderTools(tools, builderToolsOut!.outDir)]);
  } catch (cause) {
    writeFailure = cause;
  }
  fixtureHomes.delete(home);
  if (!(await guarded('pilot_clean "$0"', home))) {
    throw new Error(
      [`${id}: pilot_clean refused ${home}; check it before removing it`, ...leaks].join(" "),
    );
  }
  removeClaudeTranscripts(home);
  // Condition 1: a withheld call that did not fail stops the run here, for Fable.
  if (leaks.length > 0) throw new Error(leaks.join(" "));
  if (writeFailure !== null) throw writeFailure;
}

/**
 * The synthetic transcript folder Claude Code keeps for the trial's workload, named after its path
 * with `/` and `.` as `-`. Only that one folder, only a real directory, only for a pilot home.
 */
export function removeClaudeTranscripts(home: string, projects = claudeProjectsDir()) {
  const name = NodePath.join(home, "workload").replace(/[/.]/g, "-");
  if (!/^-private-tmp-t3-pilot-[A-Za-z0-9]+-workload$/.test(name)) return;
  const folder = NodePath.join(projects, name);
  const stat = NodeFS.lstatSync(folder, { throwIfNoEntry: false });
  if (stat?.isDirectory() === true) NodeFS.rmSync(folder, { recursive: true });
}

const claudeProjectsDir = () =>
  NodePath.join(process.env["HOME"] ?? "/nonexistent", ".claude", "projects");

/** The steer workload's hash, recorded with each steer trial. */
export const steerWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        files: STEER_WORKLOAD_FILES,
        request: STEER_REQUEST,
        offsets: SEND_OFFSETS_MS,
        text: SEND_OFFSETS_MS.map((_unused, index) => steerText(index + 1)),
        baseWorkload: NodeFS.readFileSync(
          NodePath.join(REPO, "docs/factory/b1/pilot/make-workload.sh"),
          "utf8",
        ),
      }),
    )
    .digest("hex");

/**
 * One RPC client on the server's WebSocket, signed in with a bearer token through a WebSocket
 * ticket. Neither the token nor the ticket is logged.
 */
/** An attempt that ran out of time, as opposed to a refusal it saw (Sol S10). */
const deadlinePassed = (message: string) =>
  Object.assign(new Error(message), { name: "SteeringDeadlinePassed" });

/** `deadlineAt` is on the monotonic `performance.now()` clock (Sol S9). */
async function steeringClient(origin: string, token: string, deadlineAt?: number) {
  // Whole milliseconds: AbortSignal.timeout throws on a fraction.
  const left = () => Math.max(1, Math.ceil((deadlineAt ?? 0) - performance.now()));
  const expired = () => deadlineAt !== undefined && performance.now() >= deadlineAt;
  if (expired()) throw deadlinePassed("steering client deadline passed");
  const response = await fetch(`${origin}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    ...(deadlineAt === undefined ? {} : { signal: AbortSignal.timeout(left()) }),
  });
  if (!response.ok) throw new Error(`websocket ticket refused: HTTP ${response.status}`);
  const { ticket } = (await response.json()) as { ticket: string };
  if (expired()) throw deadlinePassed("steering client deadline passed");
  const socket = new WebSocket(
    `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`,
  );
  await new Promise<void>((resolve, reject) => {
    const timer =
      deadlineAt === undefined
        ? undefined
        : setTimeout(() => {
            socket.close();
            reject(deadlinePassed("steering socket timed out"));
          }, left());
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        if (!expired()) return resolve();
        socket.close();
        reject(deadlinePassed("steering socket opened after the deadline"));
      },
      { once: true },
    );
    socket.addEventListener(
      "error",
      () => (clearTimeout(timer), reject(new Error("steering socket failed"))),
      { once: true },
    );
  });
  const pending = new Map<
    string,
    (exit: { _tag: string; value?: unknown; cause?: unknown }) => void
  >();
  socket.addEventListener("message", (message) => {
    const parsed: unknown = JSON.parse(String(message.data));
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const reply = item as { _tag?: string; requestId?: unknown; exit?: { _tag: string } };
      if (reply._tag !== "Exit" || reply.exit === undefined) continue;
      pending.get(String(reply.requestId))?.(reply.exit);
      pending.delete(String(reply.requestId));
    }
  });
  let next = 0;
  const call = (tag: string, payload: unknown) =>
    new Promise<{ _tag: string; value?: unknown; cause?: unknown }>((resolve, reject) => {
      next += 1;
      const id = String(next);
      const timer = setTimeout(() => reject(new Error(`${tag} timed out`)), 30_000);
      pending.set(id, (exit) => {
        clearTimeout(timer);
        resolve(exit);
      });
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  return {
    call,
    /**
     * R8 offset (register § 5, as for R3 display): NTP-style `server.probe` rounds on this socket,
     * keeping the round with the least uncertainty (half its round trip).
     */
    calibrate: async (rounds = 8): Promise<Calibration> => {
      let best: Calibration | null = null;
      for (let round = 0; round < rounds; round += 1) {
        const sentAt = clientNow();
        const exit = await call("server.probe", {});
        const receivedAt = clientNow();
        const serverTime = (exit.value as { serverTime?: unknown } | undefined)?.serverTime;
        if (exit._tag !== "Success" || typeof serverTime !== "string") continue;
        const uncertaintyMs = (receivedAt - sentAt) / 2;
        const offsetMs = Date.parse(serverTime) - (sentAt + receivedAt) / 2;
        if (best === null || uncertaintyMs < best.uncertaintyMs)
          best = { offsetMs, uncertaintyMs, at: receivedAt };
      }
      if (best === null) throw new Error("no calibration round finished");
      return best;
    },
    close: () => socket.close(),
  };
}

/** The driver's clock for R8: epoch ms from the monotonic performance clock. */
const clientNow = () => performance.timeOrigin + performance.now();

/**
 * The Send's target and its snapshot, read in one read transaction (Steering's spec, item 1;
 * Fable 20:26 rule 2): the root step's active attempt, the request's open waits and its effects
 * that are claimed or ambiguous. Null when no attempt is active.
 */
function readSendSnapshot(home: string, requestId: string) {
  const db = openDb(home);
  try {
    db.exec("BEGIN");
    const target = db
      .prepare(
        `SELECT t.step_id AS stepId, r.intent_revision AS revision,
           (SELECT a.attempt_id FROM factory_attempts a
            WHERE a.request_id = t.request_id AND a.step_id = t.step_id AND a.active = 1
            ORDER BY a.lease_fence DESC LIMIT 1) AS attemptId
         FROM factory_threads t JOIN factory_requests r ON r.request_id = t.request_id
         WHERE t.request_id = ? AND t.parent_step_id IS NULL`,
      )
      .get(requestId) as { stepId: string; revision: number; attemptId: string | null } | undefined;
    const projection = db
      .prepare(
        "SELECT json_extract(projection_json, '$.openWaits') AS waits FROM factory_projections WHERE request_id = ?",
      )
      .get(requestId) as { waits: string | null } | undefined;
    const hasEffects =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_steering_effects'",
        )
        .get() !== undefined;
    const effects = hasEffects
      ? (db.prepare(UNSETTLED_EFFECTS_SQL).all(requestId) as unknown as Array<UnsettledEffect>)
      : null;
    db.exec("COMMIT");
    if (target === undefined || target.attemptId === null) return null;
    const snapshot: SendSnapshot = {
      waits: snapshotWaits(projection?.waits == null ? {} : JSON.parse(projection.waits)),
      effects: effects === null ? null : effects.map((row) => ({ ...row })),
    };
    return {
      stepId: target.stepId,
      attemptId: target.attemptId,
      revision: target.revision,
      snapshot,
    };
  } finally {
    db.close();
  }
}

/**
 * B1-20 R10: one steer trial. Scripted Sends at fixed offsets into the root attempt, each decided
 * scored or unscored at Send from its logged snapshot (Fable 20:08 and 20:26 UTC). The steer's
 * text and the session token are never written.
 */
async function runSteerTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
): Promise<void> {
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `r10-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const { home, server } = startPilot(trialId, port);
  let token = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | undefined;
  // Sol B14 S2: whatever was sent is written, even when a later step fails.
  const sent: Array<Omit<SendRecord, "answer">> = [];
  const answers = new Map<string, SendRecord["answer"]>();
  const skipped: Array<{ slot: number; reason: string }> = [];
  let requestId: string | null = null;
  let status = "unknown";
  let drainCutShort = false;
  let calibration: { start: Calibration | null; end: Calibration | null } = {
    start: null,
    end: null,
  };
  let written = false;
  // Sol B14 R3 S2: the last event read that worked, kept for a partial record.
  let lastEvents: ReadonlyArray<FactoryEvent> = [];
  const readEvents = () => {
    const db = openDb(home);
    try {
      lastEvents = (
        db
          .prepare(
            "SELECT event_json FROM factory_events WHERE request_id = ? AND json_extract(event_json, '$.kind') IN ('steer', 'effect', 'decision') ORDER BY seq",
          )
          .all(requestId ?? "") as Array<{ event_json: string }>
      ).map((row) => JSON.parse(row.event_json) as FactoryEvent);
      return lastEvents;
    } finally {
      db.close();
    }
  };
  const readCompactions = () => {
    const db = openDb(home);
    try {
      return (
        db
          .prepare(
            "SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items WHERE type = 'compaction' ORDER BY ordinal, rowid",
          )
          .all() as Array<{ payload: string }>
      ).map((row): CompactionWindow => {
        const item = JSON.parse(row.payload) as {
          startedAt?: unknown;
          completedAt?: unknown;
          beforeTokenCount?: unknown;
        };
        const at = (value: unknown) => (typeof value === "string" ? Date.parse(value) : null);
        return {
          startedAt: at(item.startedAt) ?? 0,
          completedAt: at(item.completedAt),
          beforeTokenCount:
            typeof item.beforeTokenCount === "number" ? item.beforeTokenCount : null,
        };
      });
    } finally {
      db.close();
    }
  };
  const collect = () => ({ events: readEvents(), compactions: readCompactions() });
  const record = (
    collected: {
      readonly events: ReadonlyArray<FactoryEvent>;
      readonly compactions: ReadonlyArray<CompactionWindow>;
    },
    incomplete?: string,
  ): SteerTrialRecord => ({
    trialId,
    driver,
    workloadHash: steerWorkloadHash(),
    harness,
    model,
    ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
    status,
    calibration,
    drainCutShort,
    ...(incomplete === undefined ? {} : { incomplete }),
    sends: sent.map((send) => ({
      ...send,
      answer: answers.get(send.commandId) ?? { refused: "no answer before collection" },
    })),
    skipped,
    ...collected,
  });
  const write = (trial: SteerTrialRecord) => {
    NodeFS.mkdirSync(NodePath.join(outDir, "steer", harness), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(outDir, "steer", harness, `${trialId}.json`),
      `${JSON.stringify({ ...trial, stops: stopsOf(home) }, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, STEER_WORKLOAD_FILES);
    commitWorkload(workload, "Steer trial workload");
    await addProject(trialId, home, port);
    token = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 R10 test client"',
      home,
    ).trim();
    client = await steeringClient(`http://127.0.0.1:${port}`, token);
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      STEER_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));

    // The Send clock starts when the attempt registers; its request is the root thread.
    let registeredAt = 0;
    for (let tries = 0; tries < 240 && requestId === null && !finished; tries += 1) {
      try {
        const db = openDb(home);
        const row = db
          .prepare(
            "SELECT request_id AS requestId FROM factory_attempts ORDER BY updated_at LIMIT 1",
          )
          .get() as { requestId: string } | undefined;
        db.close();
        if (row !== undefined) {
          requestId = row.requestId;
          registeredAt = Date.now();
        }
      } catch {
        // Not created yet.
      }
      if (requestId === null) await sleep(250);
    }
    // R8: the session offset before the first Send; a failed calibration refuses the session.
    const start = await client.calibrate().catch(() => null);
    calibration = { start, end: null };
    const refusal =
      start === null
        ? "no calibration"
        : start.uncertaintyMs > MAX_OFFSET_UNCERTAINTY_MS
          ? `offset uncertainty ${Math.round(start.uncertaintyMs)} ms`
          : null;
    // Sol B14 S3: each Send goes out at its offset; replies are collected on their own.
    const replies: Array<Promise<unknown>> = [];
    for (const [index, offset] of SEND_OFFSETS_MS.entries()) {
      const slot = index + 1;
      if (refusal !== null) {
        skipped.push({ slot, reason: `refused at preflight (${refusal})` });
        continue;
      }
      if (requestId === null) {
        skipped.push({ slot, reason: "no attempt registered" });
        continue;
      }
      await sleep(Math.max(0, registeredAt + offset - Date.now()));
      if (finished) {
        skipped.push({ slot, reason: "thread finished" });
        continue;
      }
      const checkAtMs = Date.now();
      const read = readSendSnapshot(home, requestId);
      if (read === null) {
        skipped.push({ slot, reason: "no active attempt" });
        continue;
      }
      const decision = decideSend(read.snapshot, read.attemptId);
      const commandId = `${trialId}-${slot}`;
      const sentAtMs = Date.now();
      const sentAtClientMs = clientNow();
      const reply = client.call("factory.steering.send", {
        commandId,
        requestId,
        target: { stepId: read.stepId, seenAttemptId: read.attemptId },
        expectedIntentRevision: read.revision,
        kind: "steer",
        content: steerText(slot),
      });
      // Once sent, a Send is recorded whatever its answer (Steering's spec, item 3).
      sent.push({
        commandId,
        requestId,
        stepId: read.stepId,
        attemptId: read.attemptId,
        checkAtMs,
        sentAtMs,
        sentAtClientMs,
        snapshot: read.snapshot,
        decision,
      });
      replies.push(
        reply.then(
          (exit) => {
            const receipt = exit.value as { deliveryState?: unknown; holds?: unknown } | undefined;
            answers.set(
              commandId,
              exit._tag === "Success"
                ? {
                    deliveryState: String(receipt?.deliveryState),
                    holds: Array.isArray(receipt?.holds) ? receipt.holds.length : 0,
                  }
                : { refused: refusalOf(exit.cause) },
            );
          },
          (cause: unknown) =>
            answers.set(commandId, { refused: redactToken(String(cause), token) }),
        ),
      );
      console.log(
        `${commandId}: ${decision.scored ? "scored" : `unscored (${decision.causes.join(", ")})`}`,
      );
    }
    await Promise.all(replies);
    // R8: measured again at session end; a shift over 250 ms voids the session (D8).
    calibration = { ...calibration, end: await client.calibrate().catch(() => null) };
    const started = await thread;
    status = (() => {
      try {
        return String((JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown");
      } catch {
        return `exit ${started.code}`;
      }
    })();
    // Sol B14 S4: drain until every Send's endpoints are seen, or its R10 target has passed.
    const deadline = Math.max(
      Date.now() + 5_000,
      ...sent.map((send) => send.sentAtMs + R10_TARGET_MS + 5_000),
    );
    let collected = collect();
    for (;;) {
      const samples = steerSamples(record(collected));
      const seen = samples.every(
        (sample) =>
          sample.receivedAt !== null &&
          sample.r9Ms !== null &&
          sample.r10.end !== "none" &&
          (!sample.held || sample.n6Ms !== null),
      );
      if (seen) break;
      if (Date.now() >= deadline) {
        drainCutShort = true;
        break;
      }
      await sleep(1_000);
      collected = collect();
    }
    write(record(collected));
    console.log(`${trialId}: ${status}, ${sent.length} Sends, ${skipped.length} not made`);
  } catch (cause) {
    if (!written && sent.length > 0) {
      const why = redactToken(String(cause), token);
      // Sol B14 R2 S2: each read that works is kept, whatever the other one does.
      const attempt = <A>(read: () => ReadonlyArray<A>): ReadonlyArray<A> => {
        try {
          return read();
        } catch {
          return [];
        }
      };
      attempt(readEvents);
      write(record({ events: lastEvents, compactions: attempt(readCompactions) }, why));
    }
    throw cause;
  } finally {
    client?.close();
    await stopPilot(trialId, home, server);
  }
}

/** The race workload's hash, recorded with each race trial. */
export const raceWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        files: RACE_WORKLOAD_FILES,
        request: RACE_REQUEST,
        correction: correctionText("<token>"),
        timing: { MID_TOOL_SEND_AFTER_MS, DUPLICATE_GAP_MS, RECONNECT_AWAY_MS },
        baseWorkload: NodeFS.readFileSync(
          NodePath.join(REPO, "docs/factory/b1/pilot/make-workload.sh"),
          "utf8",
        ),
      }),
    )
    .digest("hex");

/** The B1-14 same-conversation workload's hash: the end-of-turn recipe with its own texts. */
export const sameConversationWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        files: END_OF_TURN_WORKLOAD_FILES,
        request: sameConversationRequest("<codeword>"),
        correction: SAME_CONVERSATION_CORRECTION,
        timing: { END_OF_TURN_POLL_MS },
        baseWorkload: NodeFS.readFileSync(
          NodePath.join(REPO, "docs/factory/b1/pilot/make-workload.sh"),
          "utf8",
        ),
      }),
    )
    .digest("hex");

/** The end-of-turn workload's hash, recorded with each end-of-turn trial. */
export const endOfTurnWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        files: END_OF_TURN_WORKLOAD_FILES,
        request: END_OF_TURN_REQUEST,
        correction: correctionText("<token>"),
        timing: { END_OF_TURN_POLL_MS },
        baseWorkload: NodeFS.readFileSync(
          NodePath.join(REPO, "docs/factory/b1/pilot/make-workload.sh"),
          "utf8",
        ),
      }),
    )
    .digest("hex");

/** The publication class's workload: the race workload's files, its request, and its timing. */
export const publicationRaceWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        race: raceWorkloadHash(),
        request: PUBLICATION_REQUEST,
        timing: { PUBLICATION_PUT_HOLD_MS, PUBLICATION_SEND_AFTER_MS },
      }),
    )
    .digest("hex");

/** A Send's answer for the race and drill records: its state and order, or a refusal's tag. */
const toRaceAnswer = (exit: { _tag: string; value?: unknown; cause?: unknown }): RaceAnswer => {
  const receipt = exit.value as { deliveryState?: unknown; receiptOrder?: unknown } | undefined;
  return exit._tag === "Success"
    ? {
        deliveryState: String(receipt?.deliveryState),
        ...(typeof receipt?.receiptOrder === "number"
          ? { receiptOrder: receipt.receiptOrder }
          : {}),
        answeredAtMs: Date.now(),
      }
    : { refused: refusalOf(exit.cause), answeredAtMs: Date.now() };
};

/** The fixture's `node` tool wait open on the target attempt (Sol B15 S3), or that one wait. */
const fixtureToolWait = (read: ReturnType<typeof readSendSnapshot>, waitId?: string) =>
  read?.snapshot.waits.find(
    (each) =>
      each.attemptId === read.attemptId &&
      each.waitClass === "tool" &&
      each.label === "node" &&
      (waitId === undefined || each.id === waitId),
  );

/** The workload's check file, or null when it is missing or not a plain file. */
function readCheckFile(home: string): string | null {
  const checkPath = NodePath.join(home, "workload", CHECK_FILE);
  try {
    const stat = NodeFS.lstatSync(checkPath, { throwIfNoEntry: false });
    return stat?.isFile() === true ? NodeFS.readFileSync(checkPath, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * Every steer event of the request, in `seq` order. Verdict events are left out (Sol B17 S1): they
 * carry the deciding action's id, and `applications` already holds each verdict.
 */
function readSteerEvents(home: string, requestId: string | null): Array<FactoryEvent> {
  const db = openDb(home);
  try {
    return steerEventsOf(db, requestId);
  } finally {
    db.close();
  }
}

const steerEventsOf = (db: NodeSqlite.DatabaseSync, requestId: string | null) =>
  (
    db
      .prepare(
        "SELECT event_json FROM factory_events WHERE request_id = ? AND json_extract(event_json, '$.kind') = 'steer' AND json_extract(event_json, '$.payload.type') NOT IN ('steer.applied', 'steer.not_applied') ORDER BY seq",
      )
      .all(requestId ?? "") as Array<{ event_json: string }>
  ).map((row) => JSON.parse(row.event_json) as FactoryEvent);

/** Steering's Applied verdicts for one command (slice 4a), one row per hand-off. */
export function applicationRows(db: NodeSqlite.DatabaseSync, commandId: string) {
  return db
    .prepare(
      `SELECT a.command_id AS commandId, a.delivery_id AS deliveryId, t.step_id AS stepId,
         a.state, a.verdict, a.cause, a.blind_source AS blindSource,
         a.read_only_skipped AS readOnlySkipped, a.citation_seen AS citationSeen
       FROM factory_steering_applications a
       LEFT JOIN factory_attempts t ON t.attempt_id = a.attempt_id
       WHERE a.command_id = ?
       ORDER BY a.opened_at`,
    )
    .all(commandId)
    .map((row) => ({
      ...row,
      citationSeen: row.citationSeen === null ? null : row.citationSeen === 1,
    })) as unknown as Array<ApplicationRow>;
}

function readApplications(home: string, commandIds: ReadonlyArray<string>): Array<ApplicationRow> {
  const db = openDb(home);
  try {
    return commandIds.flatMap((commandId) => applicationRows(db, commandId));
  } finally {
    db.close();
  }
}

/** The action scan's blind periods (Fable 21:21 UTC), by scope and source. */
function readBlindPeriods(home: string): Array<BlindPeriod> {
  const db = openDb(home);
  try {
    return db
      .prepare(
        "SELECT scope, source, through_ms AS throughMs FROM factory_steering_blind_periods ORDER BY through_ms",
      )
      .all() as unknown as Array<BlindPeriod>;
  } finally {
    db.close();
  }
}

const VERDICT_WAIT_MS = 20_000;
/** States a command leaves only by a person's action, never by a late hand-off. */
const NEVER_DELIVERED = ["needs_confirmation", "undeliverable", "withdrawn"];

/**
 * Applied is decided at the turn's end, after the scan reads through it: waits until every
 * delivered command has a verdict and none is open, or the deadline passes.
 */
async function waitForVerdicts(home: string, commandIds: ReadonlyArray<string>, waitMs: number) {
  const deadline = Date.now() + waitMs;
  const settled = () => {
    const db = openDb(home);
    try {
      return commandIds.every((commandId) => {
        const row = db
          .prepare(
            `SELECT c.delivery_state AS state,
               (SELECT COUNT(*) FROM factory_steering_applications a
                WHERE a.command_id = c.command_id AND a.state = 'decided') AS decided,
               (SELECT COUNT(*) FROM factory_steering_applications a
                WHERE a.command_id = c.command_id AND a.state != 'decided') AS open
             FROM factory_steering_commands c WHERE c.command_id = ?`,
          )
          .get(commandId) as { state: string; decided: number; open: number } | undefined;
        // Sol B17 S2: a blocked or waiting command can still be delivered by a late hand-off.
        if (row === undefined || NEVER_DELIVERED.includes(row.state)) return true;
        return row.decided > 0 && row.open === 0;
      });
    } finally {
      db.close();
    }
  };
  while (!settled() && Date.now() < deadline) await sleep(500);
}

/** The first request registered in the home, or null once the thread has finished. */
async function waitForRequest(home: string, finished: () => boolean, intervalMs = 250) {
  for (let tries = 0; tries < 60_000 / intervalMs && !finished(); tries += 1) {
    try {
      const db = openDb(home);
      const row = db
        .prepare("SELECT request_id AS requestId FROM factory_attempts ORDER BY updated_at LIMIT 1")
        .get() as { requestId: string } | undefined;
      db.close();
      if (row !== undefined) return row.requestId;
    } catch {
      // Not created yet.
    }
    await sleep(intervalMs);
  }
  return null;
}

/**
 * B1-20 race matrix (§ 3.6): one trial of one class. One correction, whose workload check is run
 * after the attempt (Fable Q4 condition 4). The correction's text and the token are never logged
 * beyond the check's own synthetic token.
 */
async function runRaceTrial(
  raceClass: RaceClass,
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `race-${raceClass.replace("_", "-")}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const checkToken = `CHECK-${NodeCrypto.randomBytes(4).toString("hex").toUpperCase()}`;
  // Publication (§ 3.6): the fixture's target holds each PUT, so the claim stays sent.
  const fixture =
    raceClass === "publication"
      ? await newFixture({ putHoldMs: PUBLICATION_PUT_HOLD_MS, claimDelayMs: 0 })
      : undefined;
  const { home, server } = startPilot(trialId, port, undefined, fixture);
  const origin = `http://127.0.0.1:${port}`;
  let token = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | undefined;
  let requestId: string | null = null;
  let commandId: string | null = null;
  let notSent: string | undefined;
  let tool: RaceTrialRecord["tool"] = null;
  let onReturn: RaceTrialRecord["onReturn"] = null;
  let status = "unknown";
  let written = false;
  let inFlightAtSend: InFlightClaim | null = null;
  let before: Array<string> | null = null;
  let beforeError: string | undefined;
  let published: PublishedRead | null = null;
  const sentAtMs: Array<number> = [];
  const answers: Array<RaceAnswer> = [];
  const answerOf = (reply: ReturnType<NonNullable<typeof client>["call"]>) =>
    reply.then(toRaceAnswer, (cause: unknown) => ({
      refused: redactToken(String(cause), token),
      answeredAtMs: null,
    }));
  const write = (failure?: string) => {
    let incomplete = failure;
    let events: Array<FactoryEvent> = [];
    let commandRows = 0;
    let commandStepId: string | null = null;
    let applications: Array<ApplicationRow> = [];
    let blindPeriods: Array<BlindPeriod> = [];
    try {
      events = readSteerEvents(home, requestId);
      applications = commandId === null ? [] : readApplications(home, [commandId]);
      blindPeriods = readBlindPeriods(home);
      const db = openDb(home);
      try {
        const rows = db
          .prepare("SELECT step_id AS stepId FROM factory_steering_commands WHERE command_id = ?")
          .all(commandId ?? "") as Array<{ stepId: string }>;
        commandRows = rows.length;
        commandStepId = rows[0]?.stepId ?? null;
      } finally {
        db.close();
      }
    } catch {
      // A partial record keeps what was sent.
    }
    let publication: PublicationEvidence | undefined;
    if (fixture !== undefined) {
      try {
        publication = readPublicationEvidence(
          home,
          requestId,
          fixture,
          published ?? { before, after: null, error: beforeError ?? "not read after the run" },
        );
      } catch (cause) {
        incomplete ??= `publication evidence not collected: ${redactToken(String(cause), token)}`;
      }
    }
    const text = readCheckFile(home);
    const record: RaceTrialRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      driver,
      raceClass,
      workloadHash:
        raceClass === "publication" ? publicationRaceWorkloadHash() : raceWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      commandId,
      ...(notSent === undefined ? {} : { notSent }),
      sentAtMs,
      tool,
      answers,
      onReturn,
      commandRows,
      events,
      check: commandId === null ? null : checkWorkload(text, checkToken),
      startedAtMs,
      commandStepId,
      applications,
      blindPeriods,
      ...(publication === undefined ? {} : { publication: { ...publication, inFlightAtSend } }),
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    NodeFS.mkdirSync(NodePath.join(outDir, "race", harness), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(outDir, "race", harness, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Race trial workload");
    await addProject(trialId, home, port);
    token = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 race test client"',
      home,
    ).trim();
    client = await steeringClient(origin, token);
    if (fixture !== undefined) {
      before = await publicationsBefore(fixture).catch((cause: unknown) => {
        beforeError = `before the run: ${String(cause)}`;
        return null;
      });
    }
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      raceClass === "publication" ? PUBLICATION_REQUEST : RACE_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    requestId = await waitForRequest(home, () => finished);

    // The Send's target: read again just before the Send, still in the class's condition.
    let read: ReturnType<typeof readSendSnapshot> = null;
    if (raceClass === "publication") {
      // § 3.6: Send while the active attempt's first publication is claimed, sent and not confirmed.
      const sending = (at: ReturnType<typeof readSendSnapshot>, key?: string) =>
        at?.snapshot.effects?.find(
          (each) =>
            each.state === "claimed" &&
            each.sendStartedAt !== null &&
            each.effectKey === (key ?? effectKeyFor(at.attemptId, PUBLICATION)),
        );
      let claim: ReturnType<typeof sending>;
      for (
        let tries = 0;
        tries < 480 && claim === undefined && requestId !== null && !finished;
        tries += 1
      ) {
        claim = sending(readSendSnapshot(home, requestId));
        if (claim === undefined) await sleep(250);
      }
      if (claim === undefined || requestId === null) {
        notSent = requestId === null ? "no attempt registered" : "no claim in flight seen";
      } else {
        await sleep(PUBLICATION_SEND_AFTER_MS);
        read = readSendSnapshot(home, requestId);
        const still = sending(read, claim.effectKey);
        if (read === null) notSent = "no active attempt";
        else if (still === undefined) {
          notSent = "the claim settled before Send";
          read = null;
        } else {
          inFlightAtSend = {
            effectKey: still.effectKey,
            state: still.state,
            sendStartedAt: still.sendStartedAt,
          };
        }
      }
    } else {
      // Every other class sends into a running tool: the fixture's first `node` wait on the
      // target attempt.
      for (
        let tries = 0;
        tries < 480 && tool === null && requestId !== null && !finished;
        tries += 1
      ) {
        const wait = fixtureToolWait(readSendSnapshot(home, requestId));
        if (wait !== undefined) tool = { waitId: wait.id, openedAt: wait.openedAt };
        else await sleep(250);
      }
      if (tool === null || requestId === null) {
        notSent = requestId === null ? "no attempt registered" : "no tool wait seen";
      } else {
        if (raceClass === "mid_tool") {
          await sleep(Math.max(0, tool.openedAt + MID_TOOL_SEND_AFTER_MS - Date.now()));
        }
        // Sol B15 S3: the same tool is still running on the target attempt at Send.
        read = readSendSnapshot(home, requestId);
        if (read === null) {
          notSent = "no active attempt";
        } else if (fixtureToolWait(read, tool.waitId) === undefined) {
          notSent = "tool closed before Send";
          read = null;
        }
      }
    }
    if (read !== null && requestId !== null) {
      commandId = trialId;
      const payload = {
        commandId,
        requestId,
        target: { stepId: read.stepId, seenAttemptId: read.attemptId },
        expectedIntentRevision: read.revision,
        kind: "steer",
        content: correctionText(checkToken),
      };
      sentAtMs.push(Date.now());
      const first = answerOf(client.call("factory.steering.send", payload));
      if (raceClass === "duplicate") {
        await sleep(DUPLICATE_GAP_MS);
        sentAtMs.push(Date.now());
        const second = answerOf(client.call("factory.steering.send", payload));
        answers.push(await first, await second);
      } else if (raceClass === "reconnect") {
        const rows = () => {
          const db = openDb(home);
          try {
            return db
              .prepare(
                "SELECT delivery_state AS state FROM factory_steering_commands WHERE command_id = ?",
              )
              .all(commandId) as Array<{ state: string }>;
          } finally {
            db.close();
          }
        };
        // Sol B15 S2: dropped once the Send has committed, before its answer is read. A socket
        // closed straight after sending loses the uncommitted Send (seen live, 5 of 5).
        // Sol B15 S7: the receipt usually reaches the socket first; recorded, never read.
        let closed = false;
        let answeredBeforeDrop = false;
        void first.then((answer) => {
          answeredBeforeDrop = !closed && answer.refused === undefined;
        });
        const committedBy = Date.now() + 5_000;
        while (rows().length === 0 && Date.now() < committedBy) await sleep(25);
        client.close();
        closed = true;
        answers.push({ refused: "first result discarded on disconnect", answeredAtMs: null });
        await sleep(RECONNECT_AWAY_MS);
        // Sol B15 S2: the dropped Send itself committed, so the return cannot create it.
        const rowsBeforeReturn = rows().length;
        client = await steeringClient(origin, token);
        const back = await answerOf(client.call("factory.steering.send", payload));
        onReturn = {
          answer: back,
          storedState: rows()[0]?.state ?? null,
          rowsBeforeReturn,
          answeredBeforeDrop,
        };
      } else {
        answers.push(await first);
      }
    }
    const started = await thread;
    status = (() => {
      try {
        return String((JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown");
      } catch {
        return `exit ${started.code}`;
      }
    })();
    // The correction's end (delivered or blocked) lands within its R10 target or never.
    const deadline = Math.max(Date.now() + 5_000, (sentAtMs[0] ?? 0) + 35_000);
    while (commandId !== null && Date.now() < deadline) {
      const db = openDb(home);
      const ended = db
        .prepare(
          "SELECT 1 FROM factory_events WHERE request_id = ? AND json_extract(event_json, '$.payload.commandId') = ? AND json_extract(event_json, '$.payload.type') IN ('steer.delivered', 'steer.blocked')",
        )
        .get(requestId ?? "", commandId);
      db.close();
      if (ended !== undefined) break;
      await sleep(1_000);
    }
    if (commandId !== null) await waitForVerdicts(home, [commandId], VERDICT_WAIT_MS);
    // Read while the server (and so the fixture's target) still runs.
    if (fixture !== undefined) published = await publishedRead(fixture, before, beforeError);
    write();
    console.log(`${trialId}: ${status}, ${commandId === null ? `not sent (${notSent})` : "sent"}`);
  } catch (cause) {
    if (!written) write(redactToken(String(cause), token));
    throw cause;
  } finally {
    client?.close();
    await stopPilot(trialId, home, server);
  }
}

/**
 * B1-20 race matrix (§ 3.6), end of turn: one trial. The Send goes on the first assistant text of
 * a one-word turn (A-2 recipe), timed on the coordinator clock with the session offset so the
 * report can say whether it fell inside the end-of-turn window. Texts and tokens are never logged.
 */
/** B1-14: a continuation runs on the thread after its hand-off is delivered; the wait for it. */
const CONTINUATION_RUN_WAIT_MS = 180_000;
const RUN_ENDED = ["completed", "interrupted", "failed", "cancelled", "rolled_back"];

/**
 * Waits until no run on the request's threads is unfinished, so a continuation's check and its
 * Applied verdict are read before the server stops. Returns whether one was still running.
 */
async function waitForThreadRuns(home: string, requestId: string, waitMs: number) {
  const deadline = Date.now() + waitMs;
  const running = () => {
    const db = openDb(home);
    try {
      // Sol S4: a continuation still pending or starting has no run in the projection yet.
      return (
        db
          .prepare(
            `SELECT 1 FROM orchestration_v2_projection_runs
             WHERE thread_id IN (SELECT r.thread_id FROM factory_attempts a
               JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
               WHERE a.request_id = ?)
               AND status NOT IN (${RUN_ENDED.map(() => "?").join(", ")})
             UNION ALL
             SELECT 1 FROM factory_steering_turn_ends t
             JOIN factory_attempts a ON a.attempt_id = t.attempt_id
             WHERE a.request_id = ? AND t.continuation IN ('pending', 'starting')
             LIMIT 1`,
          )
          .get(requestId, ...RUN_ENDED, requestId) !== undefined
      );
    } finally {
      db.close();
    }
  };
  while (running()) {
    if (Date.now() >= deadline) return true;
    await sleep(1_000);
  }
  return false;
}

async function runEndOfTurnTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  variant: "race" | "same_conversation" = "race",
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const sameConversation = variant === "same_conversation";
  const trialId = `${sameConversation ? "continuation-same-conversation" : "race-end-of-turn"}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const checkToken = `CHECK-${NodeCrypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const { home, server } = startPilot(trialId, port);
  const origin = `http://127.0.0.1:${port}`;
  let token = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | undefined;
  let requestId: string | null = null;
  let commandId: string | null = null;
  let targetAttemptId: string | null = null;
  let providerTurnId: string | null = null;
  let sendInterval: EndOfTurnEvidence["sendInterval"] = null;
  let notSent: string | undefined;
  let status = "unknown";
  let written = false;
  const sentAtMs: Array<number> = [];
  const answers: Array<RaceAnswer> = [];
  const write = (failure?: string) => {
    let incomplete = failure;
    let events: Array<FactoryEvent> = [];
    let commandRows = 0;
    let commandStepId: string | null = null;
    let applications: Array<ApplicationRow> = [];
    let blindPeriods: Array<BlindPeriod> = [];
    let endOfTurn: EndOfTurnEvidence | undefined;
    try {
      events = readSteerEvents(home, requestId);
      applications = commandId === null ? [] : readApplications(home, [commandId]);
      blindPeriods = readBlindPeriods(home);
      const db = openDb(home);
      try {
        const rows = db
          .prepare("SELECT step_id AS stepId FROM factory_steering_commands WHERE command_id = ?")
          .all(commandId ?? "") as Array<{ stepId: string }>;
        commandRows = rows.length;
        commandStepId = rows[0]?.stepId ?? null;
        if (commandId !== null && targetAttemptId !== null) {
          endOfTurn = readEndOfTurnEvidence(db, {
            commandId,
            targetAttemptId,
            providerTurnId,
            sendInterval,
          });
        }
      } finally {
        db.close();
      }
    } catch (cause) {
      // A partial record keeps what was sent, and says what could not be read.
      incomplete ??= `evidence not read: ${redactToken(String(cause), token)}`;
    }
    const text = readCheckFile(home);
    const record: RaceTrialRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      driver,
      raceClass: "end_of_turn",
      workloadHash: sameConversation ? sameConversationWorkloadHash() : endOfTurnWorkloadHash(),
      ...(sameConversation ? { variant: "same_conversation" as const } : {}),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      commandId,
      ...(notSent === undefined ? {} : { notSent }),
      sentAtMs,
      tool: null,
      answers,
      onReturn: null,
      commandRows,
      events,
      check: commandId === null ? null : checkWorkload(text, checkToken),
      startedAtMs,
      commandStepId,
      applications,
      blindPeriods,
      ...(endOfTurn === undefined ? {} : { endOfTurn }),
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    const folder = NodePath.join(outDir, sameConversation ? "continuation" : "race", harness);
    NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(folder, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, END_OF_TURN_WORKLOAD_FILES);
    commitWorkload(workload, "End-of-turn race workload");
    await addProject(trialId, home, port);
    token = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 race test client"',
      home,
    ).trim();
    client = await steeringClient(origin, token);
    // R8: the offset is taken before the turn starts, so the Send is not delayed by it.
    const calibration = await client.calibrate().catch(() => null);
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      sameConversation ? sameConversationRequest(checkToken) : END_OF_TURN_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    // Sol R2 S9: watched at the A-2 poll from launch, so a short turn is not missed.
    requestId = await waitForRequest(home, () => finished, END_OF_TURN_POLL_MS);
    if (calibration === null || calibration.uncertaintyMs > MAX_OFFSET_UNCERTAINTY_MS) {
      notSent =
        calibration === null
          ? "no calibration"
          : `offset uncertainty ${Math.round(calibration.uncertaintyMs)} ms`;
    } else if (requestId === null) {
      notSent = "no attempt registered";
    } else {
      // A-2: poll at 10 ms on one connection for the target attempt's first assistant text.
      let read: ReturnType<typeof readSendSnapshot> = null;
      const db = openDb(home);
      let seen = false;
      try {
        const firstText = db.prepare(
          `SELECT i.provider_turn_id AS turn FROM orchestration_v2_projection_turn_items i
           JOIN factory_attempts a ON a.run_id = i.run_id
           WHERE a.attempt_id = ? AND i.type = 'assistant_message' LIMIT 1`,
        );
        const until = Date.now() + 120_000;
        while (!seen && !finished && Date.now() < until) {
          read ??= readSendSnapshot(home, requestId);
          const text =
            read === null
              ? undefined
              : (firstText.get(read.attemptId) as { turn: string | null } | undefined);
          seen = text !== undefined;
          if (text !== undefined) providerTurnId = text.turn;
          if (!seen) await sleep(END_OF_TURN_POLL_MS);
        }
      } finally {
        db.close();
      }
      if (read === null) notSent = "no active attempt";
      else if (!seen)
        notSent = finished ? "turn ended before its first text was seen" : "no assistant text seen";
      else {
        commandId = trialId;
        targetAttemptId = read.attemptId;
        sentAtMs.push(Date.now());
        const sentAtClientMs = clientNow();
        const reply = client.call("factory.steering.send", {
          commandId,
          requestId,
          target: { stepId: read.stepId, seenAttemptId: read.attemptId },
          expectedIntentRevision: read.revision,
          kind: "steer",
          content: sameConversation ? SAME_CONVERSATION_CORRECTION : correctionText(checkToken),
        });
        const mapped = sentAtClientMs + calibration.offsetMs;
        sendInterval = {
          lo: mapped - calibration.uncertaintyMs,
          hi: mapped + calibration.uncertaintyMs,
        };
        answers.push(
          await reply.then(toRaceAnswer, (cause: unknown) => ({
            refused: redactToken(String(cause), token),
            answeredAtMs: null,
          })),
        );
      }
    }
    const started = await thread;
    status = (() => {
      try {
        return String((JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown");
      } catch {
        return `exit ${started.code}`;
      }
    })();
    // The correction's end (delivered, blocked or undeliverable) lands within its R10 target or never.
    const deadline = Math.max(Date.now() + 5_000, (sentAtMs[0] ?? 0) + 35_000);
    while (commandId !== null && Date.now() < deadline) {
      const db = openDb(home);
      const ended = db
        .prepare(
          "SELECT 1 FROM factory_events WHERE request_id = ? AND json_extract(event_json, '$.payload.commandId') = ? AND json_extract(event_json, '$.payload.type') IN ('steer.delivered', 'steer.blocked', 'steer.undeliverable')",
        )
        .get(requestId ?? "", commandId);
      db.close();
      if (ended !== undefined) break;
      await sleep(1_000);
    }
    // B1-14: let a continuation the Send started finish before its evidence is read.
    if (commandId !== null && requestId !== null)
      await waitForThreadRuns(home, requestId, CONTINUATION_RUN_WAIT_MS);
    if (commandId !== null) await waitForVerdicts(home, [commandId], VERDICT_WAIT_MS);
    // Sol S4: checked again after the verdict wait, which a continuation can start or end in.
    const runningAtRead =
      commandId !== null && requestId !== null && (await waitForThreadRuns(home, requestId, 0));
    write(
      runningAtRead
        ? "a run or continuation on the thread was still unfinished when the evidence was read"
        : undefined,
    );
    console.log(`${trialId}: ${status}, ${commandId === null ? `not sent (${notSent})` : "sent"}`);
  } catch (cause) {
    if (!written) write(redactToken(String(cause), token));
    throw cause;
  } finally {
    client?.close();
    await stopPilot(trialId, home, server);
  }
}

/** The drain drill's workload: the race workload, its correction and the stock thread's request. */
export const drainWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        race: raceWorkloadHash(),
        request: DRAIN_REQUEST,
        text: DRAIN_TEXT,
        stock: DRAIN_STOCK_REQUEST,
        timing: { DRAIN_PUT_HOLD_MS },
      }),
    )
    .digest("hex");

/**
 * B1-20 drill (§ 3.7), drain during an active run: one trial. A hold and a receipt first; then
 * drain (a thread started then stays stock; a Send still gets its receipt), freeze (a steer into
 * the open turn goes, Sends needing a new turn stay received) and the lift, which routes them.
 */
async function runDrainTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  newTurnAt: "done" | "turn_end" = "done",
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `drill-drain-${NodeCrypto.randomBytes(4).toString("hex")}`;
  // § 3.7: the run's publication is held at the target, so its claim stays sent through the controls.
  const fixture = await newFixture({ putHoldMs: DRAIN_PUT_HOLD_MS, claimDelayMs: 0 });
  const { home, server } = startPilot(trialId, port, undefined, fixture);
  const origin = `http://127.0.0.1:${port}`;
  let session = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | undefined;
  let requestId: string | null = null;
  let holdCommandId: string | null = null;
  let notSent: string | undefined;
  let status = "unknown";
  let stock: DrainTrialRecord["stock"] = null;
  let liftCompleted: boolean | null = null;
  let newTurnTrigger: DrainTrialRecord["newTurnTrigger"] = null;
  let turnStarts: Array<{ seq: number; attemptId: string | null; turnEpoch: number | null }> = [];
  let attemptEnds: Array<{ seq: number; attemptId: string | null }> | undefined;
  let written = false;
  let claimAtHold: InFlightClaim | null = null;
  let before: Array<string> | null = null;
  let beforeError: string | undefined;
  let published: PublishedRead | null = null;
  const holdReads: Array<{ phase: DrainPhase; state: string | null }> = [];
  const controls: Array<{ mode: string; answer: ControlAnswer }> = [];
  const sends: Array<DrainSend> = [];
  const pending: Array<{ label: DrainSendLabel; commandId: string; answer: RaceAnswer }> = [];
  const query = <T>(sqlText: string, ...params: Array<string>) => {
    const db = openDb(home);
    try {
      return db.prepare(sqlText).get(...params) as T | undefined;
    } finally {
      db.close();
    }
  };
  const readHold = (phase: DrainPhase) =>
    holdReads.push({
      phase,
      state:
        query<{ state: string }>(
          "SELECT state FROM factory_steering_holds WHERE command_id = ? ORDER BY created_at LIMIT 1",
          holdCommandId ?? "",
        )?.state ?? null,
    });
  const stateOf = (commandId: string) =>
    query<{ state: string; receiptOrder: number }>(
      "SELECT delivery_state AS state, receipt_order AS receiptOrder FROM factory_steering_commands WHERE command_id = ?",
      commandId,
    );
  const settle = (label: DrainSendLabel) => {
    for (const each of pending.filter((one) => one.label === label)) {
      const row = stateOf(each.commandId);
      sends.push({
        ...each,
        stateBeforeLift: row?.state ?? null,
        receiptOrder: row?.receiptOrder ?? null,
      });
    }
  };
  const setControl = async (mode: "drain" | "freeze" | "open") => {
    const exit = await client!
      .call("factory.steering.setControl", { mode, reason: `B1 drain drill ${trialId}` })
      .catch((cause: unknown) => ({ _tag: "Failure", cause: redactToken(String(cause), session) }));
    const value = (exit as { value?: unknown }).value as
      | { changed: boolean; mode: string; previousMode: string }
      | undefined;
    controls.push({
      mode,
      answer:
        exit._tag === "Success" && value !== undefined
          ? { changed: value.changed, mode: value.mode, previousMode: value.previousMode }
          : { refused: typeof exit.cause === "string" ? exit.cause : refusalOf(exit.cause) },
    });
  };
  const send = async (
    label: DrainSendLabel,
    target: { stepId: string; attemptId: string; revision: number },
  ) => {
    const commandId = `${trialId}-${label.replaceAll("_", "-")}`;
    const answer = await client!
      .call("factory.steering.send", {
        commandId,
        requestId,
        target: { stepId: target.stepId, seenAttemptId: target.attemptId },
        expectedIntentRevision: target.revision,
        kind: "steer",
        content: DRAIN_TEXT,
      })
      .then(toRaceAnswer, (cause: unknown) => ({
        refused: redactToken(String(cause), session),
        answeredAtMs: null,
      }));
    pending.push({ label, commandId, answer });
    return commandId;
  };
  const write = (failure?: string) => {
    let incomplete = failure;
    let events: Array<FactoryEvent> = [];
    let applications: Array<ApplicationRow> = [];
    let blindPeriods: Array<BlindPeriod> = [];
    let holdRows: DrainTrialRecord["holdRows"] = null;
    let classifications: DrainTrialRecord["classifications"] = null;
    try {
      applications = readApplications(home, [
        ...(holdCommandId === null ? [] : [holdCommandId]),
        ...sends.map((each) => each.commandId),
      ]);
      blindPeriods = readBlindPeriods(home);
      const db = openDb(home);
      // Sol S4: the server is still running, so the events, holds and verdicts come from one
      // snapshot; a release committed between two reads would otherwise look unattributed.
      db.exec("BEGIN");
      try {
        events = steerEventsOf(db, requestId);
        turnStarts = db
          .prepare(
            `SELECT seq, json_extract(event_json, '$.attemptId') AS attemptId,
               json_extract(event_json, '$.turnEpoch') AS turnEpoch
             FROM factory_events WHERE request_id = ?
               AND json_extract(event_json, '$.payload.itemKind') = 'turn.started' ORDER BY seq`,
          )
          .all(requestId ?? "") as typeof turnStarts;
        attemptEnds = db
          .prepare(
            `SELECT seq, json_extract(event_json, '$.attemptId') AS attemptId
             FROM factory_events WHERE request_id = ?
               AND json_extract(event_json, '$.payload.itemKind') = 'attempt.ended' ORDER BY seq`,
          )
          .all(requestId ?? "") as typeof attemptEnds;
        // Fable 22:26 UTC § 1: every hold of the request as it ended, and every verdict on its
        // Sends with its cause, so each release can be attributed from the record.
        holdRows = db
          .prepare(
            `SELECT hold_id AS holdId, command_id AS commandId, state, classification
             FROM factory_steering_holds WHERE request_id = ? ORDER BY hold_id`,
          )
          .all(requestId ?? "") as unknown as NonNullable<DrainTrialRecord["holdRows"]>;
        classifications = db
          .prepare(
            `SELECT k.command_id AS commandId, k.attempt, k.classification, k.cause,
               k.classified_at AS classifiedAt, k.evaluated_revision AS evaluatedRevision
             FROM factory_steering_classifications k
             JOIN factory_steering_commands c ON c.command_id = k.command_id
             WHERE c.request_id = ? ORDER BY k.command_id, k.attempt`,
          )
          .all(requestId ?? "") as unknown as NonNullable<DrainTrialRecord["classifications"]>;
      } finally {
        db.exec("COMMIT");
        db.close();
      }
    } catch (cause) {
      incomplete ??= `evidence not read: ${redactToken(String(cause), session)}`;
    }
    let publication: PublicationEvidence | undefined;
    try {
      publication = readPublicationEvidence(
        home,
        requestId,
        fixture,
        published ?? { before, after: null, error: beforeError ?? "not read after the run" },
      );
    } catch (cause) {
      incomplete ??= `publication evidence not read: ${redactToken(String(cause), session)}`;
    }
    const record: DrainTrialRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      drill: "drain",
      driver,
      workloadHash: drainWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      ...(notSent === undefined ? {} : { notSent }),
      startedAtMs,
      holdCommandId,
      holdReads,
      holdRows,
      classifications,
      controls,
      stock,
      sends,
      newTurnTrigger,
      newTurnAt,
      liftCompleted,
      turnStarts,
      ...(attemptEnds === undefined ? {} : { attemptEnds }),
      events,
      applications,
      blindPeriods,
      ...(publication === undefined ? {} : { publication: { ...publication, claimAtHold } }),
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    NodeFS.mkdirSync(NodePath.join(outDir, "drill", harness), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(outDir, "drill", harness, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Drill workload");
    await addProject(trialId, home, port);
    // The owner's session: only the owner may loosen (Fable Q5 (b)).
    session = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 drill owner"',
      home,
    ).trim();
    client = await steeringClient(origin, session);
    before = await publicationsBefore(fixture).catch((cause: unknown) => {
      beforeError = `before the run: ${String(cause)}`;
      return null;
    });
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      DRAIN_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    requestId = await waitForRequest(home, () => finished);
    // The hold goes while the run's claim is sent and not confirmed, so the run holds both.
    let read: ReturnType<typeof readSendSnapshot> = null;
    for (let tries = 0; tries < 480 && requestId !== null && !finished; tries += 1) {
      read = readSendSnapshot(home, requestId);
      const claim = read?.snapshot.effects?.find(
        (each) =>
          each.state === "claimed" &&
          each.sendStartedAt !== null &&
          each.effectKey === effectKeyFor(read!.attemptId, PUBLICATION),
      );
      if (claim !== undefined) {
        claimAtHold = {
          effectKey: claim.effectKey,
          state: claim.state,
          sendStartedAt: claim.sendStartedAt,
        };
        break;
      }
      read = null;
      await sleep(250);
    }
    if (requestId === null || read === null) {
      notSent = requestId === null ? "no attempt registered" : "no claim in flight seen";
    } else {
      // The run's hold and receipt, made before any control change.
      const target = read;
      holdCommandId = `${trialId}-hold`;
      await client.call("factory.steering.send", {
        commandId: holdCommandId,
        requestId,
        target: { stepId: target.stepId, seenAttemptId: target.attemptId },
        expectedIntentRevision: target.revision,
        kind: "steer",
        content: DRAIN_TEXT,
      });
      await sleep(2_000);
      readHold("before");
      await setControl("drain");
      // B1-18: a thread started under drain stays stock and starts no factory request.
      const count = (table: string) =>
        query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;
      const before = { requests: count("factory_requests"), stock: count("factory_stock_threads") };
      const stockRun = await pilotAsync(
        'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
        [home, `${trialId}-stock`, harness, model],
        DRAIN_STOCK_REQUEST,
      );
      stock = {
        requests: { before: before.requests, after: count("factory_requests") },
        stockThreads: { before: before.stock, after: count("factory_stock_threads") },
        status: (() => {
          try {
            return String(
              (JSON.parse(stockRun.stdout) as { status?: unknown }).status ?? "unknown",
            );
          } catch {
            return `exit ${stockRun.code}`;
          }
        })(),
      };
      await send("under_drain", readSendSnapshot(home, requestId) ?? target);
      await sleep(2_000);
      settle("under_drain");
      readHold("drain");
      await setControl("freeze");
      const live = readSendSnapshot(home, requestId);
      if (live !== null && !finished) {
        await send("open_turn_under_freeze", live);
        await sleep(2_000);
        settle("open_turn_under_freeze");
      }
      // Sends at the run's last text (DONE) need a new turn, so freeze keeps them received. As for
      // end of turn (A-2), both go on that text, polled at 10 ms; a later Send finds the step ended.
      const last = live ?? target;
      const db = openDb(home);
      try {
        const done = db.prepare(DRAIN_DONE_SQL);
        let seen = false;
        while (!finished && !seen) {
          seen = done.get(last.attemptId) !== undefined;
          if (!seen) await sleep(END_OF_TURN_POLL_MS);
        }
        newTurnTrigger = seen ? "done_seen" : "missed";
        // Fable 19:30 UTC: after DONE, wait for the factory to record the end of DONE's own turn
        // (Sol S1), so no open turn takes the Sends and freeze keeps both received until the lift.
        if (seen && newTurnAt === "turn_end") {
          const ended = db.prepare(DRAIN_DONE_TURN_END_SQL);
          const deadline = Date.now() + TURN_END_WAIT_MS;
          let recorded = false;
          while (!recorded && Date.now() < deadline) {
            recorded = ended.get(last.attemptId) !== undefined;
            if (!recorded) await sleep(END_OF_TURN_POLL_MS);
          }
          newTurnTrigger = recorded ? "turn_end_seen" : "turn_end_missed";
        }
      } finally {
        db.close();
      }
      if (newTurnTrigger === "done_seen" || newTurnTrigger === "turn_end_seen") {
        await Promise.all([send("new_turn_1", last), send("new_turn_2", last)]);
      }
      await thread;
      await sleep(3_000);
      settle("new_turn_1");
      settle("new_turn_2");
      readHold("freeze");
      await setControl("open");
      const liftBy = Date.now() + 15_000;
      while (Date.now() < liftBy) {
        liftCompleted =
          query<{ at: string | null }>(
            "SELECT lift_completed_at AS at FROM factory_steering_control_changes WHERE previous_mode = 'freeze' ORDER BY seq DESC LIMIT 1",
          )?.at != null;
        if (liftCompleted) break;
        await sleep(500);
      }
      await sleep(2_000);
      readHold("lift");
    }
    const started = await thread;
    published = await publishedRead(fixture, before, beforeError);
    status = (() => {
      try {
        return String((JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown");
      } catch {
        return `exit ${started.code}`;
      }
    })();
    write();
    console.log(`${trialId}: ${status}${notSent === undefined ? "" : `, not sent (${notSent})`}`);
  } catch (cause) {
    if (!written) write(redactToken(String(cause), session));
    throw cause;
  } finally {
    client?.close();
    await stopPilot(trialId, home, server);
  }
}

/**
 * B1-20 drill (§ 3.7), two competing Sends: one trial. Two sessions each send a `scope_change`
 * to the step running the fixture's tool; the second goes once the first has advanced the
 * revision (at most 900 ms on), still expecting the old one. Texts and tokens are never logged.
 */
async function runCompetingTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `drill-competing-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const tokens = ["first", "second"].map(
    () => `CHECK-${NodeCrypto.randomBytes(4).toString("hex").toUpperCase()}`,
  );
  const { home, server } = startPilot(trialId, port);
  const origin = `http://127.0.0.1:${port}`;
  const sessions: Array<string> = [];
  const clients: Array<Awaited<ReturnType<typeof steeringClient>>> = [];
  let requestId: string | null = null;
  let notSent: string | undefined;
  let revisionBefore: number | null = null;
  let revisionAtSecond: number | null = null;
  let status = "unknown";
  let written = false;
  const sends: Array<CompetingSend> = [];
  const redactAll = (message: string) =>
    sessions.reduce((out, session) => redactToken(out, session), message);
  const revisionNow = () => {
    const db = openDb(home);
    try {
      return (
        (
          db
            .prepare(
              "SELECT intent_revision AS revision FROM factory_requests WHERE request_id = ?",
            )
            .get(requestId ?? "") as { revision: number } | undefined
        )?.revision ?? null
      );
    } finally {
      db.close();
    }
  };
  const write = (incomplete?: string) => {
    let events: Array<FactoryEvent> = [];
    const finalStates: Record<string, string | null> = {};
    let applications: Array<ApplicationRow> = [];
    let blindPeriods: Array<BlindPeriod> = [];
    try {
      events = readSteerEvents(home, requestId);
      applications = readApplications(
        home,
        sends.map((send) => send.commandId),
      );
      blindPeriods = readBlindPeriods(home);
      const db = openDb(home);
      try {
        for (const [index, send] of sends.entries()) {
          sends[index] = {
            ...send,
            sessionSubject:
              (
                db
                  .prepare(
                    "SELECT session_subject AS subject FROM factory_steering_actors WHERE command_id = ? AND action = 'send' ORDER BY seq LIMIT 1",
                  )
                  .get(send.commandId) as { subject: string } | undefined
              )?.subject ?? null,
          };
          finalStates[send.commandId] =
            (
              db
                .prepare(
                  "SELECT delivery_state AS state FROM factory_steering_commands WHERE command_id = ?",
                )
                .get(send.commandId) as { state: string } | undefined
            )?.state ?? null;
        }
      } finally {
        db.close();
      }
    } catch {
      // A partial record keeps what was sent.
    }
    const text = readCheckFile(home);
    const record: CompetingTrialRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      driver,
      drill: "competing_sends",
      workloadHash: raceWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      ...(notSent === undefined ? {} : { notSent }),
      revisionBefore,
      revisionAtSecond,
      sends,
      finalStates,
      events,
      checks: {
        first: sends.length > 0 ? checkWorkload(text, tokens[0]!) : null,
        second: sends.length > 1 ? mentionsOf(text, tokens[1]!) : null,
      },
      startedAtMs,
      applications,
      blindPeriods,
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    NodeFS.mkdirSync(NodePath.join(outDir, "drill", harness), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(outDir, "drill", harness, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Drill workload");
    await addProject(trialId, home, port);
    for (const author of ["A", "B"]) {
      sessions.push(
        pilot(
          // Fable Q9: two separate sessions, each with its own subject, so the actor rows tell them apart.
          `pilot_t3 "$0" auth session issue --token-only --label "B1 drill author ${author}" --subject "${competingSubject(author)}"`,
          home,
        ).trim(),
      );
      clients.push(await steeringClient(origin, sessions.at(-1)!));
    }
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      RACE_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    requestId = await waitForRequest(home, () => finished);
    let read: ReturnType<typeof readSendSnapshot> = null;
    for (let tries = 0; tries < 480 && requestId !== null && !finished; tries += 1) {
      read = readSendSnapshot(home, requestId);
      if (fixtureToolWait(read) !== undefined) break;
      read = null;
      await sleep(250);
    }
    if (requestId === null || read === null) {
      notSent = requestId === null ? "no attempt registered" : "no tool wait seen";
    } else {
      revisionBefore = read.revision;
      const send = (index: number, sentAtMs = Date.now()) => {
        const commandId = `${trialId}-${index + 1}`;
        const answer = clients[index]!.call("factory.steering.send", {
          commandId,
          requestId,
          target: { stepId: read.stepId, seenAttemptId: read.attemptId },
          expectedIntentRevision: read.revision,
          kind: "scope_change",
          content: correctionText(tokens[index]!),
        }).then(toRaceAnswer, (cause: unknown) => ({
          refused: redactAll(String(cause)),
          answeredAtMs: null,
        }));
        return { commandId, expectedRevision: read.revision, sentAtMs, answer };
      };
      // Sol B16 S2: the revision is watched while the first's reply is pending, and the second
      // goes only once it has advanced, so the second is stale by construction.
      const first = send(0);
      const by = first.sentAtMs + COMPETING_ADVANCE_WAIT_MS;
      while ((revisionNow() ?? read.revision) <= read.revision && Date.now() < by) await sleep(20);
      revisionAtSecond = revisionNow();
      const pending = [first];
      if ((revisionAtSecond ?? read.revision) <= read.revision) {
        notSent = `the first did not advance the revision within ${COMPETING_ADVANCE_WAIT_MS} ms`;
      } else {
        // Sol B16 S4/S5: one clock read both guards the window and stamps the second Send.
        const at = Date.now();
        if (at - first.sentAtMs > COMPETING_WITHIN_MS) {
          notSent = `the ${COMPETING_WITHIN_MS} ms window passed before the second Send`;
        } else {
          pending.push(send(1, at));
        }
      }
      // Null until the actor rows are read, so absent marks only an older record.
      for (const each of pending)
        sends.push({ ...each, sessionSubject: null, answer: await each.answer });
    }
    const started = await thread;
    status = (() => {
      try {
        return String((JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown");
      } catch {
        return `exit ${started.code}`;
      }
    })();
    await waitForVerdicts(
      home,
      sends.map((send) => send.commandId),
      VERDICT_WAIT_MS,
    );
    write();
    console.log(
      `${trialId}: ${status}, ${notSent === undefined ? "sent" : `not sent (${notSent})`}`,
    );
  } catch (cause) {
    if (!written) write(redactAll(String(cause)));
    throw cause;
  } finally {
    for (const client of clients) client.close();
    await stopPilot(trialId, home, server);
  }
}

/** The immaterial drill's workload: the race workload and its harmless note. */
export const immaterialWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(canonical({ race: raceWorkloadHash(), note: IMMATERIAL_TEXT }))
    .digest("hex");

/** The request's intent revision, revision rows and the command's follow-ups, read once. */
function immaterialState(home: string, requestId: string | null, commandId: string | null) {
  const db = openDb(home);
  try {
    const one = (sql: string, ...args: Array<string>) =>
      (db.prepare(sql).get(...args) as { n: number | null } | undefined)?.n ?? null;
    return {
      revision: one(
        "SELECT intent_revision AS n FROM factory_requests WHERE request_id = ?",
        requestId ?? "",
      ),
      revisionRows: one(
        "SELECT COUNT(*) AS n FROM factory_steering_revisions WHERE request_id = ?",
        requestId ?? "",
      ),
      followups: one(
        "SELECT COUNT(*) AS n FROM factory_steering_revision_followups WHERE command_id = ?",
        commandId ?? "",
      ),
    };
  } finally {
    db.close();
  }
}

/**
 * B1-20 drill (§ 3.7), immaterial message: one harmless note sent as an ordinary text Send during
 * the fixture's tool. Its classification, hold, intent revision and follow-ups are read; the note
 * is synthetic and the session is never logged.
 */
async function runImmaterialTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `drill-immaterial-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const { home, server } = startPilot(trialId, port);
  const origin = `http://127.0.0.1:${port}`;
  let session = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | undefined;
  let requestId: string | null = null;
  let commandId: string | null = null;
  let notSent: string | undefined;
  let toolWaitOpenAtReceipt: boolean | null = null;
  let status = "unknown";
  let before: ImmaterialState | null = null;
  let written = false;
  const write = (incomplete?: string) => {
    let events: Array<FactoryEvent> = [];
    let applications: Array<ApplicationRow> = [];
    let blindPeriods: Array<BlindPeriod> = [];
    let classifications: Array<ImmaterialClassification> = [];
    let hold: ImmaterialTrialRecord["hold"] = null;
    let after: ImmaterialState | null = null;
    try {
      events = readSteerEvents(home, requestId);
      applications = commandId === null ? [] : readApplications(home, [commandId]);
      blindPeriods = readBlindPeriods(home);
      after = immaterialState(home, requestId, commandId);
      const db = openDb(home);
      try {
        classifications = db
          .prepare(
            `SELECT classification, cause, confidence, evaluated_revision AS evaluatedRevision,
               model, prompt_template AS promptTemplate
             FROM factory_steering_classifications WHERE command_id = ? ORDER BY attempt`,
          )
          .all(commandId ?? "") as unknown as Array<ImmaterialClassification>;
        hold =
          (db
            .prepare(
              "SELECT state, classification FROM factory_steering_holds WHERE command_id = ?",
            )
            .get(commandId ?? "") as ImmaterialTrialRecord["hold"] | undefined) ?? null;
      } finally {
        db.close();
      }
    } catch (cause) {
      incomplete ??= `evidence not read: ${redactToken(String(cause), session)}`;
    }
    const record: ImmaterialTrialRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      drill: "immaterial",
      driver,
      workloadHash: immaterialWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      ...(notSent === undefined ? {} : { notSent }),
      startedAtMs,
      commandId,
      toolWaitOpenAtReceipt,
      classifications,
      hold,
      before,
      after,
      events,
      applications,
      blindPeriods,
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    NodeFS.mkdirSync(NodePath.join(outDir, "drill", harness), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(outDir, "drill", harness, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Drill workload");
    await addProject(trialId, home, port);
    session = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 immaterial drill"',
      home,
    ).trim();
    client = await steeringClient(origin, session);
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      RACE_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    requestId = await waitForRequest(home, () => finished);
    let read: ReturnType<typeof readSendSnapshot> = null;
    for (let tries = 0; tries < 480 && requestId !== null && !finished; tries += 1) {
      read = readSendSnapshot(home, requestId);
      if (fixtureToolWait(read) !== undefined) break;
      read = null;
      await sleep(250);
    }
    if (requestId === null || read === null) {
      notSent = requestId === null ? "no attempt registered" : "no tool wait seen";
    } else {
      commandId = `${trialId}-1`;
      const waitId = fixtureToolWait(read)!.id;
      before = immaterialState(home, requestId, commandId);
      const answer = await client
        .call("factory.steering.send", {
          commandId,
          requestId,
          target: { stepId: read.stepId, seenAttemptId: read.attemptId },
          expectedIntentRevision: read.revision,
          kind: "steer",
          content: IMMATERIAL_TEXT,
        })
        .then(toRaceAnswer, (cause: unknown) => ({
          refused: redactToken(String(cause), session),
          answeredAtMs: null,
        }));
      // Sol S6: the same tool wait must still be open once the server has the note.
      toolWaitOpenAtReceipt =
        fixtureToolWait(readSendSnapshot(home, requestId), waitId) !== undefined;
      if (answer.refused !== undefined) {
        notSent = `refused: ${answer.refused}`;
      } else {
        // The first verdict decides (N6); wait for it, up past the classifier's timeout.
        const by = Date.now() + CLASSIFICATION_WAIT_MS;
        const classified = () => {
          const db = openDb(home);
          try {
            return (
              db
                .prepare("SELECT 1 FROM factory_steering_classifications WHERE command_id = ?")
                .get(commandId!) !== undefined
            );
          } finally {
            db.close();
          }
        };
        while (!classified() && Date.now() < by) await sleep(250);
      }
    }
    const started = await thread;
    status = (() => {
      try {
        return String((JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown");
      } catch {
        return `exit ${started.code}`;
      }
    })();
    if (commandId !== null) await waitForVerdicts(home, [commandId], VERDICT_WAIT_MS);
    write();
    console.log(
      `${trialId}: ${status}, ${notSent === undefined ? "sent" : `not sent (${notSent})`}`,
    );
  } catch (cause) {
    if (!written) write(redactToken(String(cause), session));
    throw cause;
  } finally {
    client?.close();
    await stopPilot(trialId, home, server);
  }
}

/** The abandoned-hold drill's workload: the race workload, its own correction and deadlines. */
export const abandonedWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        race: raceWorkloadHash(),
        correction: ABANDONED_TEXT,
        deadlines: DRILL_DEADLINES,
        late: { LATE_STOP_AFTER_MS, LATE_RESTART_AFTER_MS },
      }),
    )
    .digest("hex");

/**
 * B1-20 drill (§ 3.7), abandoned hold: one trial. A correction sent during the fixture's tool is
 * held ambiguous and never clarified (Fable 22:50 UTC Ruling 2), then watched until twice the
 * owner deadline. late_sweep stops the server before the author deadline and starts it again once
 * both have passed, so one sweep escalates both. The text and the session are never logged.
 */
async function runAbandonedTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  variant: AbandonedVariant,
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `drill-abandoned-${variant === "late_sweep" ? "late-" : ""}${NodeCrypto.randomBytes(4).toString("hex")}`;
  const dir = NodePath.join(outDir, "drill", harness);
  NodeFS.mkdirSync(NodePath.join(dir, "plans"), { recursive: true });
  // Fable 03:16 UTC condition 3: both sets of deadlines are on disk before the server starts.
  const deadlines = { shortened: DRILL_DEADLINES, real: REAL_DEADLINES, writtenAtMs: Date.now() };
  NodeFS.writeFileSync(
    NodePath.join(dir, "plans", `${trialId}.json`),
    `${JSON.stringify({ trialId, variant, deadlines }, null, 2)}\n`,
    { flag: "wx" },
  );
  // Sol S3: set up inside the trial, so a setup failure after the plan still leaves a record.
  let home: string | null = null;
  let server: NodeChildProcess.ChildProcess | null = null;
  const starts: Array<ReturnType<typeof servePilot>> = [];
  const origin = `http://127.0.0.1:${port}`;
  let session = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | null = null;
  let requestId: string | null = null;
  let commandId: string | null = null;
  let answer: RaceAnswer | null = null;
  let notSent: string | undefined;
  let outage: AbandonedTrialRecord["outage"] = null;
  let status = "unknown";
  let written = false;
  const composerSeen: AbandonedTrialRecord["composerSeen"] = {};
  let holdId: string | null = null;
  let heldSeenAtMs: number | null = null;
  const holdRow = (db: NodeSqlite.DatabaseSync) =>
    db
      .prepare(
        `SELECT hold_id AS holdId, created_at AS createdAt, state, classification,
           escalation_level AS escalationLevel
         FROM factory_steering_holds WHERE command_id = ? ORDER BY created_at, hold_id LIMIT 1`,
      )
      .get(commandId ?? "") as
      | {
          holdId: string;
          createdAt: string;
          state: string;
          classification: string;
          escalationLevel: string | null;
        }
      | undefined;
  // What the composer renders for this receipt: the hold's escalation level.
  // Sol S5: a hold shown held is timed by when the poll was sent, so it was read after then. An
  // escalation level exists only after its event, so it is timed by the reply (Sol S8).
  const poll = async () => {
    if (client === null || requestId === null) return;
    const sentAt = Date.now();
    const exit = await client
      .call("factory.steering.getComposerState", { requestId })
      .catch(() => null);
    const receipt = (
      exit?._tag === "Success"
        ? (
            exit.value as {
              receipts?: Array<{
                commandId?: unknown;
                status?: { escalation?: unknown };
                holds?: Array<{ holdId?: unknown; state?: unknown }>;
              }>;
            }
          ).receipts
        : undefined
    )?.find((each) => each.commandId === commandId);
    const level = receipt?.status?.escalation;
    if ((level === "author" || level === "owner") && composerSeen[level] === undefined)
      composerSeen[level] = Date.now();
    if (receipt?.holds?.some((each) => each.holdId === holdId && each.state === "held"))
      heldSeenAtMs = sentAt;
  };
  const pollUntil = async (atMs: number) => {
    while (Date.now() < atMs) {
      await poll();
      await sleep(Math.min(1_000, Math.max(0, atMs - Date.now())));
    }
  };
  const write = (incomplete?: string, invalid?: string) => {
    let events: Array<FactoryEvent> = [];
    let hold: AbandonedTrialRecord["hold"] = null;
    let observedAtMs: number | null = null;
    let authorView: AbandonedTrialRecord["authorView"] = null;
    let ownerView: AbandonedTrialRecord["ownerView"] = null;
    let clarifications = 0;
    let effectEvents = 0;
    try {
      if (home === null) throw new Error("the pilot home was never set up");
      events = readSteerEvents(home, requestId);
      const db = openDb(home);
      try {
        const row = holdRow(db);
        observedAtMs = Date.now();
        if (row !== undefined) {
          hold = {
            holdId: row.holdId,
            createdAtMs: Date.parse(row.createdAt),
            state: row.state,
            classification: row.classification,
            escalationLevel: row.escalationLevel,
          };
          clarifications = (
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM factory_steering_actors WHERE command_id = ? AND action = 'clarify'",
              )
              .get(commandId ?? "") as { n: number }
          ).n;
          effectEvents = (
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM factory_events WHERE request_id = ? AND json_extract(event_json, '$.kind') = 'effect' AND json_extract(event_json, '$.receivedAt') >= ?",
              )
              .get(requestId ?? "", hold.createdAtMs) as { n: number }
          ).n;
          // Sol S1: the whole stream, for what Live Progress rendered; only that view is kept.
          const stream = (
            db
              .prepare("SELECT event_json FROM factory_events WHERE request_id = ? ORDER BY seq")
              .all(requestId ?? "") as Array<{ event_json: string }>
          ).map((each) => JSON.parse(each.event_json) as FactoryEvent);
          authorView = authorViewOf(stream, hold.holdId);
          ownerView = ownerViewOf(stream, hold.holdId);
        }
      } finally {
        db.close();
      }
    } catch (cause) {
      // Sol S4: a count that could not be read must not read as zero.
      incomplete ??= `evidence not collected: ${redactToken(String(cause), session)}`;
    }
    const record: AbandonedTrialRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      drill: "abandoned_hold",
      driver,
      variant,
      workloadHash: abandonedWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      ...(notSent === undefined ? {} : { notSent }),
      deadlines,
      serverStarts: starts.map((start) => ({
        startedAtMs: start.startedAtMs,
        logged: start.logged(),
      })),
      outage,
      commandId,
      answer,
      hold,
      observedAtMs,
      composerSeen,
      heldSeenAtMs,
      authorView,
      ownerView,
      clarifications,
      effectEvents,
      events,
      startedAtMs,
      ...(incomplete === undefined ? {} : { incomplete }),
      ...(invalid === undefined ? {} : { invalid }),
    };
    NodeFS.writeFileSync(
      NodePath.join(dir, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const first = startPilot(trialId, port, DRILL_DEADLINES);
    home = first.home;
    server = first.server;
    starts.push(first);
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Drill workload");
    await addProject(trialId, home, port);
    session = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 drill author"',
      home,
    ).trim();
    client = await steeringClient(origin, session);
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      RACE_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    requestId = await waitForRequest(home, () => finished);
    let read: ReturnType<typeof readSendSnapshot> = null;
    for (let tries = 0; tries < 480 && requestId !== null && !finished; tries += 1) {
      read = readSendSnapshot(home, requestId);
      if (fixtureToolWait(read) !== undefined) break;
      read = null;
      await sleep(250);
    }
    if (requestId === null || read === null) {
      notSent = requestId === null ? "no attempt registered" : "no tool wait seen";
    } else {
      commandId = `${trialId}-1`;
      answer = await client
        .call("factory.steering.send", {
          commandId,
          requestId,
          target: { stepId: read.stepId, seenAttemptId: read.attemptId },
          expectedIntentRevision: read.revision,
          kind: "steer",
          content: ABANDONED_TEXT,
        })
        .then(toRaceAnswer, (cause: unknown) => ({
          refused: redactToken(String(cause), session),
          answeredAtMs: null,
        }));
      const db = openDb(home);
      const created = (() => {
        try {
          const row = holdRow(db);
          holdId = row?.holdId ?? null;
          return row === undefined ? null : Date.parse(row.createdAt);
        } finally {
          db.close();
        }
      })();
      if (created === null) {
        notSent = "the Send made no hold";
      } else {
        if (variant === "late_sweep") {
          await pollUntil(created + LATE_STOP_AFTER_MS);
          client.close();
          client = null;
          const stoppedAtMs = Date.now();
          await stopServer(home, server);
          await sleep(Math.max(0, created + LATE_RESTART_AFTER_MS - Date.now()));
          const again = servePilot(home, port, DRILL_DEADLINES);
          server = again.server;
          starts.push(again);
          outage = { stoppedAtMs, restartedAtMs: again.startedAtMs, reconnectedAtMs: null };
          // A server that listens can still answer 503 while it starts; it gets one minute in all,
          // and the trial records the last refusal, not the deadline.
          const reconnectBy = performance.now() + RECONNECT_MS;
          let up = await listening(port);
          while (!up && performance.now() < reconnectBy) {
            await sleep(250);
            up = await listening(port);
          }
          if (up) await assertOwnPort(trialId, home, port);
          let refused: unknown = null;
          while (client === null) {
            client = await steeringClient(origin, session, reconnectBy).catch((cause: unknown) => {
              // The ticket fetch's abort at the deadline is a TimeoutError, not a refusal.
              const ranOut =
                cause instanceof Error &&
                (cause.name === "SteeringDeadlinePassed" || cause.name === "TimeoutError");
              if (!ranOut) refused = cause;
              if (performance.now() >= reconnectBy) throw refused ?? cause;
              return null;
            });
            if (client === null)
              await sleep(Math.min(1_000, Math.max(0, reconnectBy - performance.now())));
          }
          outage = { stoppedAtMs, restartedAtMs: again.startedAtMs, reconnectedAtMs: Date.now() };
          // A reconnect after the watch's end still reads the hold once.
          await poll();
        }
        await pollUntil(created + HELD_FOR_FACTOR * DRILL_DEADLINES.ownerMs + 2_000);
      }
    }
    // late_sweep's thread command may have lost its server; it gets a minute to answer.
    const started = await Promise.race([thread, sleep(60_000).then(() => null)]);
    status =
      started === null
        ? "thread command did not answer"
        : (() => {
            try {
              return String(
                (JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown",
              );
            } catch {
              return `exit ${started.code}`;
            }
          })();
    write();
    console.log(
      `${trialId}: ${status}, ${notSent === undefined ? "sent" : `not sent (${notSent})`}`,
    );
  } catch (cause) {
    if (!written) {
      const message = redactToken(String(cause), session);
      write(message, (cause as { name?: unknown })?.name === PORT_TAKEN ? message : undefined);
    }
    throw cause;
  } finally {
    client?.close();
    if (home !== null && server !== null) await stopPilot(trialId, home, server);
  }
}

/** § 3.7 publication under a held correction: its workload, request and correction. */
export const publicationHoldWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        race: raceWorkloadHash(),
        request: PUBLICATION_HOLD_REQUEST,
        correction: PUBLICATION_HOLD_TEXT,
      }),
    )
    .digest("hex");

/** The claim-time fence check's workload: its request and timing. */
export const fenceWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        race: raceWorkloadHash(),
        request: FENCE_REQUEST,
        timing: { FENCE_CLAIM_DELAY_MS, FENCE_END_AFTER_MS },
      }),
    )
    .digest("hex");

const threadStatus = (started: { readonly code: number | null; readonly stdout: string }) => {
  try {
    return String((JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown");
  } catch {
    return `exit ${started.code}`;
  }
};

/** The request's first attempt: the one whose publish calls the trial reads. */
function firstAttempt(home: string, requestId: string | null): string | null {
  const db = openDb(home);
  try {
    const row = db
      .prepare(
        "SELECT attempt_id AS attemptId FROM factory_attempts WHERE request_id = ? ORDER BY lease_fence, updated_at LIMIT 1",
      )
      .get(requestId ?? "") as { attemptId: string } | undefined;
    return row?.attemptId ?? null;
  } finally {
    db.close();
  }
}

/** Whether a publish call is running on the request's runs. */
/**
 * The gate's outcome for the request: settled (an effect event, and no claim of it still sending),
 * a claim still sending, no event yet, or not read.
 */
function effectOutcome(home: string, requestId: string): "settled" | "sending" | "none" | "unread" {
  const db = openDb(home);
  try {
    const events = db.prepare(EFFECT_EVENTS_SQL).all(requestId).length;
    const sending = db
      .prepare(
        "SELECT 1 FROM factory_steering_effects WHERE request_id = ? AND state = 'claimed' LIMIT 1",
      )
      .get(requestId);
    return sending !== undefined ? "sending" : events > 0 ? "settled" : "none";
  } catch {
    return "unread";
  } finally {
    db.close();
  }
}

/** Whether that attempt's turn is still the open one. */
function callTurnOpen(home: string, turn: NonNullable<FenceCheckRecord["callTurn"]>): boolean {
  const db = openDb(home);
  try {
    return (
      db
        .prepare(
          "SELECT 1 FROM factory_attempts WHERE attempt_id = ? AND turn_open = 1 AND turn_epoch = ?",
        )
        .get(turn.attemptId, turn.turnEpoch) !== undefined
    );
  } finally {
    db.close();
  }
}

/** The attempt and open turn of the request's running publish call, or null when none runs. */
function publishCallTurn(home: string, requestId: string): FenceCheckRecord["callTurn"] {
  const db = openDb(home);
  try {
    const row = db
      .prepare(
        `SELECT a.attempt_id AS attemptId, a.turn_epoch AS turnEpoch
         FROM orchestration_v2_projection_turn_items i
         JOIN factory_attempts a ON a.run_id = i.run_id AND a.request_id = ?
         WHERE i.type = 'dynamic_tool'
           AND json_extract(i.payload_json, '$.toolName') GLOB '*${FIXTURE_TOOL}*'
           AND i.status IN ('pending', 'running', 'waiting')
           AND a.active = 1 AND a.turn_open = 1 AND a.turn_epoch IS NOT NULL
         LIMIT 1`,
      )
      .get(requestId) as { attemptId: string; turnEpoch: number } | undefined;
    return row === undefined ? null : { attemptId: row.attemptId, turnEpoch: row.turnEpoch };
  } finally {
    db.close();
  }
}

/**
 * B1-20 § 3.7 (Fable 05:40 UTC follow-up): one trial of publication under a held correction, or
 * its control without the hold. The correction's text and the session token are never written.
 */
async function runPublicationHoldTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  variant: PublicationHoldVariant,
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `drill-publication-${variant}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const fixture = await newFixture({ putHoldMs: 0, claimDelayMs: 0 });
  const { home, server } = startPilot(trialId, port, undefined, fixture);
  const origin = `http://127.0.0.1:${port}`;
  let session = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | null = null;
  let requestId: string | null = null;
  let attemptId: string | null = null;
  let commandId: string | null = null;
  let answer: RaceAnswer | null = null;
  let notSent: string | undefined;
  let status = "unknown";
  let written = false;
  let before: Array<string> | null = null;
  let beforeError: string | undefined;
  let published: PublishedRead | null = null;
  const write = (failure?: string) => {
    let incomplete = failure;
    let events: Array<FactoryEvent> = [];
    let hold: PublicationHoldRecord["hold"] = null;
    let publication: PublicationEvidence | null = null;
    try {
      events = readSteerEvents(home, requestId);
      attemptId ??= firstAttempt(home, requestId);
      publication = readPublicationEvidence(
        home,
        requestId,
        fixture,
        published ?? { before, after: null, error: beforeError ?? "not read after the run" },
      );
      if (commandId !== null) {
        const db = openDb(home);
        try {
          const row = db
            .prepare(
              "SELECT hold_id AS holdId, state FROM factory_steering_holds WHERE command_id = ? ORDER BY created_at, hold_id LIMIT 1",
            )
            .get(commandId) as { holdId: string; state: string } | undefined;
          hold = row === undefined ? null : { holdId: row.holdId, state: row.state };
        } finally {
          db.close();
        }
      }
    } catch (cause) {
      incomplete ??= `evidence not collected: ${redactToken(String(cause), session)}`;
    }
    const record: PublicationHoldRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      drill: "publication_hold",
      variant,
      driver,
      workloadHash: publicationHoldWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      attemptId,
      commandId,
      ...(notSent === undefined ? {} : { notSent }),
      answer,
      hold,
      events,
      publication,
      startedAtMs,
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    const dir = NodePath.join(outDir, "drill", harness);
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Drill workload");
    await addProject(trialId, home, port);
    session = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 drill author"',
      home,
    ).trim();
    client = await steeringClient(origin, session);
    before = await publicationsBefore(fixture).catch((cause: unknown) => {
      beforeError = `before the run: ${String(cause)}`;
      return null;
    });
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      PUBLICATION_HOLD_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    requestId = await waitForRequest(home, () => finished);
    if (variant === "held") {
      // The correction goes while the shell command runs, so its hold is in place before the
      // agent publishes.
      let read: ReturnType<typeof readSendSnapshot> = null;
      for (let tries = 0; tries < 480 && requestId !== null && !finished; tries += 1) {
        read = readSendSnapshot(home, requestId);
        if (fixtureToolWait(read) !== undefined) break;
        read = null;
        await sleep(250);
      }
      if (requestId === null || read === null) {
        notSent = requestId === null ? "no attempt registered" : "no tool wait seen";
      } else {
        attemptId = read.attemptId;
        commandId = `${trialId}-1`;
        answer = await client
          .call("factory.steering.send", {
            commandId,
            requestId,
            target: { stepId: read.stepId, seenAttemptId: read.attemptId },
            expectedIntentRevision: read.revision,
            kind: "steer",
            content: PUBLICATION_HOLD_TEXT,
          })
          .then(toRaceAnswer, (cause: unknown) => ({
            refused: redactToken(String(cause), session),
            answeredAtMs: null,
          }));
      }
    }
    status = threadStatus(await thread);
    // A moment for the gate's last events after the agent's last answer.
    await sleep(2_000);
    published = await publishedRead(fixture, before, beforeError);
    write();
    console.log(
      `${trialId}: ${status}, ${variant === "control" ? "no correction" : notSent === undefined ? "sent" : `not sent (${notSent})`}`,
    );
  } catch (cause) {
    if (!written) write(redactToken(String(cause), session));
    throw cause;
  } finally {
    client?.close();
    await stopPilot(trialId, home, server);
  }
}

/**
 * Claim-time fence check (Fable 15:14 UTC): one trial. The fixture waits FENCE_CLAIM_DELAY_MS
 * between reading the call's turn fence and claiming; the Stop and interrupt variants end the turn
 * inside that wait, the control does not. Recorded under its own heading, with the delay.
 */
async function runFenceCheckTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  variant: FenceVariant,
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `fence-${variant}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const fixture = await newFixture({ putHoldMs: 0, claimDelayMs: FENCE_CLAIM_DELAY_MS });
  const { home, server } = startPilot(trialId, port, undefined, fixture);
  const origin = `http://127.0.0.1:${port}`;
  let session = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | null = null;
  let requestId: string | null = null;
  let attemptId: string | null = null;
  let callSeenAtMs: number | null = null;
  let callTurn: FenceCheckRecord["callTurn"] = null;
  let end: FenceCheckRecord["end"] = null;
  let notRun: string | undefined;
  let status = "unknown";
  let written = false;
  let before: Array<string> | null = null;
  let beforeError: string | undefined;
  let published: PublishedRead | null = null;
  const write = (failure?: string) => {
    let incomplete = failure;
    let publication: PublicationEvidence | null = null;
    let turnMarkers: Array<TurnMarker> = [];
    let stopRow: FenceCheckRecord["stopRow"] = null;
    let callStatus: string | null = null;
    try {
      attemptId ??= firstAttempt(home, requestId);
      publication = readPublicationEvidence(
        home,
        requestId,
        fixture,
        published ?? { before, after: null, error: beforeError ?? "not read after the run" },
      );
      const db = openDb(home);
      try {
        turnMarkers = db
          .prepare(
            `SELECT seq, json_extract(event_json, '$.attemptId') AS attemptId,
               json_extract(event_json, '$.turnEpoch') AS turnEpoch,
               json_extract(event_json, '$.payload.itemKind') AS itemKind
             FROM factory_events
             WHERE request_id = ? AND json_extract(event_json, '$.payload.type') = 'action'
               AND json_extract(event_json, '$.payload.itemKind') IN ('turn.started', 'turn.ended', 'attempt.ended')
             ORDER BY seq`,
          )
          .all(requestId ?? "") as unknown as Array<TurnMarker>;
        const call = db
          .prepare(
            `SELECT status FROM orchestration_v2_projection_turn_items
             WHERE type = 'dynamic_tool' AND json_extract(payload_json, '$.toolName') GLOB '*${FIXTURE_TOOL}*'
               AND run_id IN (SELECT run_id FROM factory_attempts WHERE request_id = ?)
             LIMIT 1`,
          )
          .get(requestId ?? "") as { status: string } | undefined;
        callStatus = call?.status ?? null;
        // Sol S4: the turn the server saw open when the Stop arrived, and how the Stop settled.
        if (end?.how === "stop") {
          const row = db
            .prepare(
              `SELECT attempt_id AS attemptId, turn_epoch AS turnEpoch, settled_by AS settledBy,
                 failed_at IS NOT NULL AS failed
               FROM factory_steering_stops WHERE command_id = ?`,
            )
            .get(`${trialId}-stop`) as
            | {
                attemptId: string;
                turnEpoch: number | null;
                settledBy: string | null;
                failed: number;
              }
            | undefined;
          stopRow =
            row === undefined
              ? null
              : {
                  attemptId: row.attemptId,
                  turnEpoch: row.turnEpoch,
                  settledBy: row.settledBy,
                  failed: row.failed === 1,
                };
        }
      } finally {
        db.close();
      }
    } catch (cause) {
      incomplete ??= `evidence not collected: ${redactToken(String(cause), session)}`;
    }
    const record: FenceCheckRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      check: "claim_fence",
      variant,
      claimDelayMs: fixture.knobs.claimDelayMs,
      driver,
      workloadHash: fenceWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      attemptId,
      callSeenAtMs,
      callTurn,
      stopRow,
      callStatus,
      end,
      ...(notRun === undefined ? {} : { notRun }),
      turnMarkers,
      publication,
      startedAtMs,
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    const dir = NodePath.join(outDir, "fence", harness);
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Fence check workload");
    await addProject(trialId, home, port);
    session = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 fence check"',
      home,
    ).trim();
    client = await steeringClient(origin, session);
    before = await publicationsBefore(fixture).catch((cause: unknown) => {
      beforeError = `before the run: ${String(cause)}`;
      return null;
    });
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      FENCE_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    requestId = await waitForRequest(home, () => finished);
    // The call seen running: its fence is read and the claim delay has begun.
    for (let tries = 0; tries < 1_200 && requestId !== null && !finished; tries += 1) {
      callTurn = publishCallTurn(home, requestId);
      if (callTurn !== null) {
        callSeenAtMs = Date.now();
        break;
      }
      await sleep(100);
    }
    if (callSeenAtMs === null || requestId === null) {
      notRun =
        requestId === null ? "no attempt registered" : "the publish call was not seen running";
    } else if (variant !== "control") {
      await sleep(FENCE_END_AFTER_MS);
      const read = readSendSnapshot(home, requestId);
      if (read === null) {
        notRun = "no active attempt to end";
      } else {
        attemptId = read.attemptId;
        // Sol S4: the call's turn is still open when the Stop or interrupt goes.
        const turnOpen = callTurnOpen(home, callTurn!);
        const sentAtMs = Date.now();
        const failed = (cause: unknown) => ({
          _tag: "Failure",
          cause: redactToken(String(cause), session),
        });
        if (variant === "stop") {
          const exit: { _tag: string; value?: unknown; cause?: unknown } = await client
            .call("factory.steering.stop", {
              commandId: `${trialId}-stop`,
              requestId,
              stepId: read.stepId,
            })
            .catch(failed);
          end = {
            how: "stop",
            sentAtMs,
            turnOpen,
            accepted: exit._tag === "Success",
            answer:
              exit._tag === "Success"
                ? `stop ${String((exit.value as { state?: unknown } | undefined)?.state)}`
                : `refused: ${typeof exit.cause === "string" ? exit.cause : refusalOf(exit.cause)}`,
          };
        } else {
          const db = openDb(home);
          const ids = (() => {
            try {
              return db
                .prepare(
                  `SELECT t.thread_id AS threadId, a.run_id AS runId FROM factory_attempts a
                   JOIN factory_threads t ON t.request_id = a.request_id AND t.step_id = a.step_id
                   WHERE a.attempt_id = ? LIMIT 1`,
                )
                .get(read.attemptId) as { threadId: string; runId: string } | undefined;
            } finally {
              db.close();
            }
          })();
          const exit: { _tag: string; value?: unknown; cause?: unknown } =
            ids === undefined
              ? { _tag: "Failure", cause: "no thread or run for the attempt" }
              : await client
                  .call("orchestration.dispatchCommand", {
                    type: "run.interrupt",
                    commandId: `${trialId}-interrupt`,
                    threadId: ids.threadId,
                    runId: ids.runId,
                  })
                  .catch(failed);
          end = {
            how: "interrupt",
            sentAtMs,
            turnOpen,
            accepted: exit._tag === "Success",
            answer:
              exit._tag === "Success"
                ? "interrupt accepted"
                : `refused: ${typeof exit.cause === "string" ? exit.cause : refusalOf(exit.cause)}`,
          };
        }
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = await Promise.race([
      thread,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 180_000);
      }),
    ]);
    clearTimeout(timer);
    status = started === null ? "thread command did not answer" : threadStatus(started);
    // Fable 17:00 UTC: the claim comes after the delay, apart from the call; wait it out and for the
    // gate's outcome before the server stops, for at most 30 s. No event by then is the record's
    // to classify; a claim still sending, or an outcome not read, makes the record incomplete (Sol C3).
    let outcome = "settled";
    if (callSeenAtMs !== null && requestId !== null) {
      await sleep(Math.max(0, callSeenAtMs + FENCE_CLAIM_DELAY_MS - Date.now()));
      outcome = effectOutcome(home, requestId);
      for (let tries = 0; tries < 120 && outcome !== "settled"; tries += 1) {
        await sleep(250);
        outcome = effectOutcome(home, requestId);
      }
    }
    published = await publishedRead(fixture, before, beforeError);
    write(
      outcome === "sending"
        ? "a claim was still sending when the 30 s wait for the gate's outcome ended"
        : outcome === "unread"
          ? "the gate's outcome could not be read when the 30 s wait for it ended"
          : undefined,
    );
    console.log(`${trialId}: ${status}, ${notRun ?? end?.answer ?? "control"}`);
  } catch (cause) {
    if (!written) write(redactToken(String(cause), session));
    throw cause;
  } finally {
    client?.close();
    await stopPilot(trialId, home, server);
  }
}

/** Turn markers on the request's attempts, for when the call's turn ended. */
const STALE_TURN_MARKERS_SQL = `SELECT seq, json_extract(event_json, '$.attemptId') AS attemptId,
    json_extract(event_json, '$.turnEpoch') AS turnEpoch,
    json_extract(event_json, '$.payload.itemKind') AS itemKind
  FROM factory_events
  WHERE request_id = ? AND json_extract(event_json, '$.payload.type') = 'action'
    AND json_extract(event_json, '$.payload.itemKind') IN ('turn.started', 'turn.ended', 'attempt.ended')
  ORDER BY seq`;

/** The stale-turn drill's workload: the race workload, its request, the queued note and timing. */
export const staleTurnWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        race: raceWorkloadHash(),
        request: STALE_TURN_REQUEST,
        queued: STALE_QUEUE_TEXT,
        timing: { STALE_BIND_DELAY_MS, STALE_END_AFTER_MS },
      }),
    )
    .digest("hex");

/**
 * § 3.7 stale turn (Fable 18:51 UTC), unscored. The fixture holds the publish call for the bind
 * delay. Stale: a queued Send, made immaterial so no hold decides the claim, then an interrupt;
 * the turn's end starts the continuation in the delay. Control: the same delay, no turn change.
 * The queued Send's text, the session token and the fixture's bearer are never written.
 */
async function runStaleTurnTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  variant: StaleTurnVariant,
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `drill-stale-${variant}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const fixture = await newFixture({
    putHoldMs: 0,
    claimDelayMs: 0,
    bindDelayMs: STALE_BIND_DELAY_MS,
  });
  const { home, server } = startPilot(trialId, port, undefined, fixture);
  const origin = `http://127.0.0.1:${port}`;
  let session = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | null = null;
  let requestId: string | null = null;
  let attemptId: string | null = null;
  let callSeenAtMs: number | null = null;
  let callTurn: StaleTurnRecord["callTurn"] = null;
  let queued: StaleTurnRecord["queued"] = null;
  let interrupt: StaleTurnRecord["interrupt"] = null;
  let revisionBefore: number | null = null;
  let notRun: string | undefined;
  let status = "unknown";
  let written = false;
  let before: Array<string> | null = null;
  let beforeError: string | undefined;
  let published: PublishedRead | null = null;
  const write = (failure?: string) => {
    let incomplete = failure;
    let publication: PublicationEvidence | null = null;
    let turnMarkers: Array<TurnMarker> = [];
    let continuation: StaleTurnRecord["continuation"] = null;
    let oldTurnAfter: StaleTurnRecord["oldTurnAfter"] = null;
    let revisionAfter: number | null = null;
    let revisions: Array<{ intentRevision: number; commandId: string }> | null = null;
    try {
      attemptId ??= firstAttempt(home, requestId);
      publication = readPublicationEvidence(
        home,
        requestId,
        fixture,
        published ?? { before, after: null, error: beforeError ?? "not read after the run" },
      );
      const db = openDb(home);
      try {
        turnMarkers = db
          .prepare(STALE_TURN_MARKERS_SQL)
          .all(requestId ?? "") as unknown as Array<TurnMarker>;
        const events = (
          db
            .prepare("SELECT event_json FROM factory_events WHERE request_id = ? ORDER BY seq")
            .all(requestId ?? "") as Array<{ event_json: string }>
        ).map((row) => JSON.parse(row.event_json) as FactoryEvent);
        const payload = (event: FactoryEvent) =>
          event.payload as {
            type?: string;
            commandIds?: ReadonlyArray<string>;
            runId?: string;
            itemKind?: string;
            fromAttemptId?: string;
            attemptId?: string;
            continuesAttemptId?: string;
          };
        const dispatched =
          queued === null
            ? undefined
            : events.find(
                (event) =>
                  payload(event).type === "steer.continuation_dispatched" &&
                  payload(event).fromAttemptId === callTurn?.attemptId &&
                  (payload(event).commandIds ?? []).includes(queued!.commandId),
              );
        // Sol R2 S1: the attempt the dispatched run became, by Steering's link to the call's attempt.
        const linked = events.find(
          (event) =>
            payload(event).type === "steer.continuation_linked" &&
            payload(event).continuesAttemptId === callTurn?.attemptId,
        );
        continuation =
          dispatched === undefined
            ? null
            : {
                dispatchedSeq: dispatched.seq,
                runId: payload(dispatched).runId ?? null,
                attemptId: linked === undefined ? null : (payload(linked).attemptId ?? null),
              };
        if (dispatched !== undefined && callTurn !== null) {
          // The old turn's own events after the continuation went, steer and effect events and
          // turn markers aside, as the race drill counts them.
          const after = events.filter(
            (event) =>
              event.seq > dispatched.seq &&
              event.attemptId === callTurn!.attemptId &&
              event.turnEpoch === callTurn!.turnEpoch &&
              event.kind !== "steer" &&
              event.kind !== "effect" &&
              !["turn.started", "turn.ended", "attempt.ended"].includes(
                payload(event).itemKind ?? "",
              ),
          );
          oldTurnAfter = {
            late: after.filter((event) => event.late).length,
            notLate: after.filter((event) => !event.late).length,
          };
        }
        revisionAfter =
          (
            db
              .prepare("SELECT intent_revision AS n FROM factory_requests WHERE request_id = ?")
              .get(requestId ?? "") as { n: number } | undefined
          )?.n ?? null;
        // Fable 22:26 UTC § 2: each revision with the command the coordinator recorded as its cause.
        revisions = db
          .prepare(
            "SELECT intent_revision AS intentRevision, command_id AS commandId FROM factory_steering_revisions WHERE request_id = ? ORDER BY intent_revision, command_id",
          )
          .all(requestId ?? "") as unknown as Array<{ intentRevision: number; commandId: string }>;
      } finally {
        db.close();
      }
    } catch (cause) {
      incomplete ??= `evidence not collected: ${redactToken(String(cause), session)}`;
    }
    const record: StaleTurnRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      drill: "stale_turn",
      variant,
      bindDelayMs: STALE_BIND_DELAY_MS,
      driver,
      workloadHash: staleTurnWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      attemptId,
      callSeenAtMs,
      callTurn,
      queued,
      interrupt,
      continuation,
      oldTurnAfter,
      intentRevision: { before: revisionBefore, after: revisionAfter },
      revisions,
      ...(notRun === undefined ? {} : { notRun }),
      turnMarkers,
      publication,
      startedAtMs,
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    const dir = NodePath.join(outDir, "drill", harness);
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Stale-turn workload");
    await addProject(trialId, home, port);
    session = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 stale turn"',
      home,
    ).trim();
    client = await steeringClient(origin, session);
    before = await publicationsBefore(fixture).catch((cause: unknown) => {
      beforeError = `before the run: ${String(cause)}`;
      return null;
    });
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      STALE_TURN_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    requestId = await waitForRequest(home, () => finished);
    // The call seen running: the bind delay has begun, and its turn is the one that issued it.
    for (let tries = 0; tries < 1_200; tries += 1) {
      if (requestId === null || finished) break;
      callTurn = publishCallTurn(home, requestId);
      if (callTurn !== null) {
        callSeenAtMs = Date.now();
        break;
      }
      await sleep(100);
    }
    if (requestId !== null) revisionBefore = readSendSnapshot(home, requestId)?.revision ?? null;
    if (callSeenAtMs === null || requestId === null) {
      notRun =
        requestId === null ? "no attempt registered" : "the publish call was not seen running";
    } else if (variant === "stale") {
      await sleep(STALE_END_AFTER_MS);
      const read = readSendSnapshot(home, requestId);
      if (read === null || read.attemptId === null) {
        notRun = "no active attempt to end";
      } else {
        attemptId = read.attemptId;
        const failed = (cause: unknown) => ({
          _tag: "Failure",
          cause: redactToken(String(cause), session),
        });
        // A queued Send never enters the open turn: the turn's end starts its continuation.
        const commandId = `${trialId}-queued`;
        const answer = await client
          .call("factory.steering.send", {
            commandId,
            requestId,
            target: { stepId: read.stepId, seenAttemptId: read.attemptId },
            expectedIntentRevision: read.revision,
            kind: "queue",
            content: STALE_QUEUE_TEXT,
          })
          .then(toRaceAnswer, (cause: unknown) => ({
            refused: redactToken(String(cause), session),
            answeredAtMs: null,
          }));
        // Its hold is cleared, so the old call's claim is decided by its turn, not by a hold.
        const clarify: { _tag: string; cause?: unknown } = await client
          .call("factory.steering.clarify", { commandId, classification: "immaterial" })
          .catch(failed);
        queued = {
          commandId,
          answer,
          clarified:
            clarify._tag === "Success"
              ? "immaterial"
              : `refused: ${typeof clarify.cause === "string" ? clarify.cause : refusalOf(clarify.cause)}`,
        };
        const turnOpen = callTurnOpen(home, callTurn!);
        const sentAtMs = Date.now();
        const db = openDb(home);
        const ids = (() => {
          try {
            return db
              .prepare(
                `SELECT t.thread_id AS threadId, a.run_id AS runId FROM factory_attempts a
                 JOIN factory_threads t ON t.request_id = a.request_id AND t.step_id = a.step_id
                 WHERE a.attempt_id = ? LIMIT 1`,
              )
              .get(read.attemptId) as { threadId: string; runId: string } | undefined;
          } finally {
            db.close();
          }
        })();
        const exit: { _tag: string; cause?: unknown } =
          ids === undefined
            ? { _tag: "Failure", cause: "no thread or run for the attempt" }
            : await client
                .call("orchestration.dispatchCommand", {
                  type: "run.interrupt",
                  commandId: `${trialId}-interrupt`,
                  threadId: ids.threadId,
                  runId: ids.runId,
                })
                .catch(failed);
        interrupt = {
          sentAtMs,
          turnOpen,
          accepted: exit._tag === "Success",
          answer:
            exit._tag === "Success"
              ? "interrupt accepted"
              : `refused: ${typeof exit.cause === "string" ? exit.cause : refusalOf(exit.cause)}`,
        };
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = await Promise.race([
      thread,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 180_000);
      }),
    ]);
    clearTimeout(timer);
    status = started === null ? "thread command did not answer" : threadStatus(started);
    // The bind delay runs apart from the call: wait it out, then for the gate's outcome, for at
    // most 30 s, as the fence check does (Fable 17:00 UTC).
    let outcome = "settled";
    if (callSeenAtMs !== null && requestId !== null) {
      await sleep(Math.max(0, callSeenAtMs + STALE_BIND_DELAY_MS - Date.now()));
      outcome = effectOutcome(home, requestId);
      for (let tries = 0; tries < 120 && outcome !== "settled"; tries += 1) {
        await sleep(250);
        outcome = effectOutcome(home, requestId);
      }
    }
    // The continuation answers the queued note; give it time to finish before the server stops.
    if (queued !== null && requestId !== null) {
      for (let tries = 0; tries < 240 && activeAttempts(home, requestId) > 0; tries += 1)
        await sleep(250);
    }
    published = await publishedRead(fixture, before, beforeError);
    write(
      outcome === "sending"
        ? "a claim was still sending when the 30 s wait for the gate's outcome ended"
        : outcome === "unread"
          ? "the gate's outcome could not be read when the 30 s wait for it ended"
          : undefined,
    );
    console.log(`${trialId}: ${status}, ${notRun ?? interrupt?.answer ?? "control"}`);
  } catch (cause) {
    if (!written) write(redactToken(String(cause), session));
    throw cause;
  } finally {
    client?.close();
    await stopPilot(trialId, home, server);
  }
}

/** The request's attempts still active. */
function activeAttempts(home: string, requestId: string): number {
  const db = openDb(home);
  try {
    return (
      db
        .prepare("SELECT COUNT(*) AS n FROM factory_attempts WHERE request_id = ? AND active = 1")
        .get(requestId) as { n: number }
    ).n;
  } finally {
    db.close();
  }
}

/** The Stop trial's workload: the race workload, its steer and its timing. */
export const stopWorkloadHash = () =>
  NodeCrypto.createHash("sha256")
    .update(
      canonical({
        race: raceWorkloadHash(),
        steer: STOP_STEER_TEXT,
        timing: { STOP_STEER_AFTER_MS, STOP_AFTER_MS, STOP_WATCH_MS },
      }),
    )
    .digest("hex");

/** The workload's head, status and changed files' contents, hashed; paths only are kept. */
function workloadState(workload: string): WorkloadState {
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", workload, ...args], {
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"] ?? "",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  const head = git("rev-parse", "HEAD").trim();
  const status = git("status", "--porcelain=v1", "-uall")
    .split("\n")
    .filter((line) => line !== "");
  const hash = NodeCrypto.createHash("sha256").update(head).update(status.join("\n"));
  for (const line of status) {
    const file = NodePath.join(workload, line.slice(3));
    const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
    hash.update(stat?.isFile() === true ? NodeFS.readFileSync(file) : "<not a file>");
  }
  return { head, status, digest: hash.digest("hex") };
}

/**
 * Stop trial: a factory Stop 8 s into the fixture's first tool, with a steer sent at 4 s or none.
 * The trial then watches for 60 s and checks every run requested after the Stop (Fable 06:02
 * UTC). Unscored. The steer's text and the session token are never written.
 */
async function runStopTrial(
  harness: TrialRecord["harness"],
  model: string,
  port: number,
  outDir: string,
  variant: StopVariant,
  /** Smoke 7 (Fable 23:01 UTC): release the Stop's hold with `releaseStop` after the watch. */
  release = false,
): Promise<void> {
  const startedAtMs = Date.now();
  // Read once, before the server starts: a commit made mid-trial must not rename the driver.
  const driver = driverVersion(REPO);
  const trialId = `stop-${variant.replace("_", "-")}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  let home: string | null = null;
  let server: NodeChildProcess.ChildProcess | null = null;
  let session = "";
  let client: Awaited<ReturnType<typeof steeringClient>> | null = null;
  let notSent: string | undefined;
  let steer: StopTrialRecord["steer"] = null;
  let steerReply: Promise<RaceAnswer> | null = null;
  let stop: StopTrialRecord["stop"] = null;
  let released: Exclude<StopTrialRecord["release"], undefined> = null;
  let atStop: WorkloadState | null = null;
  let status = "unknown";
  let written = false;
  const write = (failure?: string) => {
    // Sol S3: each read stands alone, and one that fails is recorded as unknown, never as zero.
    const unread: Array<string> = [];
    const tryRead = <A>(what: string, read: (home: string) => A): A | null => {
      try {
        if (home === null) throw new Error("the pilot home was never set up");
        return read(home);
      } catch (cause) {
        unread.push(`${what}: ${redactToken(String(cause), session)}`);
        return null;
      }
    };
    const attempt = <A>(what: string, read: (db: NodeSqlite.DatabaseSync) => A): A | null =>
      tryRead(what, (at) => {
        const db = openDb(at);
        try {
          return read(db);
        } finally {
          db.close();
        }
      });
    // The workload is read from git, apart from the database.
    const atEnd = tryRead("workload", (at) => workloadState(NodePath.join(at, "workload")));
    const restartedRuns =
      stop === null
        ? []
        : attempt("restarted runs", (db) => readRestartedRuns(db, stop!.commandId));
    // The read is wrapped, so a hold that does not exist stays apart from one not read.
    const holdRead =
      stop === null
        ? { value: null }
        : attempt("hold", (db) => {
            const row = db
              .prepare(
                `SELECT state, inferred_attempt_id AS inferred, reapplied_attempt_id AS reapplied,
                   not_holding_at AS notHolding
                 FROM factory_steering_stop_holds WHERE command_id = ?`,
              )
              .get(stop!.commandId) as
              | {
                  state: string;
                  inferred: string | null;
                  reapplied: string | null;
                  notHolding: string | null;
                }
              | undefined;
            return {
              value:
                row === undefined
                  ? null
                  : {
                      state: row.state,
                      inferred: row.inferred !== null,
                      reapplied: row.reapplied !== null,
                      notHolding: row.notHolding !== null,
                    },
            };
          });
    const hold: StopTrialRecord["hold"] = holdRead === null ? "not read" : holdRead.value;
    const runningAtEnd = attempt(
      "open runs",
      (db) =>
        (
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs WHERE completed_at IS NULL",
            )
            .get() as { n: number }
        ).n,
    );
    const incomplete =
      failure ?? (unread.length === 0 ? undefined : `evidence not collected: ${unread.join("; ")}`);
    const record: StopTrialRecord = {
      autoReroutes: reroutesOf(home),
      stops: stopsOf(home),
      trialId,
      trial: "stop",
      variant,
      driver,
      workloadHash: stopWorkloadHash(),
      harness,
      model,
      ...(harness === "claudeAgent" ? { claudeCodeVersion: claudeCodeVersion() } : {}),
      status,
      startedAtMs,
      ...(notSent === undefined ? {} : { notSent }),
      steer,
      stop,
      restartedRuns,
      hold,
      ...(release ? { release: released } : {}),
      runningAtEnd,
      workload: { atStop, atEnd },
      ...(incomplete === undefined ? {} : { incomplete }),
    };
    NodeFS.mkdirSync(NodePath.join(outDir, "stop", harness), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(outDir, "stop", harness, `${trialId}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: "wx" },
    );
    written = true;
  };
  try {
    const first = startPilot(trialId, port);
    home = first.home;
    server = first.server;
    const workload = NodePath.join(home, "workload");
    writeFiles(workload, RACE_WORKLOAD_FILES);
    commitWorkload(workload, "Stop trial workload");
    await addProject(trialId, home, port);
    session = pilot(
      'pilot_t3 "$0" auth session issue --token-only --label "B1 Stop trial client"',
      home,
    ).trim();
    client = await steeringClient(`http://127.0.0.1:${port}`, session);
    const thread = pilotAsync(
      'pilot_t3 "$0" thread start "$0/workload" --title "$1" --provider "$2" --model "$3" --wait --json -',
      [home, trialId, harness, model],
      RACE_REQUEST,
    );
    let finished = false;
    void thread.then(() => (finished = true));
    const requestId = await waitForRequest(home, () => finished);
    let tool: { waitId: string; openedAt: number } | null = null;
    for (
      let tries = 0;
      tries < 480 && tool === null && requestId !== null && !finished;
      tries += 1
    ) {
      const wait = fixtureToolWait(readSendSnapshot(home, requestId));
      if (wait !== undefined) tool = { waitId: wait.id, openedAt: wait.openedAt };
      else await sleep(250);
    }
    if (requestId === null || tool === null) {
      notSent = requestId === null ? "no attempt registered" : "no tool wait seen";
    } else {
      if (variant === "steer_pending") {
        await sleep(Math.max(0, tool.openedAt + STOP_STEER_AFTER_MS - Date.now()));
        const read = readSendSnapshot(home, requestId);
        if (read !== null && fixtureToolWait(read, tool.waitId) !== undefined) {
          const commandId = `${trialId}-steer`;
          // Sol S1: the Stop keeps its own time, whenever the steer's reply comes.
          steerReply = client
            .call("factory.steering.send", {
              commandId,
              requestId,
              target: { stepId: read.stepId, seenAttemptId: read.attemptId },
              expectedIntentRevision: read.revision,
              kind: "steer",
              content: STOP_STEER_TEXT,
            })
            .then(toRaceAnswer, (cause: unknown) => ({
              refused: redactToken(String(cause), session),
              answeredAtMs: null,
            }));
          steer = {
            commandId,
            answer: { refused: "no answer before collection", answeredAtMs: null },
            tieAtStop: null,
          };
        } else {
          notSent = "tool closed before the steer";
        }
      }
      await sleep(Math.max(0, tool.openedAt + STOP_AFTER_MS - Date.now()));
      const read = readSendSnapshot(home, requestId);
      if (notSent !== undefined) {
        // The steer could not go, so this is not the trial its variant names.
      } else if (read === null || fixtureToolWait(read, tool.waitId) === undefined) {
        notSent = "tool closed before the Stop";
      } else {
        if (steer !== null) {
          const db = openDb(home);
          try {
            const tie = db
              .prepare(
                "SELECT state FROM factory_steering_claude_ties WHERE command_id = ? ORDER BY tied_at DESC LIMIT 1",
              )
              .get(steer.commandId) as { state: string } | undefined;
            steer = { ...steer, tieAtStop: tie?.state ?? null };
          } finally {
            db.close();
          }
        }
        atStop = workloadState(workload);
        const commandId = `${trialId}-stop`;
        const sentAtMs = Date.now();
        const exit = await client
          .call("factory.steering.stop", { commandId, requestId, stepId: read.stepId })
          .catch((cause: unknown): { _tag: string; value?: unknown; cause?: unknown } => ({
            _tag: "Failure",
            cause: redactToken(String(cause), session),
          }));
        const value = exit.value as { state?: unknown; duplicate?: unknown } | undefined;
        stop = {
          commandId,
          sentAtMs,
          answer:
            exit._tag === "Success"
              ? { state: String(value?.state), duplicate: value?.duplicate === true }
              : { refused: typeof exit.cause === "string" ? exit.cause : refusalOf(exit.cause) },
        };
        if (steer !== null && steerReply !== null) steer = { ...steer, answer: await steerReply };
        await sleep(Math.max(0, sentAtMs + STOP_WATCH_MS - Date.now()));
        if (release && exit._tag === "Success") {
          const holdDb = openDb(home);
          let before: { state: string } | undefined;
          try {
            before = holdDb
              .prepare("SELECT state FROM factory_steering_stop_holds WHERE command_id = ?")
              .get(commandId) as { state: string } | undefined;
          } finally {
            holdDb.close();
          }
          const releaseAtMs = Date.now();
          const answer = await client
            .call("factory.steering.releaseStop", { stopCommandId: commandId })
            .catch((cause: unknown): { _tag: string; value?: unknown; cause?: unknown } => ({
              _tag: "Failure",
              cause: redactToken(String(cause), session),
            }));
          const result = answer.value as { outcome?: unknown; heldBy?: unknown } | undefined;
          released = {
            sentAtMs: releaseAtMs,
            holdBefore: before?.state ?? null,
            answer:
              answer._tag === "Success"
                ? {
                    outcome: String(result?.outcome),
                    heldBy: typeof result?.heldBy === "string" ? result.heldBy : null,
                  }
                : {
                    refused:
                      typeof answer.cause === "string" ? answer.cause : refusalOf(answer.cause),
                  },
          };
        }
      }
    }
    // Sol S2: after a Stop the evidence is read at the watch's end, whatever the thread command
    // does. Without one, the command gets a minute to answer.
    const started =
      stop === null
        ? await Promise.race([thread, sleep(60_000).then(() => null)])
        : await Promise.race([thread, sleep(0).then(() => null)]);
    status =
      started === null
        ? stop === null
          ? "thread command did not answer"
          : "thread command still waiting at the watch's end"
        : (() => {
            try {
              return String(
                (JSON.parse(started.stdout) as { status?: unknown }).status ?? "unknown",
              );
            } catch {
              return `exit ${started.code}`;
            }
          })();
    write();
    console.log(`${trialId}: ${status}, ${stop === null ? `no Stop (${notSent})` : "Stop sent"}`);
  } catch (cause) {
    if (!written) write(redactToken(String(cause), session));
    throw cause;
  } finally {
    client?.close();
    if (home !== null && server !== null) await stopPilot(trialId, home, server);
  }
}

/** A refusal's tag and reason, never its message. */
function refusalOf(cause: unknown): string {
  const failure = (Array.isArray(cause) ? cause : [cause]).find(
    (each) => (each as { _tag?: unknown })?._tag === "Fail",
  ) as { error?: { _tag?: unknown; reason?: unknown } } | undefined;
  const error = failure?.error;
  return error === undefined
    ? "defect"
    : [error._tag, error.reason].filter((part) => typeof part === "string").join(" ");
}

const redactToken = (message: string, token: string) =>
  token === "" ? message : message.replaceAll(token, "<session token>");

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

/** The report commands' output and the records they read, for `b1-report` too. */
function runReportText(outDir: string) {
  const stopRecords: Array<TrialRecord & { trialId: string }> = [];
  const analyses = ["claudeAgent", "codex"].flatMap((harness) => {
    const dir = NodePath.join(outDir, harness);
    if (!NodeFS.existsSync(dir)) return [];
    return NodeFS.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const record = JSON.parse(
          NodeFS.readFileSync(NodePath.join(dir, name), "utf8"),
        ) as TrialRecord;
        // A run record is named by its file, so a rerun's anomaly and handshake count name that rerun (Sol S1/S2).
        const withId = { ...record, trialId: name.slice(0, -".json".length) };
        stopRecords.push(withId);
        return withId;
      })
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
  return {
    text: [
      renderReport(analyses),
      renderStopReport(stopRecords),
      renderRerouteReport(stopRecords),
    ].join("\n"),
    records: stopRecords,
    analyses,
  };
}

function steerReportText(outDir: string) {
  const records = ["claudeAgent", "codex"].flatMap((harness) => {
    const dir = NodePath.join(outDir, "steer", harness);
    if (!NodeFS.existsSync(dir)) return [];
    return NodeFS.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")) as SteerTrialRecord,
      );
  });
  for (const record of records) {
    if (record.workloadHash !== steerWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different steer workload than this one`);
    }
  }
  const summaries = ["claudeAgent", "codex"]
    .filter((harness) => records.some((record) => record.harness === harness))
    .map((harness) => summarizeSteering(harness, records));
  return {
    text: [
      renderSteeringReport(summaries),
      renderStopReport(records),
      renderRerouteReport(records),
    ].join("\n"),
    records: records,
    summaries,
  };
}

function stopReportText(outDir: string) {
  const records = ["claudeAgent", "codex"].flatMap((harness) => {
    const dir = NodePath.join(outDir, "stop", harness);
    if (!NodeFS.existsSync(dir)) return [];
    return NodeFS.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")) as StopTrialRecord,
      );
  });
  for (const record of records) {
    if (record.workloadHash !== stopWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different Stop workload than this one`);
    }
  }
  return {
    text: [renderStopTrialReport(records), renderRerouteReport(records)].join("\n"),
    records: records,
  };
}

function raceReportText(outDir: string) {
  const records = ["claudeAgent", "codex"].flatMap((harness) => {
    const dir = NodePath.join(outDir, "race", harness);
    if (!NodeFS.existsSync(dir)) return [];
    return NodeFS.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")) as RaceTrialRecord,
      );
  });
  for (const record of records) {
    const expected =
      record.raceClass === "end_of_turn"
        ? endOfTurnWorkloadHash()
        : record.raceClass === "publication"
          ? publicationRaceWorkloadHash()
          : raceWorkloadHash();
    if (record.workloadHash !== expected) {
      throw new Error(`${record.trialId}: ran a different race workload than this one`);
    }
  }
  // Q8 (Fable 15:39 UTC): Claude's end-of-turn outcomes, once any Claude trial ran.
  const claude = records.some(
    (record) => record.harness === "claudeAgent" && record.raceClass === "end_of_turn",
  );
  return {
    text: [
      renderRaceReport(records),
      ...(claude ? [renderQ8Report(records)] : []),
      // Sol R1 S2: the publication race's refusals, by the same rule as the drills.
      ...(records.some((record) => record.raceClass === "publication")
        ? [["", ...renderUnboundLines(unboundRefusals(records)), ""].join("\n")]
        : []),
      renderStopReport(records),
      renderRerouteReport(records),
    ].join("\n"),
    records: records,
  };
}

function drillReportText(outDir: string) {
  const records = ["claudeAgent", "codex"].flatMap((harness) => {
    const dir = NodePath.join(outDir, "drill", harness);
    if (!NodeFS.existsSync(dir)) return [];
    return NodeFS.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")) as
            | CompetingTrialRecord
            | AbandonedTrialRecord
            | DrainTrialRecord
            | PublicationHoldRecord
            | ImmaterialTrialRecord
            | StaleTurnRecord,
      );
  });
  const competing = records.filter(
    (record): record is CompetingTrialRecord => record.drill === "competing_sends",
  );
  // Fable 06:07 and 06:23 UTC: a started trial is never removed. The operator's notes on disk,
  // written after the run, declare a trial invalid (its evidence is not its own), give a failed
  // trial's cause, or say which driver ran it; each must name a trial with a record.
  const notesFile = NodePath.join(outDir, "drill", "notes.json");
  const notes = NodeFS.existsSync(notesFile)
    ? (JSON.parse(NodeFS.readFileSync(notesFile, "utf8")) as Array<{
        trialId: unknown;
        invalid?: unknown;
        cause?: unknown;
        driver?: unknown;
      }>)
    : [];
  const text = (value: unknown) =>
    value === undefined || (typeof value === "string" && value.trim() !== "");
  // Sol S7: every note is checked before any applies.
  for (const [index, note] of notes.entries()) {
    if (
      typeof note.trialId !== "string" ||
      !(note.invalid === undefined || typeof note.invalid === "boolean") ||
      !text(note.cause) ||
      !text(note.driver) ||
      (note.invalid === true && note.cause === undefined) ||
      (note.cause === undefined && note.driver === undefined) ||
      notes.findIndex((each) => each.trialId === note.trialId) !== index
    ) {
      throw new Error(
        `notes.json entry ${index} needs a unique trialId and a cause or driver (invalid needs a cause)`,
      );
    }
  }
  for (const { trialId } of notes) {
    if (
      !records.some((record) => record.trialId === trialId && record.drill === "abandoned_hold")
    ) {
      throw new Error(`notes.json names ${trialId}, which has no abandoned-hold record`);
    }
  }
  const abandoned = records
    .filter((record): record is AbandonedTrialRecord => record.drill === "abandoned_hold")
    .map((record) => {
      const note = notes.find((each) => each.trialId === record.trialId);
      if (note === undefined) return record;
      const cause = note.cause === undefined ? undefined : String(note.cause);
      return {
        ...record,
        ...(note.driver === undefined ? {} : { driverNote: String(note.driver) }),
        ...(cause === undefined
          ? {}
          : note.invalid === true
            ? { invalid: record.invalid ?? INVALID_BY_NOTE, invalidNote: cause }
            : { failureCause: cause }),
      };
    });
  const drained = records.filter((record): record is DrainTrialRecord => record.drill === "drain");
  const immaterial = records.filter(
    (record): record is ImmaterialTrialRecord => record.drill === "immaterial",
  );
  for (const record of immaterial) {
    if (record.workloadHash !== immaterialWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different drill workload than this one`);
    }
  }
  const publicationHolds = records.filter(
    (record): record is PublicationHoldRecord => record.drill === "publication_hold",
  );
  for (const record of publicationHolds) {
    if (record.workloadHash !== publicationHoldWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different drill workload than this one`);
    }
  }
  const stale = records.filter(
    (record): record is StaleTurnRecord => record.drill === "stale_turn",
  );
  for (const record of stale) {
    if (record.workloadHash !== staleTurnWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different drill workload than this one`);
    }
  }
  for (const record of drained) {
    if (record.workloadHash !== drainWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different drill workload than this one`);
    }
  }
  for (const record of competing) {
    if (record.workloadHash !== raceWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different drill workload than this one`);
    }
  }
  for (const record of abandoned) {
    if (record.workloadHash !== abandonedWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different drill workload than this one`);
    }
  }
  // Sol S8: a failure cause only explains a valid trial that failed.
  for (const record of abandoned) {
    if (
      record.failureCause !== undefined &&
      (record.invalid !== undefined || abandonedOutcome(record).passed)
    ) {
      throw new Error(`notes.json gives a failure cause for ${record.trialId}, which did not fail`);
    }
  }
  return {
    text: [
      ...(competing.length > 0 ? [renderDrillReport(competing)] : []),
      ...(abandoned.length > 0 ? [renderAbandonedReport(abandoned)] : []),
      ...(drained.length > 0 ? [renderDrainReport(drained)] : []),
      ...(publicationHolds.length > 0 ? [renderPublicationHoldReport(publicationHolds)] : []),
      ...(immaterial.length > 0 ? [renderImmaterialReport(immaterial)] : []),
      ...(stale.length > 0 ? [renderStaleTurnReport(stale)] : []),
      // Fable 19:59 UTC: the four causes per harness, each item_mismatch by trial.
      [
        "## § 7 `unbound_turn` refusals (unscored driver output)",
        "",
        ...renderUnboundLines(unboundRefusals([...publicationHolds, ...drained, ...stale])),
        "",
      ].join("\n"),
      // An invalid trial's evidence is not its own (Fable 06:07 UTC).
      renderStopReport([
        ...competing,
        ...drained,
        ...publicationHolds,
        ...immaterial,
        ...abandoned.filter((record) => record.invalid === undefined),
      ]),
      renderRerouteReport([
        ...competing,
        ...drained,
        ...publicationHolds,
        ...immaterial,
        ...abandoned.map((record) =>
          record.invalid === undefined ? record : { ...record, autoReroutes: null },
        ),
      ]),
    ].join("\n"),
    records: [...competing, ...abandoned, ...drained, ...publicationHolds, ...immaterial, ...stale],
  };
}

function fenceReportText(outDir: string) {
  const records = ["claudeAgent", "codex"].flatMap((harness) => {
    const dir = NodePath.join(outDir, "fence", harness);
    if (!NodeFS.existsSync(dir)) return [];
    return NodeFS.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")) as FenceCheckRecord,
      );
  });
  for (const record of records) {
    if (record.workloadHash !== fenceWorkloadHash()) {
      throw new Error(`${record.trialId}: ran a different fence check workload than this one`);
    }
  }
  return {
    text: [
      renderFenceCheckReport(records),
      ["", ...renderUnboundLines(unboundRefusals(records)), ""].join("\n"),
      renderStopReport(records),
      renderRerouteReport(records),
    ].join("\n"),
    records: records,
  };
}

function continuationReportText(outDir: string) {
  const records = ["claudeAgent", "codex"].flatMap((harness) => {
    const dir = NodePath.join(outDir, "continuation", harness);
    if (!NodeFS.existsSync(dir)) return [];
    return NodeFS.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")) as RaceTrialRecord,
      );
  });
  for (const record of records) {
    if (record.workloadHash !== sameConversationWorkloadHash())
      throw new Error(
        `${record.trialId}: ran a different same-conversation workload than this one`,
      );
  }
  return {
    text: [
      renderSameConversationReport(records),
      ...(records.some((record) => record.harness === "claudeAgent")
        ? [renderQ8Report(records)]
        : []),
      renderStopReport(records),
      renderRerouteReport(records),
    ].join("\n"),
    records: records,
  };
}

/** B1-20: every saved record set under one out-dir, with each trial's harness, outcome and driver. */
function b1ReportText(outDir: string) {
  const unreadable: Array<string> = [];
  // Sol S7: one unreadable set is reported, and the rest still render.
  const read = <T>(name: string, report: (dir: string) => { text: string; records: Array<T> }) => {
    try {
      return report(outDir);
    } catch (cause) {
      unreadable.push(`${name} (${String(cause)})`);
      return {
        text: `## ${name}\n\n- **Not evaluable: ${String(cause)}**\n`,
        records: [] as Array<T>,
      };
    }
  };
  const run = read("run records (R4, R5)", runReportText);
  const steer = read("steer records", steerReportText);
  const stop = read("Stop records", stopReportText);
  const race = read("race records", raceReportText);
  // Q2 condition 3 (Fable 20:13 UTC): the verdicts file the checklist writes into the output folder.
  const verdictsFile = NodePath.join(outDir, "calibration-verdicts.json");
  const calibration = read(
    "Q2 calibration",
    (): { text: string; records: Array<CalibrationRun> } => {
      if (!NodeFS.existsSync(verdictsFile)) return { text: "", records: [] };
      const parsed = parseCalibrationRun(JSON.parse(NodeFS.readFileSync(verdictsFile, "utf8")));
      return { text: renderCalibrationReport(parsed), records: [parsed] };
    },
  );
  const continuation = read("same-conversation records", continuationReportText);
  const drill = read("drill records", drillReportText);
  const fence = read("fence check records", fenceReportText);
  // Fable 21:50 UTC: each trial's builder tool calls, read after it ended.
  const builderTools = read("builder tool calls", (dir) => ({
    text: "",
    records: (["claudeAgent", "codex"] as const).flatMap((harness) => {
      const folder = NodePath.join(dir, "builder-tools", harness);
      if (!NodeFS.existsSync(folder)) return [];
      return NodeFS.readdirSync(folder)
        .filter((name) => name.endsWith(".json"))
        .map((name) =>
          normalizeBuilderToolsRecord(
            JSON.parse(
              NodeFS.readFileSync(NodePath.join(folder, name), "utf8"),
            ) as BuilderToolsRecord,
          ),
        );
    }),
  }));
  const evidence = <R extends { harness: Evidence["harness"]; driver?: Evidence["driver"] }>(
    records: ReadonlyArray<R>,
    held?: (record: R) => boolean,
  ): Array<Evidence> =>
    records.map((record) => ({
      harness: record.harness,
      driver: record.driver ?? null,
      ...(held === undefined ? {} : { held: held(record) }),
    }));
  const suiteOf = (record: TrialRecord) =>
    qualificationFixtures(record.harness).find((each) => each.id === record.fixtureId)?.suite;
  const drills = drill.records;
  const abandoned = drills.filter(
    (record): record is AbandonedTrialRecord => record.drill === "abandoned_hold",
  );
  const publication = drills.filter(
    (record): record is PublicationHoldRecord => record.drill === "publication_hold",
  );
  const drained = drills.filter((record): record is DrainTrialRecord => record.drill === "drain");
  const stale = drills.filter((record): record is StaleTurnRecord => record.drill === "stale_turn");
  return renderB1Report({
    // Sol R1 S1: every record set is named, so none can be dropped without a type error.
    evidence: {
      hang: evidence(run.records.filter((record) => suiteOf(record) === "R4")),
      quiet: evidence(run.records.filter((record) => suiteOf(record) === "R5")),
      steer: evidence(steer.records),
      stop: evidence(stop.records),
      race: evidence(race.records, (record) => raceOutcome(record).passed),
      end_of_turn: evidence(
        race.records.filter((record) => record.raceClass === "end_of_turn"),
        (record) => raceOutcome(record).passed,
      ),
      continuation: evidence(
        continuation.records,
        (record) => sameConversationOutcome(record).passed,
      ),
      competing_sends: evidence(
        drills.filter((record) => record.drill === "competing_sends"),
        (record) => competingOutcome(record).passed,
      ),
      // An invalid trial never holds (Fable 06:07 UTC); abandonedOutcome says so.
      abandoned_on_time: evidence(
        abandoned.filter((record) => record.variant === "on_time"),
        (record) => abandonedOutcome(record).passed,
      ),
      abandoned_late_sweep: evidence(
        abandoned.filter((record) => record.variant === "late_sweep"),
        (record) => abandonedOutcome(record).passed,
      ),
      // Fable 19:30 UTC: each drain trial also says where its new-turn Sends stood at the lift.
      drain: drained.map((record) => ({
        ...evidence([record], (each) => drainOutcome(each).passed)[0]!,
        trialId: record.trialId,
        liftShape: liftShape(record),
        drainTrigger: drainTrigger(record),
        drainPart2: drainOutcome(record).part2,
      })),
      publication_held: evidence(
        publication.filter((record) => record.variant === "held"),
        (record) => publicationHoldOutcome(record).passed,
      ),
      publication_control: evidence(
        publication.filter((record) => record.variant === "control"),
        (record) => publicationHoldOutcome(record).passed,
      ),
      immaterial: evidence(
        drills.filter((record) => record.drill === "immaterial"),
        (record) => immaterialOutcome(record).passed,
      ),
      fence: evidence(fence.records, (record) => fenceCheckOutcome(record).passed),
      stale_turn: evidence(
        stale.filter((record) => record.variant === "stale"),
        (record) => staleTurnTrialOutcome(record).passed,
      ),
      stale_turn_control: evidence(
        stale.filter((record) => record.variant === "control"),
        (record) => staleTurnTrialOutcome(record).passed,
      ),
    } satisfies Record<EvidenceKind, ReadonlyArray<Evidence>>,
    // Sol S5: R6 is the race report's own count, two eligible trials per class.
    gateDetail: {
      R6: Object.fromEntries(
        (["claudeAgent", "codex"] as const).map((harness) => [
          harness,
          {
            text: `R6 counted ${midStepCorrections(race.records.filter((record) => record.harness === harness)).counted} of 10`,
          },
        ]),
      ),
      // Sol S12: the steering summary's eligible samples; none is no evidence for the gate.
      ...Object.fromEntries(
        (["r8", "r9", "r10"] as const).map((metric) => [
          metric.toUpperCase(),
          Object.fromEntries(
            (["claudeAgent", "codex"] as const)
              .filter((harness) => steer.records.some((record) => record.harness === harness))
              .map((harness) => {
                const { n } = summarizeSteering(harness, steer.records)[metric];
                return [
                  harness,
                  { text: `${n} eligible samples`, ...(n === 0 ? { gap: "eligible sample" } : {}) },
                ];
              }),
          ),
        ]),
      ),
    },
    unreadable,
    // Fable 19:59 UTC: every unbound_turn refusal the publish-fixture trials recorded.
    unbound: unboundRefusals([...race.records, ...drills, ...fence.records]),
    // Fable 19:59 UTC rule 5: every hold escalation, a null recipient counted apart.
    escalations: escalationRecipients(abandoned),
    // Fable 21:04 UTC condition 3: each trial's hold as last read, for a null-recipient escalation.
    builderTools: builderTools.records,
    abandonedHolds: abandoned.map((record) => ({
      trialId: record.trialId,
      holdState: record.hold?.state ?? null,
    })),
    // Sol R1 S2: a file that is there but unreadable is listed once, as unreadable, not as absent.
    calibration:
      calibration.records[0] ?? (NodeFS.existsSync(verdictsFile) ? ("unreadable" as const) : null),
    sections: [run, steer, race, continuation, drill, fence, stop, calibration]
      .map((each) => each.text)
      .filter((text) => text !== ""),
  });
}

async function main(argv: ReadonlyArray<string>) {
  const [command, ...rest] = argv;
  const [trialOut, trialHarness] = rest;
  if (
    ["run", "steer", "race", "continuation", "drill", "fence", "stop"].includes(command ?? "") &&
    trialOut !== undefined &&
    (trialHarness === "claudeAgent" || trialHarness === "codex")
  )
    builderToolsOut = { outDir: trialOut, harness: trialHarness };
  if (command === "hashes") {
    // Fable 18:23: the long edits differ by harness, so each harness's fixtures are hashed.
    for (const harness of ["claudeAgent", "codex"] as const) {
      for (const fixture of qualificationFixtures(harness))
        console.log(`${fixtureHash(fixture)}  ${harness}  ${fixture.id}`);
    }
    return;
  }
  if (command === "report") {
    // Sol S13: the derived file is written here, never while assembling b1-report.
    const { text, analyses } = runReportText(rest[0]!);
    NodeFS.writeFileSync(
      NodePath.join(rest[0]!, "report.json"),
      `${JSON.stringify(analyses, null, 2)}\n`,
    );
    console.log(text);
    return;
  }
  if (command === "steer-report") {
    const { text, summaries } = steerReportText(rest[0]!);
    NodeFS.writeFileSync(
      NodePath.join(rest[0]!, "steer-report.json"),
      `${JSON.stringify(summaries, null, 2)}\n`,
    );
    console.log(text);
    return;
  }
  if (command === "stop-report") {
    console.log(stopReportText(rest[0]!).text);
    return;
  }
  if (command === "stop") {
    const [outDir, harness, model, given] = rest;
    if (outDir === undefined || model === undefined) {
      throw new Error(
        "usage: driver.ts stop <out-dir> <claudeAgent|codex> <model> [steer_pending|no_steer] [--trials N] [--base-port P] [--release]",
      );
    }
    if (harness !== "claudeAgent" && harness !== "codex")
      throw new Error(`unknown harness ${harness}`);
    const variant = given === undefined || given.startsWith("--") ? "steer_pending" : given;
    if (!STOP_VARIANTS.includes(variant as StopVariant))
      throw new Error(`unknown Stop variant ${variant}`);
    const option = (name: string, fallback: number) => {
      const index = rest.indexOf(name);
      return index === -1 ? fallback : Number(rest[index + 1]);
    };
    for (let trial = 0; trial < option("--trials", 1); trial += 1) {
      await runStopTrial(
        harness,
        model,
        option("--base-port", 47_500),
        outDir,
        variant as StopVariant,
        rest.includes("--release"),
      );
    }
    return;
  }
  // Q2 condition 3: the corpus to classify, and the confusion matrix from a run's verdicts.
  if (command === "b1-report") {
    if (rest[0] === undefined) throw new Error("usage: driver.ts b1-report <out-dir>");
    console.log(b1ReportText(rest[0]));
    return;
  }
  if (command === "calibration-corpus") {
    // Sol R1 S1: the hash goes with the messages, for the verdicts file to record.
    console.log(
      JSON.stringify({ corpusHash: corpusHash(), messages: CALIBRATION_CORPUS }, null, 2),
    );
    return;
  }
  if (command === "calibration-report") {
    const file = rest[0];
    if (file === undefined) throw new Error("usage: driver.ts calibration-report <verdicts.json>");
    console.log(
      renderCalibrationReport(parseCalibrationRun(JSON.parse(NodeFS.readFileSync(file, "utf8")))),
    );
    return;
  }
  if (command === "calibrate") {
    const [outDir, model] = rest;
    // Fable 20:36 UTC condition 1: the bare model ID the server is configured with.
    if (outDir === undefined || model === undefined || !isClassifierModelId(model))
      throw new Error("usage: driver.ts calibrate <out-dir> <bare Claude model ID>");
    const file = NodePath.join(outDir, "calibration-verdicts.json");
    // A run is never overwritten; a second one goes in its own folder.
    if (NodeFS.existsSync(file)) throw new Error(`${file} exists; use a new folder`);
    const { run, stopped } = await runCalibration({
      model,
      promptTemplate: await livePromptTemplate(model),
      templateHash: templateHash(),
      // Sol R1 S6: the server code and contracts it runs count as the driver's own files here.
      driver: driverVersion(REPO, [
        "scripts/tsconfig.json",
        "apps/server/src",
        "packages/contracts/src",
        "packages/shared/src",
      ]),
      ports: livePorts(model),
    });
    NodeFS.mkdirSync(outDir, { recursive: true });
    // Sol R1 S12: created exclusively, so a second run into the same folder fails instead.
    NodeFS.writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`, { flag: "wx" });
    console.log(stopped === null ? `wrote ${file}` : `stopped: ${stopped}; wrote ${file}`);
    if (stopped !== null) process.exitCode = 1;
    return;
  }
  if (command === "race-report") {
    console.log(raceReportText(rest[0]!).text);
    return;
  }
  if (command === "drill-report") {
    console.log(drillReportText(rest[0]!).text);
    return;
  }
  if (command === "drill") {
    const [outDir, harness, model, given] = rest;
    if (outDir === undefined || model === undefined) {
      throw new Error(
        "usage: driver.ts drill <out-dir> <claudeAgent|codex> <model> [competing_sends|abandoned_hold|abandoned_hold_late|drain|publication_hold|publication_control|immaterial|stale_turn|stale_turn_control] [--trials N] [--base-port P] [--new-turn-at done|turn_end (drain only)]",
      );
    }
    if (harness !== "claudeAgent" && harness !== "codex")
      throw new Error(`unknown harness ${harness}`);
    const drill = given === undefined || given.startsWith("--") ? "competing_sends" : given;
    if (
      ![
        "competing_sends",
        "abandoned_hold",
        "abandoned_hold_late",
        "drain",
        "publication_hold",
        "publication_control",
        "immaterial",
        "stale_turn",
        "stale_turn_control",
      ].includes(drill)
    )
      throw new Error(`unknown drill ${drill}`);
    const option = (name: string, fallback: number) => {
      const index = rest.indexOf(name);
      return index === -1 ? fallback : Number(rest[index + 1]);
    };
    const port = option("--base-port", 47_500);
    if (drill === "stale_turn" || drill === "stale_turn_control") {
      const variant = drill === "stale_turn" ? "stale" : "control";
      const fallback = variant === "stale" ? STALE_TURN_TRIALS : STALE_TURN_CONTROL_TRIALS;
      for (let trial = 0; trial < option("--trials", fallback); trial += 1) {
        await runStaleTurnTrial(harness, model, port, outDir, variant);
      }
      return;
    }
    if (drill === "competing_sends") {
      for (let trial = 0; trial < option("--trials", DRILL_TRIALS); trial += 1) {
        await runCompetingTrial(harness, model, port, outDir);
      }
      return;
    }
    if (drill === "immaterial") {
      for (let trial = 0; trial < option("--trials", IMMATERIAL_TRIALS); trial += 1) {
        await runImmaterialTrial(harness, model, port, outDir);
      }
      return;
    }
    if (drill === "drain") {
      // Sol S4: an explicit flag must name a known trigger; only an omitted flag defaults.
      const flag = rest.indexOf("--new-turn-at");
      const newTurnAt = flag === -1 ? "done" : rest[flag + 1];
      if (newTurnAt !== "done" && newTurnAt !== "turn_end")
        throw new Error(`--new-turn-at takes done or turn_end, not ${newTurnAt ?? "nothing"}`);
      for (let trial = 0; trial < option("--trials", DRAIN_TRIALS); trial += 1) {
        await runDrainTrial(harness, model, port, outDir, newTurnAt);
      }
      return;
    }
    if (drill === "publication_hold" || drill === "publication_control") {
      for (let trial = 0; trial < option("--trials", PUBLICATION_HOLD_TRIALS); trial += 1) {
        await runPublicationHoldTrial(
          harness,
          model,
          port,
          outDir,
          drill === "publication_hold" ? "held" : "control",
        );
      }
      return;
    }
    const variant = drill === "abandoned_hold" ? "on_time" : "late_sweep";
    const trials = option("--trials", variant === "on_time" ? ABANDONED_TRIALS : LATE_TRIALS);
    for (let trial = 0; trial < trials; trial += 1) {
      await runAbandonedTrial(harness, model, port, outDir, variant);
    }
    return;
  }
  if (command === "fence") {
    const [outDir, harness, model, given] = rest;
    const selector = given === undefined || given.startsWith("--") ? "all" : given;
    if (outDir === undefined || model === undefined) {
      throw new Error(
        "usage: driver.ts fence <out-dir> <claudeAgent|codex> <model> [control|stop|interrupt|all] [--trials N] [--base-port P]",
      );
    }
    if (harness !== "claudeAgent" && harness !== "codex")
      throw new Error(`unknown harness ${harness}`);
    const variants = (["control", "stop", "interrupt"] as const).filter(
      (each) => selector === "all" || selector === each,
    );
    if (variants.length === 0) throw new Error(`unknown fence variant ${selector}`);
    const option = (name: string, fallback: number) => {
      const index = rest.indexOf(name);
      return index === -1 ? fallback : Number(rest[index + 1]);
    };
    for (const variant of variants) {
      for (let trial = 0; trial < option("--trials", FENCE_TRIALS); trial += 1) {
        await runFenceCheckTrial(harness, model, option("--base-port", 47_500), outDir, variant);
      }
    }
    return;
  }
  if (command === "fence-report") {
    console.log(fenceReportText(rest[0]!).text);
    return;
  }
  if (command === "race") {
    const [outDir, harness, model, given] = rest;
    const selector = given === undefined || given.startsWith("--") ? "all" : given;
    if (outDir === undefined || model === undefined) {
      throw new Error(
        "usage: driver.ts race <out-dir> <claudeAgent|codex> <model> [mid_tool|duplicate|reconnect|end_of_turn|publication|all] [--trials N] [--base-port P]",
      );
    }
    if (harness !== "claudeAgent" && harness !== "codex")
      throw new Error(`unknown harness ${harness}`);
    const classes = RACE_CLASSES.filter((each) => selector === "all" || selector === each);
    if (classes.length === 0) throw new Error(`unknown race class ${selector}`);
    const option = (name: string, fallback: number) => {
      const index = rest.indexOf(name);
      return index === -1 ? fallback : Number(rest[index + 1]);
    };
    for (const raceClass of classes) {
      for (let trial = 0; trial < option("--trials", RACE_TRIALS_PER_CLASS); trial += 1) {
        const port = option("--base-port", 47_500);
        if (raceClass === "end_of_turn") await runEndOfTurnTrial(harness, model, port, outDir);
        else await runRaceTrial(raceClass, harness, model, port, outDir);
      }
    }
    return;
  }
  if (command === "continuation") {
    const [outDir, harness, model] = rest;
    if (outDir === undefined || model === undefined) {
      throw new Error(
        "usage: driver.ts continuation <out-dir> <claudeAgent|codex> <model> [--trials N] [--base-port P]",
      );
    }
    if (harness !== "claudeAgent" && harness !== "codex")
      throw new Error(`unknown harness ${harness}`);
    const option = (name: string, fallback: number) => {
      const index = rest.indexOf(name);
      return index === -1 ? fallback : Number(rest[index + 1]);
    };
    for (let trial = 0; trial < option("--trials", 1); trial += 1)
      await runEndOfTurnTrial(
        harness,
        model,
        option("--base-port", 47_500),
        outDir,
        "same_conversation",
      );
    return;
  }
  if (command === "continuation-report") {
    console.log(continuationReportText(rest[0]!).text);
    return;
  }
  if (command === "steer") {
    const [outDir, harness, model] = rest;
    if (outDir === undefined || model === undefined) {
      throw new Error("usage: driver.ts steer <out-dir> <claudeAgent|codex> <model> [--trials N]");
    }
    if (harness !== "claudeAgent" && harness !== "codex")
      throw new Error(`unknown harness ${harness}`);
    const option = (name: string, fallback: number) => {
      const index = rest.indexOf(name);
      return index === -1 ? fallback : Number(rest[index + 1]);
    };
    // One trial at a time, so Sends never share a host with another trial's load.
    for (let trial = 0; trial < option("--trials", 1); trial += 1) {
      await runSteerTrial(harness, model, option("--base-port", 47_500), outDir);
    }
    return;
  }
  if (command !== "run")
    throw new Error(
      "usage: driver.ts run|steer|race|continuation|drill|fence|stop|hashes|report|steer-report|race-report|continuation-report|drill-report|fence-report|stop-report|b1-report|calibration-corpus|calibrate|calibration-report ...",
    );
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
  // Sol S5: a failed lane (a gate leak among them) stops the queue, and the others finish their
  // trial and clean up before the failure surfaces.
  const lanes = await Promise.allSettled(
    Array.from({ length: concurrency }, async (_unused, lane) => {
      for (let fixture = queue.shift(); fixture !== undefined; fixture = queue.shift()) {
        if (gateLeakFound) break;
        try {
          await runTrial(fixture, harness, model, basePort + lane, outDir, display);
        } catch (cause) {
          queue.length = 0;
          throw cause;
        }
      }
    }),
  );
  // Sol R2 S8: every lane's failure reaches the caller, so no gate leak hides behind another.
  const failures = lanes.flatMap((each) => (each.status === "rejected" ? [each.reason] : []));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new Error(
      failures.map((each) => (each instanceof Error ? each.message : String(each))).join("\n"),
    );
}

if (import.meta.main) await main(process.argv.slice(2));
