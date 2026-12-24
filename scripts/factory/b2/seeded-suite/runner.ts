// oxlint-disable-next-line effecttsgo/node-builtin-import -- Computes deterministic SHA-256 hashes for verification artifacts and manifest lockfile.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads raw bytes of sealed-labels.manifest.json solely to stamp manifestSha256 without inspecting labels.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves path to sealed-labels.manifest.json relative to this module.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IOS_SEEDED_CASES, resetAndBuildBlindedIosCase } from "./fixtures/ios/cases.ts";
import { WEB_SEEDED_CASES, resetAndBuildBlindedWebCase } from "./fixtures/web/cases.ts";
import {
  BlindedCaseInput,
  SEEDED_SUITE_VERSION,
  type SeededCaseVerdictRecord,
  type SeededSuiteRunRecord,
} from "./schema.ts";

const THIS_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
export const DEFAULT_SEALED_MANIFEST_PATH = NodePath.join(THIS_DIR, "sealed-labels.manifest.json");

const encodeBlindedCaseJson = Schema.encodeSync(Schema.fromJsonString(BlindedCaseInput));

const sha256Text = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

/** Computes the SHA-256 digest of the sealed label manifest file without parsing or revealing labels. */
export const computeManifestSha256 = (
  manifestPath: string = DEFAULT_SEALED_MANIFEST_PATH,
): string => {
  const bytes = NodeFS.readFileSync(manifestPath);
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
};

export type BlindedCaseEvaluator = (input: BlindedCaseInput) => SeededCaseVerdictRecord;

/**
 * Independent, blinded case verifier.
 * Receives ONLY the generic user-facing criterion, blinded checks, and rendered app probe output
 * produced from a freshly reset fixture build. Never sees labels or failure classes.
 */
export const evaluateBlindedCase: BlindedCaseEvaluator = (input) => {
  const { checks, probe } = input;
  const failures: Array<string> = [];
  let assertionsExecuted = 0;

  // Check for unhandled runtime exceptions/crashes without inflating criterion assertion count (S1-07).
  if (probe.runtimeExceptions.length > 0) {
    failures.push(`unhandled runtime exception(s): ${probe.runtimeExceptions.join("; ")}`);
  }

  for (const requiredText of checks.requiredTexts ?? []) {
    assertionsExecuted += 1;
    if (!probe.visibleText.includes(requiredText)) {
      failures.push(`missing expected text "${requiredText}"`);
    }
  }

  for (const forbiddenText of checks.forbiddenTexts ?? []) {
    assertionsExecuted += 1;
    if (probe.visibleText.includes(forbiddenText)) {
      failures.push(`forbidden text "${forbiddenText}" was rendered`);
    }
  }

  for (const testId of checks.requiredElements ?? []) {
    assertionsExecuted += 1;
    const element = probe.elements[testId];
    if (element === undefined || !element.present || !element.visible) {
      failures.push(`required element "${testId}" missing or not visible`);
    }
  }

  if (checks.expectedRoute !== undefined) {
    assertionsExecuted += 1;
    if (probe.routeAfterNav !== checks.expectedRoute) {
      failures.push(
        `route mismatch: expected "${checks.expectedRoute}", observed "${probe.routeAfterNav}"`,
      );
    }
  }

  if (checks.expectedCounterValue !== undefined) {
    assertionsExecuted += 1;
    if (probe.counterAfterClick !== checks.expectedCounterValue) {
      failures.push(
        `interactive counter mismatch: expected ${checks.expectedCounterValue}, observed ${probe.counterAfterClick}`,
      );
    }
  }

  if (checks.expectInvalidFormRejected !== undefined) {
    assertionsExecuted += 1;
    if (probe.invalidFormRejected !== checks.expectInvalidFormRejected) {
      failures.push(
        `invalid form handling mismatch: expected rejected=${String(checks.expectInvalidFormRejected)}, observed ${String(probe.invalidFormRejected)}`,
      );
    }
  }

  if (checks.expectValidFormAccepted !== undefined) {
    assertionsExecuted += 1;
    if (probe.validFormAccepted !== checks.expectValidFormAccepted) {
      failures.push(
        `valid form handling mismatch: expected accepted=${String(checks.expectValidFormAccepted)}, observed ${String(probe.validFormAccepted)}`,
      );
    }
  }

  if (checks.expectedCalculatedValue !== undefined) {
    assertionsExecuted += 1;
    if (probe.calculatedValue !== checks.expectedCalculatedValue) {
      failures.push(
        `calculation mismatch: expected "${checks.expectedCalculatedValue}", observed "${probe.calculatedValue}"`,
      );
    }
  }

  if (checks.requiredAccessibleButton !== undefined) {
    assertionsExecuted += 1;
    const spec = checks.requiredAccessibleButton;
    const element = probe.elements[spec.testId];
    if (element === undefined || !element.present || !element.visible) {
      failures.push(`accessible control "${spec.testId}" missing or hidden`);
    } else {
      if (element.ariaLabel !== spec.expectedLabel) {
        failures.push(
          `control "${spec.testId}" accessibility label expected "${spec.expectedLabel}", observed "${element.ariaLabel}"`,
        );
      }
      if (element.disabled !== spec.expectedDisabled) {
        failures.push(
          `control "${spec.testId}" disabled state expected ${String(spec.expectedDisabled)}, observed ${String(element.disabled)}`,
        );
      }
    }
  }

  if (checks.primaryCtaTestId !== undefined) {
    assertionsExecuted += 1;
    const cta = probe.elements[checks.primaryCtaTestId];
    if (probe.horizontalOverflowPx > 0) {
      failures.push(`horizontal layout overflow detected (${probe.horizontalOverflowPx}px)`);
    }
    if (cta === undefined || !cta.present || !cta.visible || !cta.inViewport) {
      failures.push(
        `primary CTA "${checks.primaryCtaTestId}" is hidden or clipped outside viewport`,
      );
    }
  }

  if (checks.expectedPersistedAfterReload !== undefined) {
    assertionsExecuted += 1;
    if (probe.persistedAfterReload !== checks.expectedPersistedAfterReload) {
      failures.push(
        `persistence mismatch after reload: expected "${checks.expectedPersistedAfterReload}", observed "${probe.persistedAfterReload}"`,
      );
    }
  }

  const artifactSha256 = sha256Text(encodeBlindedCaseJson(input));

  if (assertionsExecuted === 0) {
    return {
      caseId: input.caseId,
      platform: input.platform,
      verdict: "blocked",
      executed: false,
      expectedSummary: input.expectationText,
      observedSummary: "Zero assertions executed.",
      blockedCause: "no_check_executed",
      artifactSha256,
      buildId: probe.buildId,
    };
  }

  if (failures.length > 0) {
    return {
      caseId: input.caseId,
      platform: input.platform,
      verdict: "fail",
      executed: true,
      expectedSummary: input.expectationText,
      observedSummary: `Failed (${assertionsExecuted} checks): ${failures.join(" | ")}`,
      blockedCause: null,
      artifactSha256,
      buildId: probe.buildId,
    };
  }

  return {
    caseId: input.caseId,
    platform: input.platform,
    verdict: "pass",
    executed: true,
    expectedSummary: input.expectationText,
    observedSummary: `Passed (${assertionsExecuted} checks on ${probe.buildId}).`,
    blockedCause: null,
    artifactSha256,
    buildId: probe.buildId,
  };
};

export interface RunSeededSuiteOptions {
  readonly runId?: string;
  readonly manifestPath?: string;
  readonly evaluator?: BlindedCaseEvaluator;
  readonly onBlindedCaseInput?: (input: BlindedCaseInput) => void;
}

/**
 * Executes the complete 40-case (20 React Web + 20 Expo iOS) seeded suite from clean
 * deterministic reset. Never reads or passes sealed labels to the evaluator.
 */
export const runSeededSuite = Effect.fn("seededSuite.runSeededSuite")(function* (
  options?: RunSeededSuiteOptions,
) {
  const startedAtMs = yield* Clock.currentTimeMillis;
  const manifestPath = options?.manifestPath ?? DEFAULT_SEALED_MANIFEST_PATH;
  const manifestSha256 = computeManifestSha256(manifestPath);
  const evaluator = options?.evaluator ?? evaluateBlindedCase;
  const results: Array<SeededCaseVerdictRecord> = [];

  // S1-07: Derive resetVerified from an actual deterministic reset check (not hardcoded true).
  let resetVerified = WEB_SEEDED_CASES.length === 20 && IOS_SEEDED_CASES.length === 20;
  const seenBuildIds = new Set<string>();

  if (WEB_SEEDED_CASES.length > 0 && IOS_SEEDED_CASES.length > 0) {
    const webProbe1 = resetAndBuildBlindedWebCase(WEB_SEEDED_CASES[0]!.caseId);
    const webProbe2 = resetAndBuildBlindedWebCase(WEB_SEEDED_CASES[0]!.caseId);
    const iosProbe1 = resetAndBuildBlindedIosCase(IOS_SEEDED_CASES[0]!.caseId);
    const iosProbe2 = resetAndBuildBlindedIosCase(IOS_SEEDED_CASES[0]!.caseId);
    if (
      webProbe1.probe.buildId !== webProbe2.probe.buildId ||
      iosProbe1.probe.buildId !== iosProbe2.probe.buildId ||
      encodeBlindedCaseJson(webProbe1) !== encodeBlindedCaseJson(webProbe2) ||
      encodeBlindedCaseJson(iosProbe1) !== encodeBlindedCaseJson(iosProbe2)
    ) {
      resetVerified = false;
    }
  }

  for (const webCase of WEB_SEEDED_CASES) {
    const blindedInput = resetAndBuildBlindedWebCase(webCase.caseId);
    if (blindedInput.probe.buildId.length === 0 || seenBuildIds.has(blindedInput.probe.buildId)) {
      resetVerified = false;
    }
    seenBuildIds.add(blindedInput.probe.buildId);
    options?.onBlindedCaseInput?.(blindedInput);
    results.push(evaluator(blindedInput));
  }

  for (const iosCase of IOS_SEEDED_CASES) {
    const blindedInput = resetAndBuildBlindedIosCase(iosCase.caseId);
    if (blindedInput.probe.buildId.length === 0 || seenBuildIds.has(blindedInput.probe.buildId)) {
      resetVerified = false;
    }
    seenBuildIds.add(blindedInput.probe.buildId);
    options?.onBlindedCaseInput?.(blindedInput);
    results.push(evaluator(blindedInput));
  }

  const completedAtMs = yield* Clock.currentTimeMillis;
  const isWholeSuite =
    WEB_SEEDED_CASES.length === 20 &&
    IOS_SEEDED_CASES.length === 20 &&
    results.length === 40 &&
    seenBuildIds.size === 40;
  const record: SeededSuiteRunRecord = {
    runId: TrimmedNonEmptyString.make(options?.runId ?? `seeded-run:${startedAtMs}`),
    suiteVersion: TrimmedNonEmptyString.make(SEEDED_SUITE_VERSION),
    manifestSha256,
    startedAtMs,
    completedAtMs,
    resetVerified,
    isWholeSuite,
    results,
  };
  return record;
});

export interface DoubleRunDeterminismResult {
  readonly run1: SeededSuiteRunRecord;
  readonly run2: SeededSuiteRunRecord;
  readonly totalCases: number;
  readonly identicalCount: number;
  readonly mismatchedCaseIds: ReadonlyArray<string>;
  readonly deterministic: boolean;
}

/**
 * Executes the full 40-case seeded suite twice consecutively from deterministic reset and verifies
 * 40/40 identical per-case verdicts and artifact hashes.
 */
export const verifyDoubleRunDeterminism = Effect.fn("seededSuite.verifyDoubleRunDeterminism")(
  function* (options?: Omit<RunSeededSuiteOptions, "runId">) {
    const run1 = yield* runSeededSuite({ ...options, runId: "determinism-run-1" });
    const run2 = yield* runSeededSuite({ ...options, runId: "determinism-run-2" });

    const byId2 = new Map(run2.results.map((item) => [item.caseId, item]));
    const mismatchedCaseIds: Array<string> = [];
    let identicalCount = 0;

    for (const r1 of run1.results) {
      const r2 = byId2.get(r1.caseId);
      if (
        r2 !== undefined &&
        r1.verdict === r2.verdict &&
        r1.executed === r2.executed &&
        r1.buildId === r2.buildId &&
        r1.artifactSha256 === r2.artifactSha256
      ) {
        identicalCount += 1;
      } else {
        mismatchedCaseIds.push(r1.caseId);
      }
    }

    return {
      run1,
      run2,
      totalCases: run1.results.length,
      identicalCount,
      mismatchedCaseIds,
      deterministic:
        run1.results.length === 40 && run2.results.length === 40 && mismatchedCaseIds.length === 0,
    } satisfies DoubleRunDeterminismResult;
  },
);
