import {
  type PluginManifest,
  type VerdictRecord,
  type VerifierRunInput,
  type VerifierRunOutput,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ArtifactStorePort, type ArtifactStoreError } from "../../b2/ports/ArtifactStorePort.ts";
import { PluginHostPort } from "../../b2/ports/PluginHostPort.ts";
import { VerdictPort, type VerdictPortError } from "../../b2/ports/VerdictPort.ts";
import {
  getRegisteredTemplate,
  templateRef,
  type PromptTemplate,
} from "../../steering/templates/promptTemplates.ts";
import * as SteeringTemplateUses from "../../steering/templates/SteeringTemplateUses.ts";

/**
 * Env-var names and patterns holding publication, deployment, or signing credentials.
 * Stripped unconditionally from isolated verifier execution environments (§ 3.7).
 */
const PUBLICATION_CREDENTIAL_ENV_PATTERNS: ReadonlyArray<RegExp> = [
  /^EXPO_TOKEN$/i,
  /^EAS_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^GITHUB_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^VERCEL_TOKEN$/i,
  /^NETLIFY_AUTH_TOKEN$/i,
  /^ASANA_TOKEN$/i,
  /^ASANA_ACCESS_TOKEN$/i,
  /^AWS_SECRET_ACCESS_KEY$/i,
  /^AWS_SESSION_TOKEN$/i,
  /^APPLE_APP_SPECIFIC_PASSWORD$/i,
  /^APP_STORE_CONNECT_/i,
  /^FASTLANE_PASSWORD$/i,
  /^MATCH_PASSWORD$/i,
  /(PUBLISH|DEPLOY|SIGNING|PROVISIONING|EAS|EXPO|GITHUB|GH|NPM|ASANA)_.*(TOKEN|KEY|SECRET|PASSWORD)/i,
];

export const isPublicationCredentialEnvKey = (key: string): boolean =>
  PUBLICATION_CREDENTIAL_ENV_PATTERNS.some((pattern) => pattern.test(key));

/** Returns a shallow copy of `env` with every publication/signing credential stripped. */
export const stripPublicationCredentials = (
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isPublicationCredentialEnvKey(key)) continue;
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
      const output = yield* runner
        .run(runInput, {
          env: sanitizedEnv,
          templateRef: pinnedTemplateRef,
          artifacts,
          verdicts,
          secretBindings: bindingOpt.value.secretBindings,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new VerifierLauncherError({
                reason: "runner_failed",
                message: `Verifier ${runner.manifest.name} failed: ${String(cause)}`,
              }),
          ),
        );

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
