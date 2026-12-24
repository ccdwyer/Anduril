import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ErrorWatchError } from "./ErrorWatchRecorder.ts";
import { listLandedChanges } from "./LandedChangeLookup.ts";
import {
  decideBlame,
  releaseCommitToken,
  unassigned,
  type BlameDecision,
  type RangeBase,
} from "./ReleaseBlame.ts";
import * as ReleaseGit from "./ReleaseGit.ts";

export interface BlameOutcome {
  readonly source: string;
  readonly incidentKey: string;
  readonly release: string;
  /** `deferred`: a lookup failed, so the link stays pending and is tried again. */
  readonly outcome: "assigned" | "unassigned" | "deferred";
  readonly reason: string | null;
}

interface PendingLink {
  readonly source: string;
  readonly incident_key: string;
  readonly release: string;
  readonly first_seen_at_ms: number;
  readonly frames_json: string | null;
}

const decodeFrames = (json: string | null): ReadonlyArray<string> => {
  try {
    const value: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
};

const asErrorWatchError = (cause: { readonly _tag: string }) =>
  cause._tag === "ErrorWatchError"
    ? (cause as ErrorWatchError)
    : new ErrorWatchError({ message: "Error watch could not read its records." });

const encodeConfidence = (decision: BlameDecision): string | null =>
  decision.confidence === null ? null : JSON.stringify(decision.confidence);

/**
 * Matches each new (error, release) pair to the landed Factory change it shipped with, once.
 * Anything short of exactly one supported candidate stays unassigned with its reason.
 */
export class ErrorWatchBlame extends Context.Service<
  ErrorWatchBlame,
  {
    readonly blamePending: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<BlameOutcome>, ErrorWatchError>;
  }
>()("t3/factory/errorwatch/ErrorWatchBlame") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  /**
   * Whether the error was seen in another release first, judged by vendor times only. An undated
   * event is stored at its delivery time, which bounds the real time from above: earlier than this
   * release's first dated event proves an earlier sighting, anything else proves nothing.
   */
  const earlierSighting = Effect.fn("ErrorWatchBlame.earlierSighting")(function* (
    projectId: ProjectId,
    link: PendingLink,
  ) {
    const releases = yield* sql<{
      release: string;
      first_dated: number | null;
      first_undated: number | null;
    }>`
      SELECT release,
        MIN(CASE WHEN observed_at_ms <> received_at_ms THEN observed_at_ms END) AS first_dated,
        MIN(CASE WHEN observed_at_ms = received_at_ms THEN observed_at_ms END) AS first_undated
      FROM factory_error_watch_events
      WHERE project_id = ${projectId} AND source = ${link.source}
        AND incident_key = ${link.incident_key} AND release IS NOT NULL
        AND event_key NOT LIKE 'resolution:%'
      GROUP BY release
    `;
    const own = releases.find((row) => row.release === link.release)?.first_dated ?? null;
    const others = releases.filter((row) => row.release !== link.release);
    const before = (at: number | null) => own !== null && at !== null && at < own;
    const earlier = others
      .filter((row) => before(row.first_dated) || before(row.first_undated))
      .map((row) => ({
        release: row.release,
        at: Math.min(row.first_dated ?? Infinity, row.first_undated ?? Infinity),
      }))
      .sort((a, b) => a.at - b.at)[0];
    if (earlier !== undefined) {
      return `This error was already seen in release ${earlier.release}, before release ${link.release}.`;
    }
    const undated =
      own === null && others.length > 0
        ? link.release
        : others.find((row) => row.first_undated !== null)?.release;
    return undated === undefined
      ? null
      : `Release ${undated} has error events without a vendor time, so whether this error was seen before release ${link.release} cannot be told.`;
  });

  const decide = Effect.fn("ErrorWatchBlame.decide")(function* (
    projectId: ProjectId,
    link: PendingLink,
  ) {
    const sighting = yield* earlierSighting(projectId, link);
    if (sighting !== null) return unassigned(sighting);

    const named = releaseCommitToken(link.release);
    if ("reason" in named) return unassigned(named.reason);

    const landed = yield* listLandedChanges(sql, projectId);
    if (landed.length === 0) return unassigned("No Factory change has landed in this project.");
    const repoPaths = [...new Set(landed.flatMap((change) => change.repoPath ?? []))];
    if (repoPaths.length !== 1) {
      return unassigned(
        repoPaths.length === 0
          ? `No landed Factory change records a local repository, so release ${link.release} cannot be read.`
          : `Landed Factory changes are in ${repoPaths.length} repositories, so release ${link.release} cannot be matched.`,
      );
    }
    const repoPath = repoPaths[0]!;
    const releaseSha = yield* ReleaseGit.resolveCommit(repoPath, named.token);
    if (releaseSha === null) {
      return unassigned(
        `Release ${link.release} names commit ${named.token}, which is not in the repository.`,
      );
    }

    // The nearest earlier release this project has reported bounds the range from below.
    const others = yield* sql<{ release: string }>`
      SELECT release, MIN(first_seen_at_ms) AS seen FROM factory_error_watch_links
      WHERE project_id = ${projectId} AND source = ${link.source} AND release <> ${link.release}
      GROUP BY release ORDER BY seen DESC LIMIT 50
    `;
    let base: RangeBase | null = null;
    for (const other of others) {
      const otherToken = releaseCommitToken(other.release);
      if ("reason" in otherToken) continue;
      const sha = yield* ReleaseGit.resolveCommit(repoPath, otherToken.token);
      if (sha === null || sha === releaseSha) continue;
      if (!(yield* ReleaseGit.isAncestor(repoPath, sha, releaseSha))) continue;
      if (base === null || (yield* ReleaseGit.isAncestor(repoPath, base.sha, sha))) {
        base = { kind: "release", release: other.release, sha };
      }
    }
    if (base === null) {
      const atHead = landed.find(
        (change) => change.mergeCommitSha === releaseSha && change.landedBaseSha !== null,
      );
      if (atHead === undefined) {
        return unassigned(
          `No earlier release is known, so the changes in release ${link.release} cannot be bounded.`,
        );
      }
      base = { kind: "assumed", sha: atHead.landedBaseSha! };
    }

    const rangeCommits = yield* ReleaseGit.firstParentRange(repoPath, base.sha, releaseSha);
    const inRange = new Set(rangeCommits);
    const candidates = [];
    for (const change of landed) {
      if (!inRange.has(change.mergeCommitSha)) continue;
      candidates.push({
        change,
        changedPaths: yield* ReleaseGit.changedPaths(
          repoPath,
          change.landedBaseSha,
          change.mergeCommitSha,
        ),
      });
    }
    return decideBlame({
      release: link.release,
      releaseSha,
      base,
      rangeCommits,
      candidates,
      framePaths: decodeFrames(link.frames_json),
    });
  });

  const blamePending = Effect.fn("ErrorWatchBlame.blamePending")(function* (projectId: ProjectId) {
    const pending = yield* sql<PendingLink>`
      SELECT l.source, l.incident_key, l.release, l.first_seen_at_ms, e.frames_json
      FROM factory_error_watch_links l
      LEFT JOIN factory_error_watch_events e
        ON e.project_id = l.project_id AND e.source = l.source AND e.event_key = l.first_event_key
      WHERE l.project_id = ${projectId} AND l.blame_status = 'pending'
      ORDER BY l.first_seen_at_ms, l.incident_key, l.release
    `;
    const outcomes: BlameOutcome[] = [];
    for (const link of pending) {
      const key = { source: link.source, incidentKey: link.incident_key, release: link.release };
      const decided = yield* decide(projectId, link).pipe(
        Effect.mapError(asErrorWatchError),
        Effect.result,
      );
      if (decided._tag === "Failure") {
        yield* Effect.logWarning("Error watch could not blame a release yet; it stays pending", {
          projectId,
          ...key,
          reason: decided.failure.message,
        });
        outcomes.push({ ...key, outcome: "deferred", reason: null });
        continue;
      }
      const decision = decided.success;
      const nowMs = yield* Clock.currentTimeMillis;
      const assigned = decision.status === "assigned" ? decision.change : null;
      // Only a pending link is written, so a pair is blamed once even if two passes overlap.
      yield* sql`
        UPDATE factory_error_watch_links SET
          blame_status = ${decision.status},
          blame_reason = ${decision.status === "unassigned" ? decision.reason : null},
          correlation_id = ${assigned?.correlationId ?? null},
          merge_commit_sha = ${assigned?.mergeCommitSha ?? null},
          owner_actor_id = ${assigned?.ownerActorId ?? null},
          confidence_json = ${encodeConfidence(decision)},
          updated_at_ms = ${nowMs}
        WHERE project_id = ${projectId} AND source = ${link.source}
          AND incident_key = ${link.incident_key} AND release = ${link.release}
          AND blame_status = 'pending'
      `;
      outcomes.push({
        ...key,
        outcome: decision.status,
        reason: decision.status === "unassigned" ? decision.reason : null,
      });
    }
    return outcomes;
  }, Effect.mapError(asErrorWatchError));

  return ErrorWatchBlame.of({ blamePending });
});

export const layer: Layer.Layer<ErrorWatchBlame, never, SqlClient.SqlClient> = Layer.effect(
  ErrorWatchBlame,
  make,
);
