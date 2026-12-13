/**
 * One admission round (M5-4). A request waits behind any running or earlier-queued request in its
 * project whose footprint overlaps; waiting behind earlier waiters is what prevents starvation.
 * Free slots go to the least-loaded project, then requester, oldest first, without preemption.
 */
import {
  pathsOverlap,
  type FootprintRef,
  type PathChange,
  type PathConflict,
} from "./PathOverlap.ts";

export interface AdmissionCandidate {
  readonly requestId: string;
  readonly title: string;
  readonly projectId: string;
  readonly requesterId: string;
  readonly paths: ReadonlyArray<PathChange>;
  /** Its run finished and its change has not landed yet; it still holds its files. */
  readonly landing?: boolean;
}

type BlockerState = "running" | "landing" | "queued";

export interface AdmissionSnapshot {
  readonly capacity: number;
  readonly running: ReadonlyArray<AdmissionCandidate>;
  /** Oldest first. */
  readonly waiting: ReadonlyArray<AdmissionCandidate>;
}

export type AdmissionWaitingFor =
  | {
      readonly kind: "overlap";
      readonly requestId: string;
      readonly title: string;
      readonly blockerState: BlockerState;
      readonly left: FootprintRef;
      readonly right: FootprintRef;
    }
  | {
      readonly kind: "slot";
      readonly capacity: number;
      readonly inUse: number;
      readonly inUseByProject: number;
    };

export type AdmissionDecision =
  | { readonly _tag: "Admit"; readonly requestId: string }
  | {
      readonly _tag: "Wait";
      readonly requestId: string;
      readonly waitingFor: AdmissionWaitingFor;
      readonly reason: string;
      readonly unblocker: string;
    };

const unknownSentence = (ref: FootprintRef, subject: "This" | "That"): string | undefined => {
  if (typeof ref === "string") return undefined;
  switch (ref.unknown) {
    case "no-paths":
      return `${subject} request has not said which files it changes.`;
    case "whole-repository":
      return `${subject} request may change the whole repository (${ref.path}).`;
    case "outside-repository":
      return `${subject} request names a path outside the repository (${ref.path}).`;
  }
};

const overlapReason = (
  blocker: AdmissionCandidate,
  state: BlockerState,
  conflict: PathConflict,
): string => {
  const unknown = unknownSentence(conflict.left, "This") ?? unknownSentence(conflict.right, "That");
  const where = {
    running: "which is running",
    landing: "which has not landed yet",
    queued: "queued earlier",
  }[state];
  if (unknown !== undefined) return `Waiting for ${blocker.title}, ${where}. ${unknown}`;
  const path = String(conflict.right);
  if (state === "landing") {
    return `Waiting for ${blocker.title}, which also changes ${path} and has not landed yet.`;
  }
  const verb = state === "running" ? "which is running" : "which was queued earlier";
  return `Waiting for ${blocker.title}, ${verb} and also changes ${path}.`;
};

const unknownPhrase = (ref: FootprintRef, subject: "this request" | "it"): string | undefined => {
  if (typeof ref === "string") return undefined;
  switch (ref.unknown) {
    case "no-paths":
      return `${subject} has not said which files it changes`;
    case "whole-repository":
      return `${subject} may change the whole repository`;
    case "outside-repository":
      return `${subject} names a path outside the repository`;
  }
};

/** The thing waited on, short enough for "Waiting on …" in the activity line. */
const overlapUnblocker = (blocker: AdmissionCandidate, conflict: PathConflict): string => {
  const unknown =
    unknownPhrase(conflict.left, "this request") ?? unknownPhrase(conflict.right, "it");
  return `${blocker.title} (${unknown ?? `also changes ${String(conflict.right)}`})`;
};

const slotUnblocker = (capacity: number): string =>
  capacity <= 0 ? "a free slot (none are available)" : `a free slot (all ${capacity} in use)`;

const slotReason = (capacity: number, inUseByProject: number): string => {
  if (capacity <= 0) return "Waiting for a free slot. None are available.";
  const ofThisProject = inUseByProject > 0 ? `, ${inUseByProject} of them by this project` : "";
  return `Waiting for a free slot. All ${capacity} are in use${ofThisProject}.`;
};

const findOverlapBlocker = (
  candidate: AdmissionCandidate,
  earlier: ReadonlyArray<{
    readonly request: AdmissionCandidate;
    readonly state: BlockerState;
  }>,
): AdmissionWaitingFor | undefined => {
  for (const { request, state } of earlier) {
    if (request.projectId !== candidate.projectId) continue;
    const overlap = pathsOverlap(candidate.paths, request.paths);
    const conflict = overlap.conflicts[0];
    if (!overlap.overlaps || conflict === undefined) continue;
    return {
      kind: "overlap",
      requestId: request.requestId,
      title: request.title,
      blockerState: state,
      left: conflict.left,
      right: conflict.right,
    };
  }
  return undefined;
};

const conflictOf = (
  waitingFor: Extract<AdmissionWaitingFor, { kind: "overlap" }>,
): PathConflict => ({
  left: waitingFor.left,
  right: waitingFor.right,
});

export interface AdmissionHold {
  readonly waitingFor: AdmissionWaitingFor;
  readonly reason: string;
  readonly unblocker: string;
}

/** Overlap holds for `waiting` (oldest first), keyed by request id. Absent means no overlap. */
export const holdOverlapping = (
  running: ReadonlyArray<AdmissionCandidate>,
  waiting: ReadonlyArray<AdmissionCandidate>,
): ReadonlyMap<string, AdmissionHold> => {
  const holds = new Map<string, AdmissionHold>();
  const earlier: Array<{ request: AdmissionCandidate; state: BlockerState }> = running.map(
    (request) => ({ request, state: request.landing === true ? "landing" : "running" }),
  );
  for (const candidate of waiting) {
    const waitingFor = findOverlapBlocker(candidate, earlier);
    if (waitingFor?.kind === "overlap") {
      const blocker = earlier.find((entry) => entry.request.requestId === waitingFor.requestId)!;
      holds.set(candidate.requestId, {
        waitingFor,
        reason: overlapReason(blocker.request, blocker.state, conflictOf(waitingFor)),
        unblocker: overlapUnblocker(blocker.request, conflictOf(waitingFor)),
      });
    }
    earlier.push({ request: candidate, state: "queued" });
  }
  return holds;
};

export interface SlotClaimant {
  readonly id: string;
  readonly projectId: string;
  readonly requesterId: string;
}

/**
 * Gives free slots to `waiting` (oldest first) one at a time, least-loaded project then requester
 * first. Returns the ids admitted and a hold for every other claimant.
 */
export const allocateSlots = (input: {
  readonly capacity: number;
  readonly busy: ReadonlyArray<Omit<SlotClaimant, "id">>;
  readonly waiting: ReadonlyArray<SlotClaimant>;
}): {
  readonly admitted: ReadonlySet<string>;
  readonly holds: ReadonlyMap<string, AdmissionHold>;
} => {
  const projectLoad = new Map<string, number>();
  const requesterLoad = new Map<string, number>();
  const requesterKey = (claimant: Omit<SlotClaimant, "id">) =>
    `${claimant.projectId}\u0000${claimant.requesterId}`;
  const bump = (claimant: Omit<SlotClaimant, "id">) => {
    projectLoad.set(claimant.projectId, (projectLoad.get(claimant.projectId) ?? 0) + 1);
    const key = requesterKey(claimant);
    requesterLoad.set(key, (requesterLoad.get(key) ?? 0) + 1);
  };
  const loadOf = (claimant: SlotClaimant) =>
    [
      projectLoad.get(claimant.projectId) ?? 0,
      requesterLoad.get(requesterKey(claimant)) ?? 0,
    ] as const;
  for (const claimant of input.busy) bump(claimant);

  const admitted = new Set<string>();
  let inUse = input.busy.length;
  while (inUse < input.capacity) {
    let best: SlotClaimant | undefined;
    for (const claimant of input.waiting) {
      if (admitted.has(claimant.id)) continue;
      if (best === undefined) {
        best = claimant;
        continue;
      }
      const [project, requester] = loadOf(claimant);
      const [bestProject, bestRequester] = loadOf(best);
      if (project < bestProject || (project === bestProject && requester < bestRequester)) {
        best = claimant;
      }
    }
    if (best === undefined) break;
    admitted.add(best.id);
    bump(best);
    inUse += 1;
  }

  const holds = new Map<string, AdmissionHold>();
  for (const claimant of input.waiting) {
    if (admitted.has(claimant.id)) continue;
    const inUseByProject = projectLoad.get(claimant.projectId) ?? 0;
    holds.set(claimant.id, {
      waitingFor: { kind: "slot", capacity: input.capacity, inUse, inUseByProject },
      reason: slotReason(input.capacity, inUseByProject),
      unblocker: slotUnblocker(input.capacity),
    });
  }
  return { admitted, holds };
};

/** Overlap first, then slots among the requests no overlap holds back. */
export const decideAdmissions = (snapshot: AdmissionSnapshot): ReadonlyArray<AdmissionDecision> => {
  const overlapHolds = holdOverlapping(snapshot.running, snapshot.waiting);
  const claimant = (request: AdmissionCandidate): SlotClaimant => ({
    id: request.requestId,
    projectId: request.projectId,
    requesterId: request.requesterId,
  });
  const slots = allocateSlots({
    capacity: snapshot.capacity,
    busy: snapshot.running.map(claimant),
    waiting: snapshot.waiting
      .filter((request) => !overlapHolds.has(request.requestId))
      .map(claimant),
  });
  return snapshot.waiting.map((request): AdmissionDecision => {
    if (slots.admitted.has(request.requestId)) {
      return { _tag: "Admit", requestId: request.requestId };
    }
    const hold = overlapHolds.get(request.requestId) ?? slots.holds.get(request.requestId)!;
    return { _tag: "Wait", requestId: request.requestId, ...hold };
  });
};
