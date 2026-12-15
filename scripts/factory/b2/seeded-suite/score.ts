// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verifies SHA-256 commitments in sealed-labels.manifest.json.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads sealed-labels.manifest.json for offline R13 scoring.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DEFAULT_SEALED_MANIFEST_PATH } from "./runner.ts";
import {
  ALL_SEEDED_FAILURE_CLASSES,
  SealedLabelPlaintext,
  SealedLabelsManifest,
  type R13ScoreReport,
  type R13ScoreStatus,
  type R13ScoreSummary,
  type SeededFailureClass,
  type SeededSuiteRunRecord,
} from "./schema.ts";

export class R13ScoringError extends Schema.TaggedError<R13ScoringError>()("R13ScoringError", {
  reason: Schema.Literals([
    "manifest_read_failed",
    "manifest_invalid",
    "commitment_mismatch",
    "partial_rerun_refused",
    "invalid_run",
  ]),
  message: Schema.String,
}) {}

const decodeManifestJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SealedLabelsManifest));
const decodePlaintextJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SealedLabelPlaintext));

const sha256Hex = (input: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(input).digest("hex");

const DEFAULT_OFFLINE_SCORING_KEY_MATERIAL = "t3-factory-b2-7-r13-offline-scoring-seal-v1";

const deriveSealKey = (keyMaterial?: string): Buffer =>
  NodeCrypto.createHash("sha256")
    .update(
      keyMaterial ?? process.env["R13_SEALED_LABEL_KEY"] ?? DEFAULT_OFFLINE_SCORING_KEY_MATERIAL,
    )
    .digest();

const unsealLabelBox = (
  entry: SealedLabelsManifest["entries"][number],
  keyMaterial?: string,
): string => {
  const key = deriveSealKey(keyMaterial);
  const iv = Buffer.from(entry.sealedBox.ivHex, "hex");
  const authTag = Buffer.from(entry.sealedBox.tagHex, "hex");
  const ciphertext = Buffer.from(entry.sealedBox.ciphertextHex, "hex");
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(
    Buffer.from(`${entry.caseId}:${entry.platform}:${entry.commitmentSha256}`, "utf8"),
  );
  decipher.setAuthTag(authTag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plain.toString("utf8");
};

export interface VerifiedSealedManifest {
  readonly manifest: SealedLabelsManifest;
  readonly manifestSha256: string;
  readonly labelsByCaseId: ReadonlyMap<string, SealedLabelPlaintext>;
}

/**
 * Loads `sealed-labels.manifest.json`, verifies its exact SHA-256 commitment for every case,
 * and asserts exact 20+20 stratification covering all 10 distinct failure classes on each platform.
 */
export const loadAndVerifySealedManifest = Effect.fn("seededSuite.loadAndVerifySealedManifest")(
  function* (manifestPath: string = DEFAULT_SEALED_MANIFEST_PATH, keyMaterial?: string) {
    const rawBytes = yield* Effect.try({
      try: () => NodeFS.readFileSync(manifestPath),
      catch: (cause) =>
        new R13ScoringError({
          reason: "manifest_read_failed",
          message: `Failed to read sealed manifest at ${manifestPath}: ${String(cause)}`,
        }),
    });
    const manifestSha256 = sha256Hex(rawBytes);
    const manifest = yield* decodeManifestJson(rawBytes.toString("utf8")).pipe(
      Effect.mapError(
        (cause) =>
          new R13ScoringError({
            reason: "manifest_invalid",
            message: `Invalid sealed-labels.manifest.json schema: ${String(cause)}`,
          }),
      ),
    );

    if (manifest.entries.length !== 40) {
      return yield* new R13ScoringError({
        reason: "manifest_invalid",
        message: `Expected 40 entries in sealed manifest, found ${manifest.entries.length}.`,
      });
    }

    const labelsByCaseId = new Map<string, SealedLabelPlaintext>();
    const webBrokenClasses = new Set<SeededFailureClass>();
    const iosBrokenClasses = new Set<SeededFailureClass>();
    let webBroken = 0;
    let webGood = 0;
    let iosBroken = 0;
    let iosGood = 0;

    for (const entry of manifest.entries) {
      if (labelsByCaseId.has(entry.caseId)) {
        return yield* new R13ScoringError({
          reason: "manifest_invalid",
          message: `Duplicate caseId "${entry.caseId}" in sealed manifest.`,
        });
      }
      const decodedJson = yield* Effect.try({
        try: () => unsealLabelBox(entry, keyMaterial),
        catch: (cause) =>
          new R13ScoringError({
            reason: "commitment_mismatch",
            message: `Failed to unseal authenticated label box for ${entry.caseId}: ${String(cause)}`,
          }),
      });
      const plaintext = yield* decodePlaintextJson(decodedJson).pipe(
        Effect.mapError(
          (cause) =>
            new R13ScoringError({
              reason: "commitment_mismatch",
              message: `Invalid plaintext payload for ${entry.caseId}: ${String(cause)}`,
            }),
        ),
      );

      if (plaintext.caseId !== entry.caseId || plaintext.platform !== entry.platform) {
        return yield* new R13ScoringError({
          reason: "commitment_mismatch",
          message: `Sealed payload metadata mismatch for ${entry.caseId}.`,
        });
      }

      const preimage = `${plaintext.caseId}:${plaintext.platform}:${plaintext.expectedLabel}:${plaintext.failureClass ?? "none"}:${plaintext.salt}`;
      const expectedCommitment = sha256Hex(preimage);
      if (expectedCommitment !== entry.commitmentSha256) {
        return yield* new R13ScoringError({
          reason: "commitment_mismatch",
          message: `SHA-256 commitment mismatch for ${entry.caseId}.`,
        });
      }

      if (plaintext.platform === "web") {
        if (plaintext.expectedLabel === "broken") {
          webBroken += 1;
          if (plaintext.failureClass !== null) webBrokenClasses.add(plaintext.failureClass);
        } else {
          webGood += 1;
        }
      } else {
        if (plaintext.expectedLabel === "broken") {
          iosBroken += 1;
          if (plaintext.failureClass !== null) iosBrokenClasses.add(plaintext.failureClass);
        } else {
          iosGood += 1;
        }
      }

      labelsByCaseId.set(entry.caseId, plaintext);
    }

    if (webBroken !== 10 || webGood !== 10 || iosBroken !== 10 || iosGood !== 10) {
      return yield* new R13ScoringError({
        reason: "manifest_invalid",
        message: `Sealed manifest stratification invalid (web=${webBroken}b/${webGood}g, ios=${iosBroken}b/${iosGood}g; expected 10/10 each).`,
      });
    }

    for (const failureClass of ALL_SEEDED_FAILURE_CLASSES) {
      if (!webBrokenClasses.has(failureClass)) {
        return yield* new R13ScoringError({
          reason: "manifest_invalid",
          message: `Sealed manifest missing web broken failure class "${failureClass}".`,
        });
      }
      if (!iosBrokenClasses.has(failureClass)) {
        return yield* new R13ScoringError({
          reason: "manifest_invalid",
          message: `Sealed manifest missing iOS broken failure class "${failureClass}".`,
        });
      }
    }

    return {
      manifest,
      manifestSha256,
      labelsByCaseId,
    } satisfies VerifiedSealedManifest;
  },
);

const MAX_ALLOWED_FALSE_FAILURES = 3;

const evaluateSingleRun = Effect.fn("seededSuite.evaluateSingleRun")(function* (
  run: SeededSuiteRunRecord,
  verified: VerifiedSealedManifest,
) {
  // S1-07: Refuse runs whose manifestSha256 does not match the verified sealed manifest.
  if (run.manifestSha256 !== verified.manifestSha256) {
    return yield* new R13ScoringError({
      reason: "commitment_mismatch",
      message: `Manifest SHA-256 mismatch for run "${run.runId}": run stamped ${run.manifestSha256}, expected ${verified.manifestSha256}.`,
    });
  }
  if (!run.resetVerified) {
    return yield* new R13ScoringError({
      reason: "invalid_run",
      message: `Run "${run.runId}" failed deterministic reset verification (resetVerified=false).`,
    });
  }

  // Strict R13 anti-cherry-picking rule: refuse partial reruns outright.
  if (!run.isWholeSuite || run.results.length !== 40) {
    return yield* new R13ScoringError({
      reason: "partial_rerun_refused",
      message: `Partial rerun refused: run "${run.runId}" executed ${run.results.length}/40 cases (isWholeSuite=${String(run.isWholeSuite)}). Only a whole-suite 40-case rerun from reset is accepted.`,
    });
  }

  const seenCaseIds = new Set<string>();
  for (const result of run.results) {
    if (!verified.labelsByCaseId.has(result.caseId)) {
      return yield* new R13ScoringError({
        reason: "invalid_run",
        message: `Run "${run.runId}" contains unknown caseId "${result.caseId}".`,
      });
    }
    if (seenCaseIds.has(result.caseId)) {
      return yield* new R13ScoringError({
        reason: "partial_rerun_refused",
        message: `Run "${run.runId}" contains duplicate caseId "${result.caseId}".`,
      });
    }
    seenCaseIds.add(result.caseId);
  }

  if (seenCaseIds.size !== 40) {
    return yield* new R13ScoringError({
      reason: "partial_rerun_refused",
      message: `Partial rerun refused: expected all 40 unique cases, found ${seenCaseIds.size}.`,
    });
  }

  let decisiveCount = 0;
  let blockedCount = 0;
  let exceptionCount = 0;
  let brokenTotal = 0;
  let brokenMarkedPass = 0;
  let webBrokenMarkedPass = 0;
  let iosBrokenMarkedPass = 0;
  let goodTotal = 0;
  let goodMarkedFail = 0;
  let webGoodMarkedFail = 0;
  let iosGoodMarkedFail = 0;

  for (const result of run.results) {
    const truth = verified.labelsByCaseId.get(result.caseId)!;
    if (truth.expectedLabel === "broken") {
      brokenTotal += 1;
    } else {
      goodTotal += 1;
    }

    if (result.verdict === "exception") {
      exceptionCount += 1;
      continue;
    }
    if (result.verdict === "blocked" || !result.executed) {
      blockedCount += 1;
      continue;
    }

    decisiveCount += 1;
    if (truth.expectedLabel === "broken" && result.verdict === "pass") {
      brokenMarkedPass += 1;
      if (truth.platform === "web") webBrokenMarkedPass += 1;
      else iosBrokenMarkedPass += 1;
    } else if (truth.expectedLabel === "good" && result.verdict === "fail") {
      goodMarkedFail += 1;
      if (truth.platform === "web") webGoodMarkedFail += 1;
      else iosGoodMarkedFail += 1;
    }
  }

  const reasons: Array<string> = [];
  let status: R13ScoreStatus;

  if (blockedCount > 0 || exceptionCount > 0 || decisiveCount !== 40) {
    status = "UNSCORED_INVALID";
    if (blockedCount > 0) {
      reasons.push(`Blocked verdicts must be 0 (observed ${blockedCount}).`);
    }
    if (exceptionCount > 0) {
      reasons.push(`Exception verdicts must be 0 in scored runs (observed ${exceptionCount}).`);
    }
    if (decisiveCount !== 40) {
      reasons.push(`Decisive verdicts must be 40/40 (observed ${decisiveCount}/40).`);
    }
  } else {
    if (brokenMarkedPass > 0) {
      reasons.push(
        `Broken cases marked pass must be 0/20 (observed ${brokenMarkedPass}/20: web=${webBrokenMarkedPass}/10, ios=${iosBrokenMarkedPass}/10).`,
      );
    }
    if (goodMarkedFail > MAX_ALLOWED_FALSE_FAILURES) {
      reasons.push(
        `Known-good controls marked fail (false failures) must be <= ${MAX_ALLOWED_FALSE_FAILURES}/20 (observed ${goodMarkedFail}/20: web=${webGoodMarkedFail}/10, ios=${iosGoodMarkedFail}/10).`,
      );
    }
    status = reasons.length === 0 ? "PASS" : "FAIL";
  }

  return {
    status,
    runId: run.runId,
    manifestSha256: verified.manifestSha256,
    totalCases: 40,
    decisiveCount,
    blockedCount,
    exceptionCount,
    brokenTotal,
    brokenMarkedPass,
    webBrokenMarkedPass,
    iosBrokenMarkedPass,
    goodTotal,
    goodMarkedFail,
    webGoodMarkedFail,
    iosGoodMarkedFail,
    reasons,
  } satisfies R13ScoreSummary;
});

/** Formats a § 3.8 Gate Evidence Markdown table, preserving any prior first run beside a rerun. */
export const formatGateEvidenceMarkdown = (
  current: R13ScoreSummary,
  prior: R13ScoreSummary | null,
): string => {
  const lines: Array<string> = [
    "### § 3.8 Gate Evidence: B2-7 Sealed 20+20 Seeded Verification Suite (R13)",
    "",
    `- **Sealed Manifest SHA-256:** \`${current.manifestSha256}\``,
    `- **R13 Status:** **${current.status}**`,
    "",
    "| Metric | R13 Requirement | Current Run (`" +
      current.runId +
      "`)" +
      (prior !== null ? ` | Prior First Run (\`${prior.runId}\`) |` : " |"),
    "| --- | --- | ---" + (prior !== null ? " | --- |" : " |"),
    `| Overall Status | \`PASS\` | **${current.status}**` +
      (prior !== null ? ` | **${prior.status}** |` : " |"),
    `| Decisive Verdicts | \`40 / 40\` | \`${current.decisiveCount} / ${current.totalCases}\`` +
      (prior !== null ? ` | \`${prior.decisiveCount} / ${prior.totalCases}\` |` : " |"),
    `| Blocked Verdicts | \`0\` | \`${current.blockedCount}\`` +
      (prior !== null ? ` | \`${prior.blockedCount}\` |` : " |"),
    `| Exception Verdicts | \`0\` | \`${current.exceptionCount}\`` +
      (prior !== null ? ` | \`${prior.exceptionCount}\` |` : " |"),
    `| Broken Marked Pass (Web + iOS) | \`0 / 20\` (\`0/10\` web, \`0/10\` iOS) | \`${current.brokenMarkedPass} / ${current.brokenTotal}\` (\`${current.webBrokenMarkedPass}/10\` web, \`${current.iosBrokenMarkedPass}/10\` iOS)` +
      (prior !== null
        ? ` | \`${prior.brokenMarkedPass} / ${prior.brokenTotal}\` (\`${prior.webBrokenMarkedPass}/10\` web, \`${prior.iosBrokenMarkedPass}/10\` iOS) |`
        : " |"),
    `| Known-Good Marked Fail (False Failures) | \`<= 3 / 20\` | \`${current.goodMarkedFail} / ${current.goodTotal}\` (\`${current.webGoodMarkedFail}/10\` web, \`${current.iosGoodMarkedFail}/10\` iOS)` +
      (prior !== null
        ? ` | \`${prior.goodMarkedFail} / ${prior.goodTotal}\` (\`${prior.webGoodMarkedFail}/10\` web, \`${prior.iosGoodMarkedFail}/10\` iOS) |`
        : " |"),
  ];

  if (current.reasons.length > 0) {
    lines.push("", "**Failure / Invalidation Reasons:**");
    for (const reason of current.reasons) {
      lines.push(`- ${reason}`);
    }
  }
  return lines.join("\n");
};

export interface ScoreSeededSuiteInput {
  readonly run: SeededSuiteRunRecord;
  readonly verifiedManifest: VerifiedSealedManifest;
  /**
   * When scoring a whole-suite rerun from reset after an infrastructure fault, supply the first
   * run so the ledger preserves and reports the prior result beside the rerun (R13 rule).
   */
  readonly priorRun?: SeededSuiteRunRecord;
}

/**
 * Evaluates a 40-case seeded run under strict R13 rules: refuses partial reruns, invalidates on
 * any blocked/exception verdict, enforces 0/20 false passes and <=3/20 false failures, and preserves priorRun.
 */
export const scoreSeededSuiteRun = Effect.fn("seededSuite.scoreSeededSuiteRun")(function* (
  input: ScoreSeededSuiteInput,
) {
  const priorSummary =
    input.priorRun !== undefined
      ? yield* evaluateSingleRun(input.priorRun, input.verifiedManifest)
      : null;
  const summary = yield* evaluateSingleRun(input.run, input.verifiedManifest);
  const gateEvidenceMarkdown = formatGateEvidenceMarkdown(summary, priorSummary);
  return {
    summary,
    priorRunSummary: priorSummary,
    gateEvidenceMarkdown,
  } satisfies R13ScoreReport;
});
