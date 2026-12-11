import {
  type FactoryLeaseFence,
  type PluginManifest,
  type VerdictRecord,
  type VerifierRunInput,
  type VerifierRunOutput,
  type WorkerId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ArtifactStoreError, ArtifactStorePort } from "../../b2/ports/ArtifactStorePort.ts";
import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import { VerdictPort, VerdictPortError } from "../../b2/ports/VerdictPort.ts";
import {
  getRegisteredTemplate,
  templateRef,
  type PromptTemplate,
} from "../../steering/templates/promptTemplates.ts";
import * as SteeringTemplateUses from "../../steering/templates/SteeringTemplateUses.ts";

/**
 * S1-11: Strict allowlist of non-secret process environment variables permitted in isolated
 * verifier execution environments (§ 3.7). Everything else (including tokens, cloud keys,
 * SSH_AUTH_SOCK, etc.) is stripped unconditionally.
 */
const ALLOWED_VERIFIER_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TZ",
  "NODE_ENV",
  "TERM",
]);

export const isPublicationCredentialEnvKey = (key: string): boolean =>
  !ALLOWED_VERIFIER_ENV_KEYS.has(key);

/** Returns a shallow copy of `env` containing ONLY allowlisted non-secret keys. */
export const stripPublicationCredentials = (
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!ALLOWED_VERIFIER_ENV_KEYS.has(key)) continue;
    clean[key] = value;
  }
  return clean;
};

const FALLBACK_VERIFIER_TEMPLATE: PromptTemplate = {
  id: "verifier",
  version: 1,
  body: "Verify {{requestId}} strictly against frozen criteria without trusting builder notes.",
};

export class VerifierLauncherError extends Schema.TaggedError<VerifierLauncherError>()(
  "VerifierLauncherError",
  {
    reason: Schema.Literals(["invalid_plugin", "template_conflict", "runner_failed", "store"]),
    message: Schema.String,
  },
) {}

export interface VerifierExecutionContext {
  readonly env: Readonly<Record<string, string>>;
  readonly templateRef: string;
  readonly artifacts: ArtifactStorePort["Service"];
  readonly verdicts: VerdictPort["Service"];
  readonly secretBindings: Readonly<Record<string, string>>;
}

export type VerifierRunnerFailure =
  | ArtifactStoreError
  | VerdictPortError
  | VerifierLauncherError
  | Error;

export interface VerifierPluginRunner {
  readonly manifest: PluginManifest;
  readonly run: (
    input: VerifierRunInput,
    ctx: VerifierExecutionContext,
  ) => Effect.Effect<VerifierRunOutput, VerifierRunnerFailure>;
}

export interface LaunchVerifierInput {
  readonly runner: VerifierPluginRunner;
  readonly runInput: VerifierRunInput;
  /** Host environment before publication-credential stripping; defaults to `process.env`. */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Optional explicit verifier prompt template; defaults to registered `verifier@1`. */
  readonly template?: PromptTemplate;
  /** Optional worker identity from committed CandidateManifest for C1 lease-fenced ArtifactStore writes. */
  readonly workerId?: WorkerId;
  /** Optional lease fence from committed CandidateManifest for C1 lease-fenced ArtifactStore writes. */
  readonly leaseFence?: FactoryLeaseFence;
}

export interface LaunchVerifierResult {
  readonly disabled: boolean;
  readonly templateRef: string;
  readonly output: VerifierRunOutput | null;
  readonly submittedVerdicts: ReadonlyArray<VerdictRecord>;
}

/**
 * § 3.7 isolated verifier launcher: strips publication credentials, records `verifier@1` via
 * `SteeringTemplateUses`, blocks disabled plugins (`plugin_disabled`), and wires evidence ports.
 */
export class VerifierLauncher extends Context.Service<
  VerifierLauncher,
  {
    readonly launch: (
      input: LaunchVerifierInput,
    ) => Effect.Effect<LaunchVerifierResult, VerifierLauncherError>;
  }
>()("t3/factory/plugins/host/VerifierLauncher") {}

const make = Effect.gen(function* () {
  const plugins = yield* PluginHostPort;
  const artifacts = yield* ArtifactStorePort;
  const verdicts = yield* VerdictPort;
  const templateUses = yield* SteeringTemplateUses.SteeringTemplateUses;

  const launch: VerifierLauncher["Service"]["launch"] = Effect.fn("VerifierLauncher.launch")(
    function* (input) {
      const { runner, runInput } = input;
      if (runner.manifest.kind !== "verifier") {
        return yield* new VerifierLauncherError({
          reason: "invalid_plugin",
          message: `Plugin ${runner.manifest.name} has kind "${runner.manifest.kind}", expected "verifier".`,
        });
      }

      const template =
        input.template ?? getRegisteredTemplate("verifier@1") ?? FALLBACK_VERIFIER_TEMPLATE;
      const pinnedTemplateRef = templateRef(template);

      yield* templateUses.record({ runId: runInput.runId, template }).pipe(
        Effect.mapError(
          (error) =>
            new VerifierLauncherError({
              reason: error._tag === "SteeringTemplateUseConflict" ? "template_conflict" : "store",
              message: error.message,
            }),
        ),
      );

      const bindingOpt = yield* plugins
        .getBinding(runInput.projectId, runner.manifest.name)
        .pipe(
          Effect.mapError(
            (error) => new VerifierLauncherError({ reason: "store", message: error.message }),
          ),
        );
      const enabled = Option.isSome(bindingOpt) && bindingOpt.value.enabled;

      const makeScopedArtifacts = (): ArtifactStorePort["Service"] => {
        const allowedCriteria = new Set<string>(runInput.criteria.map((c) => c.criterionId));
        const deny = (op: string) =>
          Effect.fail(
            new ArtifactStoreError({
              reason: "not_permitted",
              message: `Isolated verifier runner is not permitted to invoke artifacts.${op}.`,
            }),
          );
        const scopedRecord: ArtifactStorePort["Service"]["record"] = Effect.fn(
          "VerifierLauncher.scopedArtifacts.record",
        )(function* (recInput) {
          if (
            recInput.requestId !== runInput.requestId ||
            recInput.runId !== runInput.runId ||
            recInput.binding.attemptId !== runInput.attemptId ||
            recInput.binding.intentRevision !== runInput.intentRevision ||
            !allowedCriteria.has(recInput.binding.criterionId)
          ) {
            return yield* new ArtifactStoreError({
              reason: "not_permitted",
              message: `Isolated verifier runner cannot record artifacts outside (${runInput.requestId}, ${runInput.runId}, ${runInput.attemptId}).`,
            });
          }
          return yield* artifacts.record({
            ...recInput,
            projectId: recInput.projectId ?? runInput.projectId,
            ...(input.workerId !== undefined && recInput.workerId === undefined
              ? { workerId: input.workerId }
              : {}),
            ...(input.leaseFence !== undefined && recInput.leaseFence === undefined
              ? { leaseFence: input.leaseFence }
              : {}),
          });
        });
        const denyGet: ArtifactStorePort["Service"]["get"] = () => deny("get");
        const denyListByRequest: ArtifactStorePort["Service"]["listByRequest"] = () =>
          deny("listByRequest");
        const denyReadBytes: ArtifactStorePort["Service"]["readBytes"] = () => deny("readBytes");
        const denyInvalidate: ArtifactStorePort["Service"]["invalidateForSteps"] = () =>
          deny("invalidateForSteps");
        const denyDelete: NonNullable<ArtifactStorePort["Service"]["deleteArtifact"]> = () =>
          deny("deleteArtifact");
        return ArtifactStorePort.of({
          record: scopedRecord,
          get: denyGet,
          listByRequest: denyListByRequest,
          readBytes: denyReadBytes,
          invalidateForSteps: denyInvalidate,
          deleteArtifact: denyDelete,
        });
      };

      const makeScopedVerdicts = (): VerdictPort["Service"] => {
        const allowedCriteria = new Set<string>(runInput.criteria.map((c) => c.criterionId));
        const deny = (op: string) =>
          Effect.fail(
            new VerdictPortError({
              reason: "owner_required",
              message: `Isolated verifier runner is not permitted to invoke verdicts.${op}.`,
            }),
          );
        const scopedSubmit: VerdictPort["Service"]["submit"] = Effect.fn(
          "VerifierLauncher.scopedVerdicts.submit",
        )(function* (subInput) {
          if (
            subInput.requestId !== runInput.requestId ||
            subInput.runId !== runInput.runId ||
            subInput.attemptId !== runInput.attemptId ||
            subInput.intentRevision !== runInput.intentRevision ||
            !allowedCriteria.has(subInput.criterionId)
          ) {
            return yield* new VerdictPortError({
              reason: "owner_required",
              message: `Isolated verifier runner cannot submit verdicts outside (${runInput.requestId}, ${runInput.runId}, ${runInput.attemptId}).`,
            });
          }
          return yield* verdicts.submit({
            ...subInput,
            headRevision: subInput.headRevision ?? runInput.headRevision,
            buildId: subInput.buildId ?? runInput.buildId,
          });
        });
        const denyFreeze: VerdictPort["Service"]["freezeCriteria"] = () => deny("freezeCriteria");
        const denyList: VerdictPort["Service"]["listCriteria"] = () => deny("listCriteria");
        const denyGrant: VerdictPort["Service"]["grantException"] = () => deny("grantException");
        const denyEvaluate: VerdictPort["Service"]["evaluateRun"] = () => deny("evaluateRun");
        const denyInvalidate: VerdictPort["Service"]["invalidateForSteps"] = () =>
          deny("invalidateForSteps");
        return VerdictPort.of({
          submit: scopedSubmit,
          freezeCriteria: denyFreeze,
          listCriteria: denyList,
          grantException: denyGrant,
          evaluateRun: denyEvaluate,
          invalidateForSteps: denyInvalidate,
        });
      };

      if (!enabled) {
        const nowMs = yield* Clock.currentTimeMillis;
        const blockedVerdicts: Array<VerdictRecord> = [];
        for (const criterion of runInput.criteria) {
          const submitted = yield* verdicts
            .submit({
              criterionId: criterion.criterionId,
              requestId: runInput.requestId,
              runId: runInput.runId,
              attemptId: runInput.attemptId,
              intentRevision: runInput.intentRevision,
              headRevision: runInput.headRevision,
              buildId: runInput.buildId,
              pluginName: runner.manifest.name,
              pluginVersion: runner.manifest.version,
              verdict: "blocked",
              executed: false,
              expectedSummary: criterion.expectationText,
              observedSummary: `Verifier plugin ${runner.manifest.name} is disabled for project ${runInput.projectId}.`,
              blockedCause: "plugin_disabled",
              artifactIds: [],
              recordedAtMs: nowMs,
            })
            .pipe(
              Effect.mapError(
                (error) => new VerifierLauncherError({ reason: "store", message: error.message }),
              ),
            );
          blockedVerdicts.push(submitted);
        }
        return {
          disabled: true,
          templateRef: pinnedTemplateRef,
          output: null,
          submittedVerdicts: blockedVerdicts,
        };
      }

      const sanitizedEnv = stripPublicationCredentials(input.baseEnv ?? process.env);
      const runnerExit = yield* Effect.result(
        runner.run(runInput, {
          env: sanitizedEnv,
          templateRef: pinnedTemplateRef,
          artifacts: makeScopedArtifacts(),
          verdicts: makeScopedVerdicts(),
          secretBindings: bindingOpt.value.secretBindings,
        }),
      );
      if (runnerExit._tag === "Failure") {
        // S1-06: Write blocked verdicts for all criteria on runner_failed so prior passes cannot stay accepted.
        const failedAtMs = yield* Clock.currentTimeMillis;
        for (const criterion of runInput.criteria) {
          yield* verdicts
            .submit({
              criterionId: criterion.criterionId,
              requestId: runInput.requestId,
              runId: runInput.runId,
              attemptId: runInput.attemptId,
              intentRevision: runInput.intentRevision,
              headRevision: runInput.headRevision,
              buildId: runInput.buildId,
              pluginName: runner.manifest.name,
              pluginVersion: runner.manifest.version,
              verdict: "blocked",
              executed: false,
              expectedSummary: criterion.expectationText,
              observedSummary: `Verifier runner ${runner.manifest.name} failed before completing verification.`,
              blockedCause: "driver_unavailable",
              artifactIds: [],
              recordedAtMs: failedAtMs,
            })
            .pipe(Effect.ignore);
        }
        return yield* new VerifierLauncherError({
          reason: "runner_failed",
          message: `Verifier ${runner.manifest.name} failed: ${String(runnerExit.failure)}`,
        });
      }
      const output = runnerExit.success;

      const submittedVerdicts: Array<VerdictRecord> = [];
      const observedByCriterion = new Map(
        output.observations.map((obs) => [obs.criterionId, obs] as const),
      );
      const headMatches = output.headRevision === runInput.headRevision;
      const buildMatches = output.buildId === runInput.buildId;

      for (const criterion of runInput.criteria) {
        const obs = observedByCriterion.get(criterion.criterionId);
        if (!headMatches || !buildMatches) {
          const mismatchCause = !headMatches ? "head_mismatch" : "build_mismatch";
          const record = yield* verdicts
            .submit({
              criterionId: criterion.criterionId,
              requestId: runInput.requestId,
              runId: runInput.runId,
              attemptId: runInput.attemptId,
              intentRevision: runInput.intentRevision,
              headRevision: runInput.headRevision,
              buildId: runInput.buildId,
              pluginName: output.pluginName,
              pluginVersion: output.pluginVersion,
              verdict: "blocked",
              executed: false,
              expectedSummary: criterion.expectationText,
              observedSummary: `Build/head mismatch (${mismatchCause}).`,
              blockedCause: mismatchCause,
              artifactIds: [],
              recordedAtMs: output.recordedAtMs,
            })
            .pipe(
              Effect.mapError(
                (error) => new VerifierLauncherError({ reason: "store", message: error.message }),
              ),
            );
          submittedVerdicts.push(record);
          continue;
        }

        if (obs === undefined) {
          const record = yield* verdicts
            .submit({
              criterionId: criterion.criterionId,
              requestId: runInput.requestId,
              runId: runInput.runId,
              attemptId: runInput.attemptId,
              intentRevision: runInput.intentRevision,
              headRevision: runInput.headRevision,
              buildId: runInput.buildId,
              pluginName: output.pluginName,
              pluginVersion: output.pluginVersion,
              verdict: "blocked",
              executed: false,
              expectedSummary: criterion.expectationText,
              observedSummary: "Verifier did not execute a check for this criterion.",
              blockedCause: "no_check_executed",
              artifactIds: [],
              recordedAtMs: output.recordedAtMs,
            })
            .pipe(
              Effect.mapError(
                (error) => new VerifierLauncherError({ reason: "store", message: error.message }),
              ),
            );
          submittedVerdicts.push(record);
          continue;
        }

        const record = yield* verdicts
          .submit({
            criterionId: obs.criterionId,
            requestId: runInput.requestId,
            runId: runInput.runId,
            attemptId: runInput.attemptId,
            intentRevision: runInput.intentRevision,
            headRevision: runInput.headRevision,
            buildId: runInput.buildId,
            pluginName: TrimmedNonEmptyString.make(output.pluginName),
            pluginVersion: TrimmedNonEmptyString.make(output.pluginVersion),
            verdict: obs.verdict,
            executed: obs.executed,
            expectedSummary: obs.expected,
            observedSummary: obs.observed,
            blockedCause: obs.blockedCause,
            artifactIds: obs.artifactIds,
            recordedAtMs: output.recordedAtMs,
          })
          .pipe(
            Effect.mapError(
              (error) => new VerifierLauncherError({ reason: "store", message: error.message }),
            ),
          );
        submittedVerdicts.push(record);
      }

      return {
        disabled: false,
        templateRef: pinnedTemplateRef,
        output,
        submittedVerdicts,
      };
    },
  );

  return VerifierLauncher.of({ launch });
});

export const layer = Layer.effect(VerifierLauncher, make);
