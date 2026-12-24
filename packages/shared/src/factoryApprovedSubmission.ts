import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryIdeationScenarioCriterionView } from "@t3tools/contracts/factoryIdeation";
import {
  MAX_INTAKE_IDENTIFIER_LENGTH,
  type FactoryIntakeSubmitManualPushInput,
} from "@t3tools/contracts/factoryIntake";

import { truncate } from "./String.ts";

export function parseTargetPlatforms(raw: string): Array<string> {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => TrimmedNonEmptyString.make(part));
}

export function approvedSubmissionId(approvalKey: string, sessionId: string) {
  const id = `approved:${sessionId}`;
  return approvalKey.length + 1 + id.length <= MAX_INTAKE_IDENTIFIER_LENGTH
    ? id
    : `approved-sha256:${bytesToHex(sha256(utf8ToBytes(sessionId)))}`;
}

export type ApprovedBrief = {
  revision: number;
  hash: string;
  criteria: readonly FactoryIdeationScenarioCriterionView[];
};

export function approvedFields(brief: ApprovedBrief) {
  const approvalKey = `brief-v1:${brief.revision}:${brief.hash}`;
  const observations = brief.criteria
    .map((c) => c.expectedObservations.join(" · ") || c.title)
    .join("\n");
  return {
    approvalKey,
    title: brief.criteria[0]?.title ?? "",
    // Only the queue label is bounded. Reserve space for two UTF-16 units per code point and "...".
    summary: observations.trim().length > 2_048 ? truncate(observations, 1_022) : observations,
    platformsRaw: [...new Set(brief.criteria.map((c) => c.platform ?? "web"))].join(", "),
  };
}

/**
 * Exactly what "Queue this work" submits for a frozen brief, so "Accept and queue" and a later
 * retry are one submission. Null when the brief cannot be queued as it stands.
 */
export function approvedSubmitInput(
  projectId: ProjectId,
  sessionId: string,
  brief: ApprovedBrief,
): FactoryIntakeSubmitManualPushInput | null {
  const { approvalKey, title, summary, platformsRaw } = approvedFields(brief);
  if (!title.trim() || !summary.trim() || summary.trim().length > 2_048) return null;
  return {
    projectId,
    title: TrimmedNonEmptyString.make(title.trim()),
    summary: summary.trim(),
    severity: "medium",
    targetPlatforms: parseTargetPlatforms(platformsRaw),
    clientSubmissionId: TrimmedNonEmptyString.make(
      `${approvalKey}:${approvedSubmissionId(approvalKey, sessionId)}`,
    ),
  };
}
