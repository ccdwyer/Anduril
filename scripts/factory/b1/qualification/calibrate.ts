// @effect-diagnostics nodeBuiltinImport:off - A host-side driver step; plain Node keeps it small.
/**
 * Q2 condition 3, run live (Fable 21:22 UTC): the canary, the precheck at the start, the 40
 * corpus messages one at a time through Steering's committed classifier, and the precheck at the
 * end, written as the verdicts file `calibration-report` and `b1-report` read.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { FactoryIntentRevision, FactoryRequestId, FactoryStepId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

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
  corpusHash,
} from "./calibration.ts";
import type { DriverVersion } from "./races.ts";

/** The precheck's checks, named by the refusal each gives, in the order Steering runs them. */
const PRECHECK_CHECKS = [
  "precheck_substitution",
  "precheck_managed_mcp",
] as const satisfies ReadonlyArray<SteeringClassifierRunner.SteeringClassifierRefusal>;

/** What one classification gave, before its latency is added. */
export type ClassifierOutcome = Omit<CalibrationVerdict, "id" | "latencyMs">;

/** The live parts, so the sequence is tested without a real `claude`. */
export interface CalibrationPorts {
  /** The Claude Code version a call would run now; throws when it cannot be read. */
  readonly version: () => Promise<string>;
  readonly canary: () => Promise<SteeringClassifierRunner.CanaryResult>;
  /** The check that refused, or null when both passed. */
  readonly precheck: () => Promise<(typeof PRECHECK_CHECKS)[number] | null>;
  readonly classify: (message: CalibrationMessage) => Promise<ClassifierOutcome>;
  readonly now: () => number;
}

export interface CalibrationOutcome {
  readonly run: CalibrationRun;
  /** Why the run stopped before classifying; null when all 40 ran. */
  readonly stopped: string | null;
}

/**
 * The sequence Fable fixed at 21:22 UTC: no message is classified unless the canary passes and the
 * precheck at the start passes. Messages go one at a time, in corpus order.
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
  const snapshot = async (): Promise<PrecheckSnapshot> => {
    const refused = await ports.precheck();
    return {
      result: refused === null ? "pass" : "refused",
      checks: PRECHECK_CHECKS,
      ...(refused === null ? {} : { cause: refused }),
      runtimeVersion,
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
  const canaryResult = await ports.canary();
  const canary = { model, ...canaryResult };
  if (!canary.passed) return { run: { ...base, canary, verdicts: [] }, stopped: "canary failed" };
  const start = await snapshot();
  if (start.result === "refused")
    return {
      run: { ...base, canary, precheck: { start }, verdicts: [] },
      stopped: `precheck refused at the start (${start.cause})`,
    };
  const verdicts: Array<CalibrationVerdict> = [];
  for (const message of corpus) {
    const began = ports.now();
    const outcome = await ports.classify(message);
    verdicts.push({ id: message.id, ...outcome, latencyMs: ports.now() - began });
  }
  const end = await snapshot();
  const answered = [
    ...new Set(
      verdicts.flatMap((each) => (each.answeredModel === undefined ? [] : [each.answeredModel])),
    ),
  ];
  return {
    run: {
      ...base,
      ...(answered.length === 0 ? {} : { modelsAnswered: answered }),
      canary,
      precheck: { start, end },
      verdicts,
    },
    stopped: null,
  };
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
 * 8 s timeout, and an answer from another model or version refused as `unattested` (21:03 UTC).
 * A model answer keeps its raw classification and confidence, so the threshold can be measured.
 */
const judgeOne = Effect.fn("calibrate.judgeOne")(function* (message: CalibrationMessage) {
  const service = yield* SteeringClassifierModel.SteeringClassifierModel;
  const now = yield* service.attestation;
  const exit = yield* service
    .classify({ ...PROBE_INPUT, kind: message.kind, content: message.content })
    .pipe(Effect.timeoutOption(Duration.millis(CLASSIFIER_TIMEOUT_MS)), Effect.exit);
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
    } satisfies ClassifierOutcome;
  }
  if (Option.isNone(exit.value))
    return {
      classification: "ambiguous",
      confidence: null,
      cause: "timeout",
      refusal: "timeout",
    } satisfies ClassifierOutcome;
  const answer = exit.value.value;
  const attested =
    now !== null &&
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
    ...(attested ? {} : { refusal: "unattested" }),
    ...(answer.answeredModel == null ? {} : { answeredModel: answer.answeredModel }),
    ...(answer.runtimeVersion == null ? {} : { runtimeVersion: answer.runtimeVersion }),
    constraints: answer.constraints,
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

/** The live ports: the server's `claude` on this Mac, through Steering's committed code. */
export const livePorts = (model: string): CalibrationPorts => ({
  version: () => runLive(SteeringClassifierRunner.currentVersion()),
  canary: () => runLive(SteeringClassifierRunner.canary(model)),
  precheck: () => runLive(livePrecheck),
  classify: (message) => runLive(liveClassify(model, message)),
  now: () => performance.now(),
});
