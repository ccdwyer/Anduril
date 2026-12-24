import { describeLandedChange, type LandedChange } from "./LandedChangeLookup.ts";
import type {
  FactoryErrorWatchBlameView,
  FactoryErrorWatchEvidence,
} from "@t3tools/contracts/factoryErrorWatch";

export interface BlameRow {
  readonly blame_status: "pending" | "assigned" | "unassigned";
  readonly blame_reason: string | null;
  readonly correlation_id: string | null;
  readonly merge_commit_sha: string | null;
  readonly owner_actor_id: string | null;
  readonly confidence_json: string | null;
}

const readConfidence = (
  json: string | null,
): { readonly level: string; readonly inputs: ReadonlyArray<FactoryErrorWatchEvidence> } => {
  if (json === null) return { level: "none", inputs: [] };
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== "object" || value === null) return { level: "none", inputs: [] };
    const level = "level" in value && typeof value.level === "string" ? value.level : "none";
    const raw = "inputs" in value && Array.isArray(value.inputs) ? value.inputs : [];
    const inputs = raw.flatMap((input: unknown) =>
      typeof input === "object" && input !== null && "name" in input
        ? [
            {
              name: String(input.name),
              value:
                "value" in input && typeof input.value === "string"
                  ? input.value
                  : JSON.stringify("value" in input ? input.value : null),
            },
          ]
        : [],
    );
    return { level, inputs };
  } catch {
    return { level: "none", inputs: [] };
  }
};

const isLevel = (level: string): level is "high" | "medium" | "low" =>
  level === "high" || level === "medium" || level === "low";

/**
 * A cause is stated only for high-confidence blame whose change Delivery still records as merged
 * at the blamed commit. Anything weaker is shown as a suggestion that carries its evidence.
 */
export const presentBlame = (
  row: BlameRow,
  landed: ReadonlyArray<LandedChange>,
): FactoryErrorWatchBlameView => {
  if (row.blame_status === "pending") {
    return { _tag: "pending", headline: "Not matched to a change yet." };
  }
  const confidence = readConfidence(row.confidence_json);
  if (
    row.blame_status === "unassigned" ||
    row.correlation_id === null ||
    row.merge_commit_sha === null ||
    !isLevel(confidence.level)
  ) {
    return {
      _tag: "unassigned",
      headline: "No change is blamed.",
      reason: row.blame_reason ?? "Error watch has no usable blame for this release.",
      evidence: confidence.inputs,
    };
  }
  const match = landed.find(
    (change) =>
      change.correlationId === row.correlation_id && change.mergeCommitSha === row.merge_commit_sha,
  );
  const label = match === undefined ? row.correlation_id : describeLandedChange(match);
  const change = {
    correlationId: row.correlation_id,
    mergeCommitSha: row.merge_commit_sha,
    label,
    ownerActorId: row.owner_actor_id,
  };
  const evidence = [{ name: "confidence", value: confidence.level }, ...confidence.inputs];
  if (match !== undefined && confidence.level === "high") {
    return { _tag: "caused_by", headline: `Caused by ${label}.`, change, level: "high", evidence };
  }
  return {
    _tag: "suggested",
    headline: `Suggested change: ${label}. Not confirmed; check the evidence.`,
    change,
    level: confidence.level,
    evidence:
      match === undefined
        ? [
            ...evidence,
            {
              name: "landed_record",
              value: `Delivery has no merged change ${row.correlation_id} at ${row.merge_commit_sha.slice(0, 7)} on record.`,
            },
          ]
        : evidence,
  };
};
