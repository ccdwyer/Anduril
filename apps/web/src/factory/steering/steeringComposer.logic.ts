import type {
  CommandId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  SteeringAuthorId,
  SteeringComposerTarget,
  SteeringSend,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";

/** The child the author chose, as it was when they chose it. */
export interface SteeringComposerSelection {
  readonly stepId: SteeringComposerTarget["stepId"];
  readonly attemptId: FactoryAttemptId;
  readonly label: string;
}

/**
 * B1-12: `idle` leaves the upstream composer in charge; `ready` steers the named target; `pick`
 * resolves no target (several children are active, or the chosen one ended) and sends nothing
 * until the author chooses.
 */
export type SteeringComposerState<T extends SteeringComposerTarget = SteeringComposerTarget> =
  | { readonly kind: "idle" }
  | {
      readonly kind: "ready";
      readonly target: T;
      /** The attempt the author saw. The server re-targets a replaced attempt of the same step. */
      readonly seenAttemptId: FactoryAttemptId;
    }
  | {
      readonly kind: "pick";
      readonly options: ReadonlyArray<T>;
      /** The chosen child, when it is no longer active. Never replaced by another child. */
      readonly ended: SteeringComposerSelection | null;
    };

/**
 * With several children and no choice made, the only default is `defaultStepId`: the child whose
 * thread the author is viewing (Fable, 2026-12-06). Anything else waits for a pick.
 */
export const resolveSteeringComposer = <T extends SteeringComposerTarget>(input: {
  readonly targets: ReadonlyArray<T>;
  readonly selection: SteeringComposerSelection | null;
  readonly defaultStepId?: SteeringComposerTarget["stepId"] | null;
}): SteeringComposerState<T> => {
  const { targets, selection } = input;
  if (selection !== null) {
    const target = targets.find((candidate) => candidate.stepId === selection.stepId);
    if (target === undefined) return { kind: "pick", options: targets, ended: selection };
    return { kind: "ready", target, seenAttemptId: selection.attemptId };
  }
  const [only, ...others] = targets;
  if (only === undefined) return { kind: "idle" };
  if (others.length > 0) {
    const viewed = targets.find((candidate) => candidate.stepId === input.defaultStepId);
    if (viewed !== undefined) {
      return { kind: "ready", target: viewed, seenAttemptId: viewed.attemptId };
    }
    return { kind: "pick", options: targets, ended: null };
  }
  return { kind: "ready", target: only, seenAttemptId: only.attemptId };
};

export const selectSteeringTarget = (
  target: SteeringComposerTarget,
): SteeringComposerSelection => ({
  stepId: target.stepId,
  attemptId: target.attemptId,
  label: target.label,
});

/**
 * Builds the Send from the state the author was shown, so a target that changes between render
 * and click is never substituted. Steer is the default; Queue is a deliberate choice. Returns
 * null when no target is resolved.
 */
export const buildSteeringSend = <T extends SteeringComposerTarget>(input: {
  readonly state: SteeringComposerState<T>;
  readonly kind: "steer" | "queue";
  readonly commandId: CommandId;
  readonly author: SteeringAuthorId;
  readonly requestId: FactoryRequestId;
  readonly expectedIntentRevision: FactoryIntentRevision;
  readonly content: string;
}): SteeringSend | null => {
  if (input.state.kind !== "ready") return null;
  return {
    commandId: input.commandId,
    author: input.author,
    requestId: input.requestId,
    target: { stepId: input.state.target.stepId, seenAttemptId: input.state.seenAttemptId },
    expectedIntentRevision: input.expectedIntentRevision,
    kind: input.kind,
    content: input.content,
  };
};

/**
 * Context chips in the stock draft stay there and are never sent: the factory composer edits only
 * the text around them. Each chip leaves with the one space before it, so text typed here survives
 * a round trip through `joinCorrectionText` unchanged (trailing spaces included).
 */
export const splitCorrectionText = (
  prompt: string,
): { readonly text: string; readonly references: ReadonlyArray<string> } => {
  const occurrences = collectComposerContextReferences(prompt);
  const text = occurrences.reduceRight((current, occurrence) => {
    const start = current[occurrence.start - 1] === " " ? occurrence.start - 1 : occurrence.start;
    return current.slice(0, start) + current.slice(occurrence.end);
  }, prompt);
  return { text, references: occurrences.map((occurrence) => occurrence.source) };
};

export const joinCorrectionText = (text: string, references: ReadonlyArray<string>): string =>
  [text, ...references].filter((part) => part.length > 0).join(" ");
