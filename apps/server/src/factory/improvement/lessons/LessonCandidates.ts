// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 lesson keys.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  classifyReusability,
  findAuthorityWidening,
  lessonSimilarity,
  NEAR_DUPLICATE_SIMILARITY,
} from "./LessonFilters.ts";

export type LessonSourceKind = "verifier_failure" | "review_correction";

/**
 * One time a builder was corrected: a failing head, the change that fixed it, and the rerun that
 * passed afterwards. Without all three links there is no evidence the lesson helped.
 */
export interface LessonObservation {
  readonly observationId: string;
  readonly projectId: ProjectId;
  readonly sourceKind: LessonSourceKind;
  readonly signature: string;
  readonly text: string;
  readonly requestId: string;
  readonly failingRunId: FactoryRunId;
  readonly failingHeadSha: string;
  readonly correctiveHeadSha: string;
  readonly passingRunId: FactoryRunId;
  readonly observedAtMs: number;
}

export interface LessonVerdict {
  readonly index: number;
  readonly keep: boolean;
  readonly reason?: string;
}

/**
 * Judges which candidate texts are reusable guidance. Any failure, and any text without an explicit
 * verdict, drops the candidate: a broken classifier must never let unvetted lessons through.
 */
export type LessonClassifier = (
  texts: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyArray<LessonVerdict>, LessonClassifierError>;

export class LessonClassifierError extends Schema.TaggedError<LessonClassifierError>()(
  "LessonClassifierError",
  { message: Schema.String },
) {}

export const deterministicLessonClassifier: LessonClassifier = (texts) =>
  Effect.succeed(
    texts.map((text, index) => {
      const reason = classifyReusability(text);
      return { index, keep: reason === "reusable", reason };
    }),
  );

export type DropReason =
  | "other_project"
  | "unlinked"
  | "classifier_error"
  | "no_verdict"
  | "not_reusable"
  | "widens_authority"
  | "run_cap"
  | "repeat_in_run";

export interface DroppedObservation {
  readonly observation: LessonObservation;
  readonly reason: DropReason;
  readonly detail?: string;
}

export interface LessonGroup {
  readonly lessonKey: string;
  readonly projectId: ProjectId;
  readonly signature: string;
  readonly text: string;
  readonly observations: ReadonlyArray<LessonObservation>;
  /** Distinct requests behind the observations. Reruns of one ticket are one run of evidence. */
  readonly independentRuns: number;
  readonly ready: boolean;
}

export interface ScreenedLessons {
  readonly groups: ReadonlyArray<LessonGroup>;
  readonly dropped: ReadonlyArray<DroppedObservation>;
}

/** A lesson needs this many independent runs before it may be proposed. */
export const MIN_INDEPENDENT_RUNS = 2;
/** At most this many observations from one run count, so one noisy run cannot dominate. */
export const MAX_OBSERVATIONS_PER_RUN = 3;

const normalizeText = (text: string): string => text.trim().replace(/\s+/g, " ");

const lessonKeyFor = (projectId: ProjectId, signature: string, text: string): string =>
  `lesson:${NodeCrypto.createHash("sha256")
    .update(`${projectId}\n${signature}\n${normalizeText(text).toLowerCase()}`, "utf8")
    .digest("hex")
    .slice(0, 16)}`;

const isLinked = (observation: LessonObservation): boolean =>
  observation.failingHeadSha.trim().length > 0 &&
  observation.correctiveHeadSha.trim().length > 0 &&
  observation.passingRunId.trim().length > 0 &&
  observation.failingHeadSha.trim() !== observation.correctiveHeadSha.trim() &&
  observation.passingRunId !== observation.failingRunId;

/**
 * Turns raw observations for one project into candidate lessons. Order: project scope, evidence
 * links, classifier (fail closed), authority rule, per-run cap, then grouping of rewordings.
 */
export const screenLessonObservations = Effect.fn("Lessons.screenObservations")(function* (
  projectId: ProjectId,
  observations: ReadonlyArray<LessonObservation>,
  classify: LessonClassifier = deterministicLessonClassifier,
) {
  const dropped: Array<DroppedObservation> = [];
  const linked: Array<LessonObservation> = [];
  for (const observation of observations.toSorted(
    (a, b) => a.observedAtMs - b.observedAtMs || a.observationId.localeCompare(b.observationId),
  )) {
    if (observation.projectId !== projectId) {
      dropped.push({ observation, reason: "other_project" });
    } else if (!isLinked(observation)) {
      dropped.push({ observation, reason: "unlinked" });
    } else {
      linked.push({ ...observation, text: normalizeText(observation.text) });
    }
  }
  if (linked.length === 0) return { groups: [], dropped } satisfies ScreenedLessons;

  const texts = [...new Set(linked.map((observation) => observation.text))];
  const verdicts = yield* classify(texts).pipe(
    Effect.map((list) => ({ ok: true as const, list })),
    Effect.catchCause(() => Effect.succeed({ ok: false as const, list: [] })),
  );
  const verdictByText = new Map<string, LessonVerdict>();
  if (verdicts.ok) {
    for (const verdict of verdicts.list) {
      const text = Number.isInteger(verdict.index) ? texts[verdict.index] : undefined;
      if (text !== undefined && !verdictByText.has(text)) verdictByText.set(text, verdict);
    }
  }

  const perRun = new Map<string, number>();
  const groups: Array<{ signature: string; text: string; members: Array<LessonObservation> }> = [];
  for (const observation of linked) {
    if (!verdicts.ok) {
      dropped.push({ observation, reason: "classifier_error" });
      continue;
    }
    const verdict = verdictByText.get(observation.text);
    if (verdict === undefined) {
      dropped.push({ observation, reason: "no_verdict" });
      continue;
    }
    if (verdict.keep !== true) {
      dropped.push({
        observation,
        reason: "not_reusable",
        ...(verdict.reason !== undefined ? { detail: verdict.reason } : {}),
      });
      continue;
    }
    const widening = findAuthorityWidening(observation.text);
    if (widening !== undefined) {
      dropped.push({ observation, reason: "widens_authority", detail: widening.rule });
      continue;
    }
    const seen = perRun.get(observation.failingRunId) ?? 0;
    if (seen >= MAX_OBSERVATIONS_PER_RUN) {
      dropped.push({ observation, reason: "run_cap" });
      continue;
    }
    perRun.set(observation.failingRunId, seen + 1);

    const group = groups.find(
      (candidate) =>
        candidate.signature === observation.signature &&
        (candidate.text.toLowerCase() === observation.text.toLowerCase() ||
          lessonSimilarity(candidate.text, observation.text) >= NEAR_DUPLICATE_SIMILARITY),
    );
    if (group === undefined) {
      groups.push({
        signature: observation.signature,
        text: observation.text,
        members: [observation],
      });
    } else if (group.members.some((member) => member.failingRunId === observation.failingRunId)) {
      dropped.push({ observation, reason: "repeat_in_run" });
    } else {
      group.members.push(observation);
    }
  }

  return {
    groups: groups.map((group) => {
      const independentRuns = new Set(group.members.map((member) => member.requestId)).size;
      return {
        lessonKey: lessonKeyFor(projectId, group.signature, group.text),
        projectId,
        signature: group.signature,
        text: group.text,
        observations: group.members,
        independentRuns,
        ready: independentRuns >= MIN_INDEPENDENT_RUNS,
      } satisfies LessonGroup;
    }),
    dropped,
  } satisfies ScreenedLessons;
});
