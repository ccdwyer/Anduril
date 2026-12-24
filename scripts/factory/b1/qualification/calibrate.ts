// oxlint-disable effecttsgo/node-builtin-import -- A host-side driver step; plain Node keeps it small.
/**
 * Q2 condition 3, run live (Fable 21:22 UTC): the canary, the precheck at the start, the 40
 * corpus messages one at a time through Steering's committed classifier, and the precheck at the
 * end, written as the verdicts file `calibration-report` and `b1-report` read.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { FactoryIntentRevision, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { hasClaudeManagedMcpConfig } from "../../../../apps/server/src/provider/Drivers/ClaudeHome.ts";
import * as SteeringClassifierModel from "../../../../apps/server/src/factory/steering/SteeringClassifierModel.ts";
import * as SteeringClassifierRunner from "../../../../apps/server/src/factory/steering/SteeringClassifierRunner.ts";
import {
  CALIBRATION_CORPUS,
  CALIBRATION_THRESHOLD,
  CLASSIFIER_TIMEOUT_MS,
  type CalibrationMessage,
  type CalibrationRun,
  type CalibrationVerdict,
  type PrecheckSnapshot,
  PRECHECKS,
  corpusHash,
} from "./calibration.ts";
import type { DriverVersion } from "./races.ts";

/** What one classification gave, and how long the classifier call itself took (Sol R1 S8). */
export type ClassifierOutcome = Omit<CalibrationVerdict, "id">;

/** The live parts, so the sequence is tested without a real `claude`. */
export interface CalibrationPorts {
  /**
   * The Claude Code version a call would run now. Throws, naming the runner's refusal
   * (`no_binary`, `version_unreadable`) or `timeout`, when it cannot be read in time.
   */
  readonly version: () => Promise<string>;
  /** Steering's canary; throws `timeout` when it does not finish in time. */
  readonly canary: () => Promise<SteeringClassifierRunner.CanaryResult>;
  /** The check that refused, or null when every check passed. */
  readonly precheck: () => Promise<string | null>;
  readonly classify: (message: CalibrationMessage) => Promise<ClassifierOutcome>;
}

export interface CalibrationOutcome {
  readonly run: CalibrationRun;
  /** Why the run stopped short; null when all 40 ran and the precheck ran at the end. */
  readonly stopped: string | null;
}

const why = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * The sequence Fable fixed at 21:22 UTC: no message is classified unless the canary passes on the
 * run's own Claude Code version and the precheck at the start passes. Messages go one at a time, in
 * corpus order. A version that cannot be read at the start throws, naming why: nothing ran.
 */
export async function runCalibration(input: {
  readonly model: string;
  readonly promptTemplate: string;
  readonly templateHash: string;
  readonly driver: DriverVersion | null;
  readonly ports: CalibrationPorts;
  readonly corpus?: ReadonlyArray<CalibrationMessage>;
}): Promise<CalibrationOutcome> {
  const { model, ports } = input;
  const corpus = input.corpus ?? CALIBRATION_CORPUS;
  const runtimeVersion = await ports.version();
  // Sol R1 S5: each snapshot records the version read when it ran.
  const snapshot = async (): Promise<PrecheckSnapshot> => {
    const refused = await ports.precheck();
    return {
      result: refused === null ? "pass" : "refused",
      checks: PRECHECKS,
      ...(refused === null ? {} : { cause: refused }),
      runtimeVersion: await ports.version(),
      modelRequested: model,
      templateHash: input.templateHash,
    };
  };
  const base = {
    model,
    promptTemplate: input.promptTemplate,
    runtimeVersion,
    corpusHash: corpusHash(corpus),
    templateHash: input.templateHash,
    ...(input.driver === null ? {} : { driver: input.driver }),
  };
  // Sol R2 S2: once the version is known, a canary that cannot run is recorded as a stopped run.
  let result: SteeringClassifierRunner.CanaryResult;
  try {
    result = await ports.canary();
  } catch (cause) {
    return { run: { ...base, verdicts: [] }, stopped: `canary did not run (${why(cause)})` };
  }
  const canary = { model, ...result };
  if (!canary.passed) return { run: { ...base, canary, verdicts: [] }, stopped: "canary failed" };
  if (canary.runtimeVersion !== runtimeVersion)
    return {
      run: { ...base, canary, verdicts: [] },
      stopped: `canary ran on Claude Code ${canary.runtimeVersion}, not ${runtimeVersion}`,
    };
  const start = await snapshot();
  if (start.result === "refused")
    return {
      run: { ...base, canary, precheck: { start }, verdicts: [] },
      stopped: `precheck refused at the start (${start.cause})`,
    };
  // Sol R2 S13: a version change before the first call already holds the run; classify nothing.
  if (start.runtimeVersion !== runtimeVersion)
    return {
      run: { ...base, canary, precheck: { start }, verdicts: [] },
      stopped: `Claude Code changed to ${start.runtimeVersion} before the first call`,
    };
  const verdicts: Array<CalibrationVerdict> = [];
  for (const message of corpus)
    verdicts.push({ id: message.id, ...(await ports.classify(message)) });
  const answered = [
    ...new Set(
      verdicts.flatMap((each) => (each.answeredModel === undefined ? [] : [each.answeredModel])),
    ),
  ];
  const run = {
    ...base,
    ...(answered.length === 0 ? {} : { modelsAnswered: answered }),
    canary,
    verdicts,
  };
  // The 40 verdicts are kept even when the precheck at the end cannot run; the run is then held.
  try {
    return { run: { ...run, precheck: { start, end: await snapshot() } }, stopped: null };
  } catch (cause) {
    return {
      run: { ...run, precheck: { start } },
      stopped: `precheck at the end did not run (${why(cause)})`,
    };
  }
}

const PROBE_INPUT = {
  requestId: FactoryRequestId.make("calibration"),
  stepId: FactoryStepId.make("calibration-step"),
  kind: "steer" as const,
  content: "",
  intentRevision: FactoryIntentRevision.make(0),
  changesSinceSeen: [],
};

/** Fable 20:33 UTC condition 6: Steering's prompt for a fixed probe (an empty `steer`), hashed. */
export const templateHash = () =>
  NodeCrypto.createHash("sha256")
    .update(SteeringClassifierModel.buildPrompt(PROBE_INPUT))
    .digest("hex");

const nodeLayer = NodeServices.layer;
const runLive = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof nodeLayer>>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(nodeLayer)));

/**
 * Steering's checks before every call, as `SteeringClassifierModel.classify` runs them, from its
 * committed exports. `modelMaySubstitute` is not exported, so its three lines are repeated here.
 */
const livePrecheck = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  const configured = (env["CLAUDE_CONFIG_DIR"] ?? "").trim();
  const substitutes =
    SteeringClassifierModel.SUBSTITUTING_ENV.some((name) => (env[name] ?? "").trim() !== "") ||
    (yield* SteeringClassifierModel.settingsMaySubstitute(fileSystem, {
      configDir: configured === "" ? `${NodeOS.homedir()}/.claude` : configured,
      managedDir: SteeringClassifierModel.managedSettingsDir(yield* HostProcess.Platform),
    }));
  if (substitutes) return "precheck_substitution" as const;
  if (yield* hasClaudeManagedMcpConfig()) return "precheck_managed_mcp" as const;
  return null;
});

/**
 * One message the way the coordinator judges it: the attestation read first, the call under the
 * 8 s timeout, and an answer from another model or version refused as `unattested` (21:03 UTC);
 * when nothing could be attested, the attestation's own refusal is recorded (21:22 UTC).
 * A model answer keeps its raw classification and confidence, so the threshold can be measured.
 */
const judgeOne = Effect.fn("calibrate.judgeOne")(function* (message: CalibrationMessage) {
  const service = yield* SteeringClassifierModel.SteeringClassifierModel;
  const now = yield* service.attestation;
  // Sol R1 S8: the attestation is read outside the timed call, as the coordinator reads it.
  const [took, exit] = yield* service
    .classify({ ...PROBE_INPUT, kind: message.kind, content: message.content })
    .pipe(Effect.timeoutOption(Duration.millis(CLASSIFIER_TIMEOUT_MS)), Effect.exit, Effect.timed);
  const latencyMs = Math.round(Duration.toMillis(took));
  if (Exit.isFailure(exit)) {
    const error = Option.filter(
      Cause.findErrorOption(exit.cause),
      SteeringClassifierModel.isModelError,
    );
    const failed = Option.getOrUndefined(error);
    return {
      classification: "ambiguous",
      confidence: null,
      cause: "error",
      ...(failed?.refusal == null ? {} : { refusal: failed.refusal }),
      ...(failed?.answeredModel == null ? {} : { answeredModel: failed.answeredModel }),
      ...(failed?.runtimeVersion == null ? {} : { runtimeVersion: failed.runtimeVersion }),
      latencyMs,
    } satisfies ClassifierOutcome;
  }
  if (Option.isNone(exit.value))
    return {
      classification: "ambiguous",
      confidence: null,
      cause: "timeout",
      refusal: "timeout",
      latencyMs,
    } satisfies ClassifierOutcome;
  const answer = exit.value.value;
  // With nothing attested now, the attestation's refusal is why; `unattested` is a real mismatch.
  const attested =
    !("refusal" in now) &&
    answer.answeredModel != null &&
    SteeringClassifierRunner.modelsMatch(now.model, [answer.answeredModel]) &&
    answer.runtimeVersion === now.runtimeVersion;
  return {
    classification: answer.classification,
    confidence: answer.confidence,
    cause: !attested
      ? "error"
      : answer.classification !== "ambiguous" && answer.confidence < CALIBRATION_THRESHOLD
        ? "low_confidence"
        : "model",
    ...(attested ? {} : { refusal: "refusal" in now ? now.refusal : "unattested" }),
    ...(answer.answeredModel == null ? {} : { answeredModel: answer.answeredModel }),
    ...(answer.runtimeVersion == null ? {} : { runtimeVersion: answer.runtimeVersion }),
    latencyMs,
  } satisfies ClassifierOutcome;
});

const liveClassify = (model: string, message: CalibrationMessage) =>
  judgeOne(message).pipe(Effect.provide(SteeringClassifierModel.layerWith({ model })));

/** The template name Steering records with every model verdict (Q2 condition 4), from its service. */
export const livePromptTemplate = (model: string) =>
  runLive(
    Effect.gen(function* () {
      return (yield* SteeringClassifierModel.SteeringClassifierModel).version.promptTemplate;
    }).pipe(Effect.provide(SteeringClassifierModel.layerWith({ model }))),
  );

/**
 * Sol R1 S2: a stalled binary never hangs the command. The version read is bounded as Steering
 * bounds its attestation; the canary makes four calls, each bounded like a classification.
 */
const VERSION_TIMEOUT = Duration.seconds(5);
const CANARY_TIMEOUT = Duration.millis(4 * 2 * CLASSIFIER_TIMEOUT_MS);

const isRefused = Schema.is(SteeringClassifierRunner.SteeringClassifierRefused);

/** Runs a bounded step; a refusal or a timeout is thrown by name, never as a value. */
async function bounded<A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof nodeLayer>>,
  limit: Duration.Duration,
): Promise<A> {
  const exit = await runLive(Effect.exit(Effect.timeoutOption(effect, limit)));
  if (Exit.isSuccess(exit)) {
    if (Option.isSome(exit.value)) return exit.value.value;
    throw new Error("timeout");
  }
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  throw new Error(isRefused(error) ? error.refusal : "failed");
}

/** The live ports: the server's `claude` on this Mac, through Steering's committed code. */
export const livePorts = (model: string): CalibrationPorts => ({
  version: () => bounded(SteeringClassifierRunner.currentVersion(), VERSION_TIMEOUT),
  canary: () => bounded(SteeringClassifierRunner.canary(model), CANARY_TIMEOUT),
  precheck: () => runLive(livePrecheck),
  classify: (message) => runLive(liveClassify(model, message)),
});
