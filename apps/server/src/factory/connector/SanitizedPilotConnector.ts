// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 digests for fixture artifacts & criteria.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { PilotConnectorConfig } from "@t3tools/contracts/factoryConnector";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type { PluginManifest, VerifierRunInput } from "@t3tools/contracts/factoryPlugins";
import { PreviewCardId, type PreviewCard } from "@t3tools/contracts/factoryPreview";
import { SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { PreviewStorePort } from "../preview/PreviewStorePort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import * as VerifierLauncher from "../plugins/host/VerifierLauncher.ts";
import { WEB_VERIFIER_MANIFEST } from "../plugins/verifiers/web/manifest.ts";
import { computeWebPreviewEffectKey } from "../preview/WebPreviewSender.ts";
import {
  PilotConnectorError,
  PilotConnectorService,
  runPilotConnectorPipeline,
  type PilotConnector,
} from "./PilotConnector.ts";

const sha256 = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const SANITIZED_WEB_VERIFIER_MANIFEST: PluginManifest = WEB_VERIFIER_MANIFEST;

export const SANITIZED_PILOT_FIXTURE_CONFIG: PilotConnectorConfig = {
  connectorId: TrimmedNonEmptyString.make("connector:sanitized-fixture"),
  projectId: ProjectId.make("proj:sanitized-fixture"),
  displayName: TrimmedNonEmptyString.make("Sanitized Reference Web Pilot"),
  repoPathOrUrl: TrimmedNonEmptyString.make("fixture://reference-react-web"),
  defaultBranch: TrimmedNonEmptyString.make("main"),
  verifierPlugins: [SANITIZED_WEB_VERIFIER_MANIFEST.name],
  previewTargetKinds: ["web_preview"],
  secretNames: ["PILOT_PREVIEW_DEPLOY_TOKEN"],
  presetPaths: [TrimmedNonEmptyString.make("docs/factory/b2/presets/react-web-vite.preset.json")],
};

export interface SanitizedPilotConnectorOptions {
  /** Override fixture verdict outcome (defaults to `"pass"`). */
  readonly simulateOutcome?: "pass" | "fail" | "zero_execution";
  /** Optional host environment passed through VerifierLauncher credential stripping. */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

/**
 * B2-13 sanitized end-to-end fixture connector exercising:
 * connector -> frozen criteria -> VerifierLauncher -> ArtifactStorePort -> VerdictPort acceptance
 * -> PreviewStorePort card publication, using zero real credentials or private repo paths.
 */
const makeSanitizedPilotConnector = Effect.fn("makeSanitizedPilotConnector")(function* (
  options?: SanitizedPilotConnectorOptions,
) {
  const plugins = yield* PluginHostPort;
  const verdicts = yield* VerdictPort;
  const launcher = yield* VerifierLauncher.VerifierLauncher;
  const previews = yield* PreviewStorePort;
  const mode = options?.simulateOutcome ?? "pass";

  const connector: PilotConnector = {
    ingestRequest: Effect.fn("SanitizedPilotConnector.ingestRequest")(function* (config, request) {
      if (
        config.verifierPlugins.length !== 1 ||
        config.verifierPlugins[0] !== SANITIZED_WEB_VERIFIER_MANIFEST.name
      ) {
        return yield* new PilotConnectorError({
          stage: "config",
          message: "The sanitized web fixture requires its web verifier.",
        });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const expectation = `Fixture satisfies PM request: ${request.pmRequestText}`;
      const criteria: ReadonlyArray<CriterionSpec> = [
        {
          criterionId: CriterionId.make(`crit:${request.requestId}:r${request.intentRevision}:1`),
          requestId: request.requestId,
          intentRevision: request.intentRevision,
          platform: "web",
          title: TrimmedNonEmptyString.make("Primary user flow renders cleanly"),
          expectationText: TrimmedNonEmptyString.make(expectation),
          textSha256: sha256(new TextEncoder().encode(expectation)),
          scopeStepIds: [request.stepId],
          createdAtMs: nowMs,
        },
      ];
      const frozen = yield* verdicts
        .freezeCriteria({
          requestId: request.requestId,
          intentRevision: request.intentRevision,
          criteria,
        })
        .pipe(
          Effect.mapError(
            (error) => new PilotConnectorError({ stage: "ingestRequest", message: error.message }),
          ),
        );
      return {
        request,
        criteria: frozen,
        diagnostics: [`Frozen ${frozen.length} criterion(a) for ${request.requestId}.`],
      };
    }),

    prepareWorkspace: Effect.fn("SanitizedPilotConnector.prepareWorkspace")((config, ingested) =>
      Effect.succeed({
        repoPath: config.repoPathOrUrl,
        headRevision: ingested.request.headRevision,
        buildId: ingested.request.buildId,
        diagnostics: [
          `Prepared sanitized workspace ${config.repoPathOrUrl} at head ${ingested.request.headRevision} (${ingested.request.buildId}).`,
        ],
      }),
    ),

    runVerification: Effect.fn("SanitizedPilotConnector.runVerification")(
      function* (config, ingested, workspace) {
        yield* plugins
          .registerPlugin(SANITIZED_WEB_VERIFIER_MANIFEST)
          .pipe(
            Effect.mapError(
              (error) =>
                new PilotConnectorError({ stage: "runVerification", message: error.message }),
            ),
          );
        const existingBinding = yield* plugins
          .getBinding(config.projectId, SANITIZED_WEB_VERIFIER_MANIFEST.name)
          .pipe(
            Effect.mapError(
              (error) =>
                new PilotConnectorError({ stage: "runVerification", message: error.message }),
            ),
          );
        if (existingBinding._tag === "None") {
          yield* plugins
            .bindProject({
              projectId: config.projectId,
              pluginName: SANITIZED_WEB_VERIFIER_MANIFEST.name,
              enabled: true,
              config: {
                schemaVersion: 1,
                presetId: "react-web-vite",
                platform: "web",
                buildCommand: "npm run build",
                previewCommand: "npx vite preview --host 127.0.0.1 --port 4173",
                targetUrl: "http://127.0.0.1:4173",
                accountProvider: { mode: "none" },
                login: { mode: "none" },
              },
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new PilotConnectorError({ stage: "runVerification", message: error.message }),
              ),
            );
        }

        const runInput: VerifierRunInput = {
          requestId: ingested.request.requestId,
          runId: ingested.request.runId,
          stepId: ingested.request.stepId,
          attemptId: ingested.request.attemptId,
          projectId: config.projectId,
          intentRevision: ingested.request.intentRevision,
          headRevision: TrimmedNonEmptyString.make(workspace.headRevision),
          buildId: TrimmedNonEmptyString.make(workspace.buildId),
          repoPath: TrimmedNonEmptyString.make(workspace.repoPath),
          viewers: ingested.request.viewers,
          criteria: [...ingested.criteria],
          preset: {
            schemaVersion: 1,
            presetId: TrimmedNonEmptyString.make("react-web-vite"),
            platform: "web",
            buildCommand: TrimmedNonEmptyString.make("npm run build"),
            previewCommand: TrimmedNonEmptyString.make(
              "npx vite preview --host 127.0.0.1 --port 4173",
            ),
            targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173"),
            accountProvider: { mode: "none" },
            login: { mode: "none" },
          },
        };

        const launchResult = yield* launcher
          .launch({
            runInput,
            ...(options?.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
            runner: {
              manifest: SANITIZED_WEB_VERIFIER_MANIFEST,
              run: Effect.fn("SanitizedPilotConnector.verifierRun")(function* (input, ctx) {
                const nowMs = yield* Clock.currentTimeMillis;
                const observations = [];
                for (const criterion of input.criteria) {
                  if (mode === "zero_execution") {
                    observations.push({
                      criterionId: criterion.criterionId,
                      expected: criterion.expectationText,
                      observed: "No assertion executed in fixture.",
                      verdict: "blocked" as const,
                      executed: false,
                      blockedCause: "no_check_executed" as const,
                      artifactIds: [],
                    });
                    continue;
                  }
                  const proofBytes = new TextEncoder().encode(
                    `Simulated verifier ${mode} for ${criterion.criterionId} on ${input.headRevision} (${input.buildId})`,
                  );
                  const artifact = yield* ctx.artifacts.record({
                    requestId: input.requestId,
                    runId: input.runId,
                    stepId: input.stepId,
                    kind: "console_log",
                    mimeType: "text/plain",
                    binding: {
                      buildId: input.buildId,
                      headRevision: input.headRevision,
                      attemptId: input.attemptId,
                      criterionId: criterion.criterionId,
                      toolCallId: TrimmedNonEmptyString.make(
                        `tool:fixture:${criterion.criterionId}`,
                      ),
                      contentSha256: sha256(proofBytes),
                      intentRevision: input.intentRevision,
                      viewers: input.viewers,
                    },
                    bytes: proofBytes,
                  });
                  observations.push({
                    criterionId: criterion.criterionId,
                    expected: criterion.expectationText,
                    observed:
                      mode === "pass"
                        ? "Observed rendered fixture matching PM request."
                        : "Observed mismatch against PM request.",
                    verdict: mode === "pass" ? ("pass" as const) : ("fail" as const),
                    executed: true,
                    blockedCause: null,
                    artifactIds: [artifact.artifactId],
                  });
                }
                return {
                  pluginName: SANITIZED_WEB_VERIFIER_MANIFEST.name,
                  pluginVersion: SANITIZED_WEB_VERIFIER_MANIFEST.version,
                  platform: "web" as const,
                  headRevision: input.headRevision,
                  buildId: input.buildId,
                  templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
                  observations,
                  recordedAtMs: nowMs,
                };
              }),
            },
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new PilotConnectorError({ stage: "runVerification", message: error.message }),
            ),
          );

        const evaluated = yield* verdicts
          .evaluateRun({
            requestId: ingested.request.requestId,
            runId: ingested.request.runId,
            intentRevision: ingested.request.intentRevision,
            expectedHeadRevision: workspace.headRevision,
            expectedBuildId: workspace.buildId,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new PilotConnectorError({ stage: "runVerification", message: error.message }),
            ),
          );

        if (
          evaluated.acceptance.accepted &&
          evaluated.verdicts.some((verdict) => verdict.attemptId !== ingested.request.attemptId)
        ) {
          return yield* new PilotConnectorError({
            stage: "runVerification",
            message: "Verification belongs to a different pilot attempt.",
          });
        }
        return {
          acceptance: evaluated.acceptance,
          diagnostics: [
            `Verifier launcher ran (${launchResult.templateRef}, disabled=${launchResult.disabled}); accepted=${evaluated.acceptance.accepted}.`,
          ],
        };
      },
    ),

    publishPreview: Effect.fn("SanitizedPilotConnector.publishPreview")(
      function* (config, ingested, workspace, _verification) {
        const nowMs = yield* Clock.currentTimeMillis;
        const cards: Array<PreviewCard> = [];
        for (const kind of config.previewTargetKinds) {
          if (kind !== "web_preview") continue;
          const key = computeWebPreviewEffectKey({
            requestId: ingested.request.requestId,
            runId: ingested.request.runId,
            stepId: ingested.request.stepId,
            testedHead: workspace.headRevision,
            buildId: workspace.buildId,
          });
          const card: PreviewCard = {
            cardId: PreviewCardId.make(`preview:fixture:${key}`),
            requestId: ingested.request.requestId,
            runId: ingested.request.runId,
            stepId: ingested.request.stepId,
            intentRevision: ingested.request.intentRevision,
            artifactKind: kind,
            artifactIdentity: TrimmedNonEmptyString.make(
              `${kind}:${workspace.headRevision.slice(0, 12)}:${workspace.buildId}`,
            ),
            testedHead: TrimmedNonEmptyString.make(workspace.headRevision),
            buildId: TrimmedNonEmptyString.make(workspace.buildId),
            binaryProvenance: {
              environment: "web",
              runtimeVersion: null,
              nativeFingerprint: null,
              verifiedOnBinaryId: TrimmedNonEmptyString.make(workspace.buildId),
            },
            effectKey: SteeringEffectKey.make(`fixture:${key}`),
            state: "ready",
            remoteRef: TrimmedNonEmptyString.make(`fixture-deploy:${workspace.buildId}`),
            previewUrl: TrimmedNonEmptyString.make(
              `http://127.0.0.1:4173/preview/${encodeURIComponent(workspace.buildId)}`,
            ),
            expiresAtMs: nowMs + 86_400_000,
            edgeDetail: null,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          };
          const stored = yield* previews
            .upsertCard(card)
            .pipe(
              Effect.mapError(
                (error) =>
                  new PilotConnectorError({ stage: "publishPreview", message: error.message }),
              ),
            );
          cards.push(stored);
        }
        return {
          previewCards: cards,
          diagnostics: [`Published ${cards.length} sanitized preview card(s).`],
        };
      },
    ),
  };

  return connector;
});

export const sanitizedPilotConnectorLayer = (options?: SanitizedPilotConnectorOptions) =>
  Layer.effect(
    PilotConnectorService,
    Effect.map(makeSanitizedPilotConnector(options), (connector) =>
      PilotConnectorService.of({
        run: Effect.fn("PilotConnectorService.run")((config, request) =>
          runPilotConnectorPipeline(connector, config, request),
        ),
      }),
    ),
  );
