import type { CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type { FactoryCheckComparison } from "@t3tools/contracts/factoryIntake";
import type { WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";
import { completePng } from "../evidence/artifacts/ReadableProof.ts";
import { runPresetBuildAtRevision } from "../plugins/verifiers/VerifierRunnerFactory.ts";
import { makePlaywrightWebBrowserDriver } from "../plugins/verifiers/web/WebBrowserDriver.ts";
import {
  computeBuildDirectoryDigest,
  evaluateWebCriterionObservation,
  serveCandidateBuildDir,
} from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import { matchingBuild } from "../preview/BuildFiles.ts";

export interface WebComparisonInput {
  readonly projectId: string;
  readonly repo: string;
  readonly baseSha: string;
  readonly preset: WebVerifierPresetConfig;
  readonly criteria: readonly CriterionSpec[];
  readonly saved?:
    | { directory: string; requestId: string; runId: string; buildId: string }
    | undefined;
}

export const notCompared = (
  criterionId: string,
  reason: NonNullable<FactoryCheckComparison["reason"]>,
): FactoryCheckComparison => ({ criterionId, state: "not_compared", reason });

export const compareWebChecks = Effect.fn("CompareWebChecks.run")(function* (
  input: WebComparisonInput,
) {
  const { preset, criteria, saved } = input;
  const unavailable = criteria.map((c) => notCompared(c.criterionId, "unavailable"));
  const route = URL.parse(preset.targetUrl);
  if (!route || preset.login.mode !== "none" || preset.accountProvider.mode !== "none")
    return unavailable;
  const inspect = Effect.fn("CompareWebChecks.inspect")(
    function* (dir: string, digest?: string) {
      const expected =
        digest ??
        (yield* Effect.tryPromise({
          try: () => computeBuildDirectoryDigest(dir),
          catch: () => null,
        }))?.digest;
      if (!expected) return unavailable;
      const server = yield* serveCandidateBuildDir(dir, expected);
      const target = new URL(server.url);
      target.pathname = route.pathname;
      target.search = route.search;
      target.hash = route.hash;
      const session = yield* Effect.acquireRelease(
        makePlaywrightWebBrowserDriver().openSession({
          projectRoots: [input.repo, dir],
          driver: preset.browserDriver ?? "chromium",
          headless: preset.headless ?? true,
          timeoutMs: preset.timeoutMs ?? 30_000,
          targetUrl: target.href,
          ...(preset.actionResultTimeoutMs !== undefined && {
            resultTimeoutMs: preset.actionResultTimeoutMs,
          }),
        }),
        (session) => session.close(),
      );
      return yield* Effect.forEach(criteria, (criterion) =>
        Effect.gen(function* () {
          const { criterionId } = criterion;
          const page = yield* session.inspect({
            url: target.href,
            criterion,
            viewport: preset.viewport ?? { width: 1280, height: 800 },
            login: preset.login,
          });
          if (
            URL.parse(page.url)?.origin !== target.origin ||
            page.httpStatus < 200 ||
            page.httpStatus >= 300
          )
            return notCompared(criterionId, "page");
          if (
            page.networkErrors.length ||
            page.consoleErrors.length ||
            page.layoutIssues.length ||
            !page.screenshotPng ||
            !(yield* completePng(page.screenshotPng)) ||
            (yield* Effect.forEach(page.actionScreenshots ?? [], completePng)).includes(false)
          )
            return notCompared(criterionId, "unavailable");
          const result = evaluateWebCriterionObservation(criterion, page);
          if (!result.executed || result.verdict === "blocked")
            return notCompared(criterionId, "unavailable");
          return {
            criterionId,
            state: result.verdict === "pass" ? "already_true" : "not_already_true",
          } satisfies FactoryCheckComparison;
        }).pipe(Effect.orElseSucceed(() => notCompared(criterion.criterionId, "page"))),
      );
    },
    Effect.scoped,
    Effect.orElseSucceed(() => unavailable),
  );
  if (saved) {
    const match = yield* matchingBuild(
      saved.directory,
      { ...saved, headRevision: input.baseSha },
      input,
    );
    if (match) return yield* inspect(match.realBuildDir, match.digest);
  }
  let results = criteria.map((c) => notCompared(c.criterionId, "build"));
  yield* runPresetBuildAtRevision(
    input.repo,
    input.baseSha,
    preset.buildCommand,
    preset.buildOutputDir ?? "dist",
    (dir) =>
      inspect(dir).pipe(
        Effect.tap((rows) =>
          Effect.sync(() => {
            results = rows;
          }),
        ),
        Effect.asVoid,
      ),
    "base",
  );
  return results;
});
