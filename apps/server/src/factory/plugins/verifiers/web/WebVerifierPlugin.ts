// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reads git HEAD for target build verification without hardcoding host paths.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Computes deterministic SHA-256 digests for verification artifacts and build IDs.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Inspects target build output directory asynchronously to compute a deterministic buildId.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Joins relative paths inside the target repo cleanly.
import * as NodePath from "node:path";

import {
  TrimmedNonEmptyString,
  type ArtifactBinding,
  type ArtifactId,
  type BlockedCause,
  type CriterionSpec,
  type PluginManifest,
  type VerifierCriterionObservation,
  type VerifierRunInput,
  type VerifierRunOutput,
  type WebVerifierPresetConfig,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ArtifactStorePort, type ArtifactStoreError } from "../../../b2/ports/ArtifactStorePort.ts";
import { VerdictPort, type VerdictPortError } from "../../../b2/ports/VerdictPort.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import {
  WEB_VERIFIER_MANIFEST,
  WEB_VERIFIER_PLUGIN_NAME,
  WEB_VERIFIER_PLUGIN_VERSION,
} from "./manifest.ts";
import { WebAccountProvider, type WebAccountProviderError } from "./WebAccountProvider.ts";
import { WebBrowserDriver, type WebBrowserPageObservation } from "./WebBrowserDriver.ts";

export class WebVerifierError extends Schema.TaggedError<WebVerifierError>()("WebVerifierError", {
  reason: Schema.Literals(["invalid_preset", "target_inspection_failed", "port_error"]),
  message: Schema.String,
}) {}

export interface WebTargetIdentity {
  readonly headRevision: string;
  readonly buildId: string;
}

/**
 * Inspects the built web target repository to confirm the live git `headRevision` and `buildId`
 * match the requested build before running any verification checks.
 */
export class WebTargetInspector extends Context.Service<
  WebTargetInspector,
  {
    readonly inspectTarget: (input: {
      readonly repoPath: string;
      readonly preset: WebVerifierPresetConfig;
    }) => Effect.Effect<WebTargetIdentity, WebVerifierError>;
  }
>()("t3/factory/plugins/verifiers/web/WebVerifierPlugin/WebTargetInspector") {}

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sha256Text = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const ConsoleArtifactPayload = Schema.Struct({
  url: Schema.String,
  httpStatus: Schema.Number,
  consoleErrors: Schema.Array(Schema.String),
  networkErrors: Schema.Array(Schema.String),
  layoutIssues: Schema.Array(Schema.String),
});
const encodeConsoleArtifactJson = Schema.encodeSync(Schema.fromJsonString(ConsoleArtifactPayload));

const execGitRevParseHead = (repoPath: string): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      ["rev-parse", "HEAD"],
      { cwd: repoPath, timeout: 10_000 },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`${error.message}${stderr ? ` (${stderr.trim()})` : ""}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });

export const computeDirectoryBuildId = async (repoPath: string): Promise<string | null> => {
  const distDir = NodePath.join(repoPath, "dist");
  let distStat;
  try {
    distStat = await NodeFSP.stat(distDir);
  } catch {
    return null;
  }
  if (!distStat.isDirectory()) return null;

  const hash = NodeCrypto.createHash("sha256");
  let fileCount = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = (await NodeFSP.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = NodePath.join(dir, entry.name);
      const relPath = NodePath.relative(repoPath, fullPath);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        fileCount += 1;
        hash.update(relPath);
        hash.update(await NodeFSP.readFile(fullPath));
      }
    }
  };
  await walk(distDir);
  if (fileCount === 0) return null;
  return `web-build:${hash.digest("hex").slice(0, 24)}`;
};

export const layerLiveWebTargetInspector = Layer.succeed(WebTargetInspector, {
  inspectTarget: Effect.fn("WebTargetInspector.live.inspectTarget")(function* ({ repoPath }) {
    const headRevision = yield* Effect.tryPromise({
      try: () => execGitRevParseHead(repoPath),
      catch: (cause) =>
        new WebVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to read git HEAD in ${repoPath}: ${String(cause)}`,
        }),
    });
    const buildId = yield* Effect.tryPromise({
      try: () => computeDirectoryBuildId(repoPath),
      catch: (cause) =>
        new WebVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to compute web buildId in ${repoPath}: ${String(cause)}`,
        }),
    });
    if (buildId === null) {
      // S1-14: Missing dist/ must never fall back to package.json; return empty buildId so verify blocks with build_mismatch.
      return { headRevision, buildId: "" };
    }
    return { headRevision, buildId };
  }),
});

export const layerFakeWebTargetInspector = (
  inspect: (input: {
    readonly repoPath: string;
    readonly preset: WebVerifierPresetConfig;
  }) => WebTargetIdentity | Effect.Effect<WebTargetIdentity, WebVerifierError>,
) =>
  Layer.succeed(WebTargetInspector, {
    inspectTarget: Effect.fn("WebTargetInspector.fake.inspectTarget")(function* (input) {
      const result = inspect(input);
      if (Effect.isEffect(result)) {
        return yield* result;
      }
      return result;
    }),
  });

export interface WebCriterionEvaluationResult {
  readonly verdict: "pass" | "fail" | "blocked";
  readonly executed: boolean;
  readonly expectedSummary: string;
  readonly observedSummary: string;
  readonly blockedCause: BlockedCause | null;
}

export type WebCriterionEvaluator = (
  criterion: CriterionSpec,
  observation: WebBrowserPageObservation,
) => WebCriterionEvaluationResult;

const extractQuotedTokens = (text: string): ReadonlyArray<string> => {
  const matches = [...text.matchAll(/'([^']+)'|"([^"]+)"/g)];
  return matches.map((m) => (m[1] ?? m[2] ?? "").trim()).filter((token) => token.length > 0);
};

/**
 * Default deterministic evaluator for a web criterion against a rendered page observation.
 * Checks zero-assertion guard, HTTP errors, console/network/layout errors, and quoted text
 * expectations directly from the frozen criterion (never builder notes).
 */
export const evaluateWebCriterionObservation: WebCriterionEvaluator = (criterion, observation) => {
  if (observation.assertionsExecuted !== undefined && observation.assertionsExecuted <= 0) {
    return {
      verdict: "blocked",
      executed: false,
      expectedSummary: criterion.expectationText,
      observedSummary: "Zero browser assertions were executed for this criterion.",
      blockedCause: "no_check_executed",
    };
  }

  const failures: Array<string> = [];
  // S1-05: Treat 0 (null response), 3xx, 4xx, and 5xx HTTP responses as failures.
  if (observation.httpStatus < 200 || observation.httpStatus >= 300) {
    failures.push(`HTTP status ${observation.httpStatus}`);
  }
  if (observation.consoleErrors.length > 0) {
    failures.push(`console errors: ${observation.consoleErrors.join("; ")}`);
  }
  if (observation.networkErrors.length > 0) {
    failures.push(`network errors: ${observation.networkErrors.join("; ")}`);
  }
  if (observation.layoutIssues.length > 0) {
    failures.push(`layout issues: ${observation.layoutIssues.join("; ")}`);
  }

  const combinedText = `${observation.title} ${observation.visibleText}`;
  const lowerExpectation = criterion.expectationText.toLowerCase();
  const quotedTokens = extractQuotedTokens(criterion.expectationText);
  const forbidsQuoted =
    lowerExpectation.includes("must not contain") ||
    lowerExpectation.includes("does not show") ||
    lowerExpectation.includes("no longer displays");

  // S1-05: Count criterion-specific assertions actually executed (no vacuous pass).
  let assertionsExecuted = 0;
  for (const token of quotedTokens) {
    assertionsExecuted += 1;
    const present = combinedText.includes(token);
    if (forbidsQuoted && present) {
      failures.push(`forbidden text "${token}" was still rendered`);
    } else if (!forbidsQuoted && !present) {
      failures.push(`expected text "${token}" not found in rendered text`);
    }
  }

  if (failures.length > 0) {
    return {
      verdict: "fail",
      executed: true,
      expectedSummary: criterion.expectationText,
      observedSummary: `Observed failure at ${observation.url}: ${failures.join(" | ")}.`,
      blockedCause: null,
    };
  }

  if (assertionsExecuted <= 0) {
    return {
      verdict: "blocked",
      executed: false,
      expectedSummary: criterion.expectationText,
      observedSummary:
        "No criterion-specific verifiable assertion could be executed for this criterion.",
      blockedCause: "no_check_executed",
    };
  }

  return {
    verdict: "pass",
    executed: true,
    expectedSummary: criterion.expectationText,
    observedSummary: `Verified at ${observation.url} (${assertionsExecuted} criterion assertion(s), HTTP ${observation.httpStatus}, 0 console/network/layout errors, title="${observation.title}").`,
    blockedCause: null,
  };
};

export interface VerifyWebRunInput extends VerifierRunInput {
  readonly secrets?: Readonly<Record<string, string>>;
  readonly evaluator?: WebCriterionEvaluator;
}

/**
 * B2-5 Independent Web Verifier Plugin (`factory.verifier.web`).
 * Verifies head/build identity, records 8-field artifacts, and submits verdicts without touching OutboundDispatcher.
 */
export class WebVerifierPlugin extends Context.Service<
  WebVerifierPlugin,
  {
    readonly manifest: PluginManifest;
    readonly verify: (
      input: VerifyWebRunInput,
    ) => Effect.Effect<VerifierRunOutput, WebVerifierError>;
  }
>()("t3/factory/plugins/verifiers/web/WebVerifierPlugin") {}

const mapPortError = (err: ArtifactStoreError | VerdictPortError | WebAccountProviderError) =>
  new WebVerifierError({
    reason: "port_error",
    message: err.message,
  });

const make = Effect.gen(function* () {
  const artifactStore = yield* ArtifactStorePort;
  const verdictPort = yield* VerdictPort;
  const browserDriver = yield* WebBrowserDriver;
  const accountProvider = yield* WebAccountProvider;
  const targetInspector = yield* WebTargetInspector;

  const submitBlockedForAll = Effect.fn("WebVerifierPlugin.submitBlockedForAll")(function* (
    input: VerifyWebRunInput,
    criteria: ReadonlyArray<CriterionSpec>,
    cause: BlockedCause,
    observedSummary: string,
    recordedAtMs: number,
  ) {
    const observations: Array<VerifierCriterionObservation> = [];
    for (const criterion of criteria) {
      yield* verdictPort
        .submit({
          criterionId: criterion.criterionId,
          requestId: input.requestId,
          runId: input.runId,
          attemptId: input.attemptId,
          intentRevision: input.intentRevision,
          headRevision: input.headRevision,
          buildId: input.buildId,
          pluginName: WEB_VERIFIER_PLUGIN_NAME,
          pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
          verdict: "blocked",
          executed: false,
          expectedSummary: criterion.expectationText,
          observedSummary,
          blockedCause: cause,
          artifactIds: [],
          recordedAtMs,
        })
        .pipe(Effect.mapError(mapPortError));
      observations.push({
        criterionId: criterion.criterionId,
        expected: criterion.expectationText,
        observed: observedSummary,
        verdict: "blocked",
        executed: false,
        blockedCause: cause,
        artifactIds: [],
      });
    }
    return {
      pluginName: WEB_VERIFIER_PLUGIN_NAME,
      pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
      platform: "web" as const,
      headRevision: input.headRevision,
      buildId: input.buildId,
      templateRef: TrimmedNonEmptyString.make(B2_TEMPLATE_REFS.verifier),
      observations,
      recordedAtMs,
    } satisfies VerifierRunOutput;
  });

  const verify = Effect.fn("WebVerifierPlugin.verify")(function* (input: VerifyWebRunInput) {
    if (input.preset.platform !== "web") {
      return yield* new WebVerifierError({
        reason: "invalid_preset",
        message: `WebVerifierPlugin requires a web preset, received platform "${input.preset.platform}".`,
      });
    }
    const preset = input.preset;
    const webCriteria = input.criteria.filter((criterion) => criterion.platform === "web");
    const recordedAtMs = yield* Clock.currentTimeMillis;

    // 1. Verify target git headRevision & buildId match requested head before running any check.
    const actualTarget = yield* targetInspector.inspectTarget({
      repoPath: input.repoPath,
      preset,
    });
    if (actualTarget.headRevision !== input.headRevision) {
      return yield* submitBlockedForAll(
        input,
        webCriteria,
        "head_mismatch",
        `Target git head mismatch: expected ${input.headRevision}, observed ${actualTarget.headRevision}.`,
        recordedAtMs,
      );
    }
    if (actualTarget.buildId.length === 0 || actualTarget.buildId !== input.buildId) {
      return yield* submitBlockedForAll(
        input,
        webCriteria,
        "build_mismatch",
        actualTarget.buildId.length === 0
          ? `Target web build output dist/ is missing in ${input.repoPath}; refusing to verify unbuilt target.`
          : `Target web buildId mismatch: expected ${input.buildId}, observed ${actualTarget.buildId}.`,
        recordedAtMs,
      );
    }

    // 2. Prepare pluggable account provider (defaults to no-op for public apps).
    const accountExit = yield* Effect.result(
      accountProvider.prepare({
        config: preset.accountProvider,
        login: preset.login,
        repoPath: input.repoPath,
        ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
      }),
    );
    if (accountExit._tag === "Failure") {
      return yield* submitBlockedForAll(
        input,
        webCriteria,
        "driver_unavailable",
        `Account provider preparation failed: ${accountExit.failure.message}`,
        recordedAtMs,
      );
    }
    const accountContext = accountExit.success;

    return yield* Effect.gen(function* () {
      // 3. Open browser session (supports http:// and https://; launch failure -> blocked).
      const sessionExit = yield* Effect.result(
        browserDriver.openSession({
          driver: preset.browserDriver ?? "chromium",
          headless: preset.headless ?? true,
          targetUrl: preset.targetUrl,
          timeoutMs: preset.timeoutMs ?? 30_000,
        }),
      );
      if (sessionExit._tag === "Failure") {
        return yield* submitBlockedForAll(
          input,
          webCriteria,
          "driver_unavailable",
          `Browser driver failed to open ${preset.targetUrl}: ${sessionExit.failure.message}`,
          recordedAtMs,
        );
      }
      const session = sessionExit.success;

      return yield* Effect.gen(function* () {
        const viewport = preset.viewport ?? { width: 1280, height: 800 };
        const evaluator = input.evaluator ?? evaluateWebCriterionObservation;
        const observations: Array<VerifierCriterionObservation> = [];
        let callIndex = 0;

        for (const criterion of webCriteria) {
          const inspectExit = yield* Effect.result(
            session.inspect({
              url: preset.targetUrl,
              criterion,
              viewport,
              headers: accountContext.headers,
              cookies: accountContext.cookies,
              login: preset.login,
              ...(accountContext.credentials !== undefined
                ? { credentials: accountContext.credentials }
                : {}),
            }),
          );

          if (inspectExit._tag === "Failure") {
            const observed = `Browser inspection failed for ${preset.targetUrl}: ${inspectExit.failure.message}`;
            yield* verdictPort
              .submit({
                criterionId: criterion.criterionId,
                requestId: input.requestId,
                runId: input.runId,
                attemptId: input.attemptId,
                intentRevision: input.intentRevision,
                headRevision: input.headRevision,
                buildId: input.buildId,
                pluginName: WEB_VERIFIER_PLUGIN_NAME,
                pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
                verdict: "blocked",
                executed: false,
                expectedSummary: criterion.expectationText,
                observedSummary: observed,
                blockedCause: "driver_unavailable",
                artifactIds: [],
                recordedAtMs,
              })
              .pipe(Effect.mapError(mapPortError));
            observations.push({
              criterionId: criterion.criterionId,
              expected: criterion.expectationText,
              observed,
              verdict: "blocked",
              executed: false,
              blockedCause: "driver_unavailable",
              artifactIds: [],
            });
            continue;
          }

          const pageObs = inspectExit.success;
          const evaluation = evaluator(criterion, pageObs);
          const artifactIds: Array<ArtifactId> = [];

          const recordProof = Effect.fn("WebVerifierPlugin.recordProof")(function* (
            kind: "screenshot" | "dom_snapshot" | "console_log",
            mimeType: string,
            bytes: Uint8Array,
          ) {
            callIndex += 1;
            const toolCallId = TrimmedNonEmptyString.make(
              `web-verifier:${sha256Text(`${input.runId}:${input.attemptId}:${criterion.criterionId}:${kind}:${callIndex}`).slice(0, 16)}`,
            );
            const binding: ArtifactBinding = {
              buildId: input.buildId,
              headRevision: input.headRevision,
              attemptId: input.attemptId,
              criterionId: criterion.criterionId,
              toolCallId,
              contentSha256: sha256Hex(bytes),
              intentRevision: input.intentRevision,
              viewers: input.viewers,
            };
            const artifact = yield* artifactStore
              .record({
                requestId: input.requestId,
                runId: input.runId,
                stepId: input.stepId,
                kind,
                mimeType,
                binding,
                bytes,
                recordedAtMs,
              })
              .pipe(Effect.mapError(mapPortError));
            artifactIds.push(artifact.artifactId);
          });

          if (evaluation.executed) {
            // S1-05: Only record a screenshot proof when a real screenshot was captured (never fake 1x1 PNG).
            if (pageObs.screenshotPng !== null && pageObs.screenshotPng.byteLength > 0) {
              yield* recordProof("screenshot", "image/png", pageObs.screenshotPng);
            }
            yield* recordProof("dom_snapshot", "text/html", textBytes(pageObs.domHtml));
            const consolePayload = encodeConsoleArtifactJson({
              url: pageObs.url,
              httpStatus: pageObs.httpStatus,
              consoleErrors: [...pageObs.consoleErrors],
              networkErrors: [...pageObs.networkErrors],
              layoutIssues: [...pageObs.layoutIssues],
            });
            yield* recordProof("console_log", "application/json", textBytes(consolePayload));
          }

          const finalVerdict = !evaluation.executed
            ? ("blocked" as const)
            : evaluation.verdict === "pass" && artifactIds.length === 0
              ? ("blocked" as const)
              : evaluation.verdict;
          const finalBlockedCause: BlockedCause | null =
            finalVerdict === "blocked"
              ? (evaluation.blockedCause ??
                (!evaluation.executed ? "no_check_executed" : "missing_artifact"))
              : null;

          yield* verdictPort
            .submit({
              criterionId: criterion.criterionId,
              requestId: input.requestId,
              runId: input.runId,
              attemptId: input.attemptId,
              intentRevision: input.intentRevision,
              headRevision: input.headRevision,
              buildId: input.buildId,
              pluginName: WEB_VERIFIER_PLUGIN_NAME,
              pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
              verdict: finalVerdict,
              executed: evaluation.executed,
              expectedSummary: evaluation.expectedSummary,
              observedSummary: evaluation.observedSummary,
              blockedCause: finalBlockedCause,
              artifactIds,
              recordedAtMs,
            })
            .pipe(Effect.mapError(mapPortError));

          observations.push({
            criterionId: criterion.criterionId,
            expected: evaluation.expectedSummary,
            observed: evaluation.observedSummary,
            verdict: finalVerdict,
            executed: evaluation.executed,
            blockedCause: finalBlockedCause,
            artifactIds,
          });
        }

        return {
          pluginName: WEB_VERIFIER_PLUGIN_NAME,
          pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
          platform: "web" as const,
          headRevision: input.headRevision,
          buildId: input.buildId,
          templateRef: TrimmedNonEmptyString.make(B2_TEMPLATE_REFS.verifier),
          observations,
          recordedAtMs,
        } satisfies VerifierRunOutput;
      }).pipe(Effect.ensuring(session.close()));
    }).pipe(Effect.ensuring(accountContext.cleanup()));
  });

  return WebVerifierPlugin.of({
    manifest: WEB_VERIFIER_MANIFEST,
    verify,
  });
});

export const layer = Layer.effect(WebVerifierPlugin, make);
