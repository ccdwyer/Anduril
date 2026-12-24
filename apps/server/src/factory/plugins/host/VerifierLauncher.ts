import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryLeaseFence } from "@t3tools/contracts/factory";
import { CriterionSpec, type VerdictRecord } from "@t3tools/contracts/factoryEvidence";
import type { WorkerId } from "@t3tools/contracts/factoryFleet";
import {
  PluginManifest,
  type VerifierRunInput,
  VerifierRunOutput,
} from "@t3tools/contracts/factoryPlugins";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isReadableProof } from "../../evidence/artifacts/ReadableProof.ts";
import {
  ArtifactStoreError,
  ArtifactStorePort,
} from "../../evidence/artifacts/ArtifactStorePort.ts";
import { PluginHostPort } from "./PluginHostPort.ts";
import { VerdictPort, VerdictPortError } from "../../evidence/verdicts/VerdictPort.ts";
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
    reason: Schema.Literals([
      "invalid_plugin",
      "template_conflict",
      "runner_failed",
      "store",
      "stale_fence",
      "frozen",
      "builds_disabled",
    ]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface VerifierExecutionContext {
  readonly criterionPlatform?: (id: string) => CriterionSpec["platform"] | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly templateRef: string;
  readonly verifyAuthority?: Effect.Effect<void, VerifierLauncherError>;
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
  readonly expectedBindingUpdatedAtMs?: number;
  /** Host environment before publication-credential stripping; defaults to `process.env`. */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Optional explicit verifier prompt template; defaults to registered `verifier@1`. */
  readonly template?: PromptTemplate;
  /** Optional worker identity from committed CandidateManifest for C1 lease-fenced ArtifactStore writes. */
  readonly workerId?: WorkerId;
  /** Optional lease fence from committed CandidateManifest for C1 lease-fenced ArtifactStore writes. */
  readonly leaseFence?: FactoryLeaseFence;
  readonly verifyAuthority?: Effect.Effect<void, VerifierLauncherError>;
  readonly verifyLaunch?: Effect.Effect<void, VerifierLauncherError>;
  /** The run's viewers are the project's members, so the store checks roles at read time. */
  readonly viewersFromProjectRoles?: boolean;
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

const sameManifest = Schema.toEquivalence(PluginManifest);
const sameCriterion = Schema.toEquivalence(CriterionSpec);
const isOutput = Schema.is(VerifierRunOutput);

const make = Effect.gen(function* () {
  const plugins = yield* PluginHostPort;
  const artifacts = yield* ArtifactStorePort;
  const verdicts = yield* VerdictPort;
  const templateUses = yield* SteeringTemplateUses.SteeringTemplateUses;

  const launch: VerifierLauncher["Service"]["launch"] = Effect.fn("VerifierLauncher.launch")(
    function* (input) {
      const { runner, runInput } = input;
      const manifest = structuredClone(runner.manifest);
      if (manifest.kind !== "verifier") {
        return yield* new VerifierLauncherError({
          reason: "invalid_plugin",
          message: `Plugin ${manifest.name} has kind "${manifest.kind}", expected "verifier".`,
        });
      }

      if (input.verifyAuthority) yield* input.verifyAuthority;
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
        .getBinding(runInput.projectId, manifest.name)
        .pipe(
          Effect.mapError(
            (error) => new VerifierLauncherError({ reason: "store", message: error.message }),
          ),
        );
      const enabled = Option.isSome(bindingOpt) && bindingOpt.value.enabled;

      const recorded = new Map<string, { criterionId: string; viewer: SteeringAuthorId }>();
      let active = false;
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
            !active ||
            !manifest.capabilities.includes("evidence.write") ||
            recInput.requestId !== runInput.requestId ||
            recInput.stepId !== runInput.stepId ||
            (recInput.projectId !== undefined && recInput.projectId !== runInput.projectId) ||
            (recInput.workerId !== undefined && recInput.workerId !== input.workerId) ||
            (recInput.leaseFence !== undefined && recInput.leaseFence !== input.leaseFence) ||
            recInput.binding.buildId !== runInput.buildId ||
            recInput.binding.headRevision !== runInput.headRevision ||
            recInput.binding.viewers.some((viewer) => !runInput.viewers.includes(viewer)) ||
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
          const artifact = yield* artifacts.record({
            ...recInput,
            projectId: runInput.projectId,
            viewersFromProjectRoles: input.viewersFromProjectRoles === true,
            ...(input.workerId !== undefined && recInput.workerId === undefined
              ? { workerId: input.workerId }
              : {}),
            ...(input.leaseFence !== undefined && recInput.leaseFence === undefined
              ? { leaseFence: input.leaseFence }
              : {}),
          });
          recorded.set(artifact.artifactId, {
            criterionId: artifact.binding.criterionId,
            viewer: artifact.binding.viewers[0],
          });
          return artifact;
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
        const deny = (op: string) =>
          Effect.fail(
            new VerdictPortError({
              reason: "owner_required",
              message: `Isolated verifier runner is not permitted to invoke verdicts.${op}.`,
            }),
          );
        // Only the launcher may persist verdicts after validating the complete observation set.
        const scopedSubmit: VerdictPort["Service"]["submit"] = () => deny("submit");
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
          if (input.verifyAuthority) yield* input.verifyAuthority;
          const submitted = yield* verdicts
            .submit({
              criterionId: criterion.criterionId,
              requestId: runInput.requestId,
              runId: runInput.runId,
              attemptId: runInput.attemptId,
              intentRevision: runInput.intentRevision,
              headRevision: runInput.headRevision,
              buildId: runInput.buildId,
              pluginName: manifest.name,
              pluginVersion: manifest.version,
              verdict: "blocked",
              executed: false,
              expectedSummary: criterion.expectationText,
              observedSummary: `Verifier plugin ${manifest.name} is disabled for project ${runInput.projectId}.`,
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

      const registered = (yield* plugins.listPlugins({ kind: "verifier" }).pipe(
        Effect.mapError(
          (cause) =>
            new VerifierLauncherError({
              reason: "store",
              message: "Cannot check verifier registration.",
              cause,
            }),
        ),
      )).find((candidate) => candidate.name === manifest.name);
      const allowedCriteria = new Map(
        runInput.criteria.map((c) => [c.criterionId, c.expectationText]),
      );
      const checkBinding = Effect.gen(function* () {
        const current = yield* plugins
          .getBinding(runInput.projectId, manifest.name)
          .pipe(
            Effect.mapError(() => "Cannot confirm the project connection. Reload before retrying."),
          );
        if (
          Option.isNone(current) ||
          !current.value.enabled ||
          current.value.updatedAtMs !== bindingOpt.value.updatedAtMs ||
          (input.expectedBindingUpdatedAtMs !== undefined &&
            current.value.updatedAtMs !== input.expectedBindingUpdatedAtMs)
        ) {
          return yield* Effect.fail(
            "The connection changed during verification. Review its settings and run again.",
          );
        }
      });
      const verifyAuthority = checkBinding.pipe(
        Effect.mapError(
          (message) => new VerifierLauncherError({ reason: "runner_failed", message }),
        ),
        Effect.andThen(input.verifyAuthority ?? Effect.void),
      );
      const runnerExit = yield* Effect.result(
        Effect.gen(function* () {
          if (!registered || !sameManifest(registered, manifest)) {
            return yield* Effect.fail(
              "Registration changed. Reload the verifier and review its permissions.",
            );
          }
          const criteria = yield* verdicts
            .listCriteria(runInput.requestId, runInput.intentRevision)
            .pipe(Effect.mapError(() => "Check the verifier driver and retry the check."));
          const frozen = new Map<string, CriterionSpec>(
            criteria.map((criterion) => [criterion.criterionId, criterion]),
          );
          for (const criterion of runInput.criteria) {
            const original = frozen.get(criterion.criterionId);
            if (
              !original ||
              criterion.platform !== runInput.preset.platform ||
              !sameCriterion(original, criterion)
            ) {
              return yield* Effect.fail(
                "Check the output schema, verifier identity, platform and template.",
              );
            }
          }
          yield* checkBinding;
          if (input.verifyAuthority) yield* input.verifyAuthority;
          if (input.verifyLaunch) yield* input.verifyLaunch;
          active = true;
          const result = yield* Effect.suspend(() =>
            runner.run(structuredClone(runInput), {
              criterionPlatform: (id) => frozen.get(id)?.platform,
              env: stripPublicationCredentials(input.baseEnv ?? process.env),
              templateRef: pinnedTemplateRef,
              verifyAuthority,
              artifacts: makeScopedArtifacts(),
              verdicts: makeScopedVerdicts(),
              secretBindings: Object.fromEntries(
                Object.entries(bindingOpt.value.secretBindings).filter(([name]) =>
                  registered.secretNames.includes(name),
                ),
              ),
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                active = false;
              }),
            ),
            Effect.catch(() =>
              checkBinding.pipe(
                Effect.andThen(Effect.fail("Check the verifier driver and retry the check.")),
              ),
            ),
          );
          const output = structuredClone(result);
          yield* checkBinding;
          if (
            !isOutput(output) ||
            output.pluginName !== manifest.name ||
            output.pluginVersion !== manifest.version ||
            output.templateRef !== pinnedTemplateRef ||
            output.platform !== runInput.preset.platform
          ) {
            return yield* Effect.fail(
              "Check the output schema, verifier identity, platform and template.",
            );
          }
          for (const obs of output.observations) {
            if (
              allowedCriteria.get(obs.criterionId) !== obs.expected ||
              (obs.verdict !== "blocked" && (obs.blockedCause !== null || !obs.observed.trim())) ||
              obs.artifactIds.some((id) => recorded.get(id)?.criterionId !== obs.criterionId)
            ) {
              return yield* Effect.fail(
                "Return one observation per assigned criterion with evidence recorded during this launch.",
              );
            }
            allowedCriteria.delete(obs.criterionId);
          }
          return output;
        }).pipe(
          Effect.catchDefect(() =>
            Effect.fail("The runner crashed. Check its implementation before retrying."),
          ),
        ),
      );
      const blockFailedRun = Effect.fn("VerifierLauncher.blockFailedRun")(function* (
        message: string,
      ) {
        // S1-06: Write blocked verdicts for all criteria on runner_failed so prior passes cannot stay accepted.
        const failedAtMs = yield* Clock.currentTimeMillis;
        for (const criterion of runInput.criteria) {
          if (input.verifyAuthority) yield* input.verifyAuthority;
          yield* verdicts
            .submit({
              criterionId: criterion.criterionId,
              requestId: runInput.requestId,
              runId: runInput.runId,
              attemptId: runInput.attemptId,
              intentRevision: runInput.intentRevision,
              headRevision: runInput.headRevision,
              buildId: runInput.buildId,
              pluginName: manifest.name,
              pluginVersion: manifest.version,
              verdict: "blocked",
              executed: false,
              expectedSummary: criterion.expectationText,
              observedSummary: `Verifier runner ${manifest.name} failed before completing verification.`,
              blockedCause: "driver_unavailable",
              artifactIds: [],
              recordedAtMs: failedAtMs,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new VerifierLauncherError({
                    reason: "store",
                    message:
                      "Failed to block the failed verifier attempt. Check verdict storage before retrying.",
                    cause,
                  }),
              ),
            );
        }
        return yield* new VerifierLauncherError({
          reason: "runner_failed",
          message: `Verifier ${manifest.name} failed: ${message}`,
        });
      });
      if (runnerExit._tag === "Failure") {
        if (typeof runnerExit.failure !== "string") return yield* runnerExit.failure;
        return yield* blockFailedRun(runnerExit.failure);
      }
      const output = runnerExit.success;

      const submittedVerdicts: Array<VerdictRecord> = [];
      const observedByCriterion = new Map(
        output.observations.map((obs) => [obs.criterionId, obs] as const),
      );
      const headMatches = output.headRevision === runInput.headRevision;
      const buildMatches = output.buildId === runInput.buildId;

      for (const criterion of runInput.criteria) {
        if (input.verifyAuthority) yield* input.verifyAuthority;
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

        let missingProof = false;
        if (obs?.executed && (obs.verdict === "pass" || obs.verdict === "fail")) {
          missingProof = obs.artifactIds.length === 0;
          for (const id of obs.artifactIds) {
            const proof = yield* artifacts
              .readBytes(id, recorded.get(id)!.viewer)
              .pipe(Effect.result);
            if (proof._tag === "Failure" || !(yield* isReadableProof(proof.success))) {
              missingProof = true;
              break;
            }
          }
          yield* checkBinding.pipe(Effect.catch(blockFailedRun));
          if (input.verifyAuthority) yield* input.verifyAuthority;
        }
        if (obs === undefined || missingProof) {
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
              observedSummary: missingProof
                ? "Proof is missing or does not match this check. Run verification again to capture new proof."
                : "Verifier did not execute a check for this criterion.",
              blockedCause: missingProof ? "missing_artifact" : "no_check_executed",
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
            expectedSummary: criterion.expectationText,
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
