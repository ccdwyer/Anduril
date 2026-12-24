import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
} from "@t3tools/contracts/factory";
import type {
  SteeringAuthorId,
  SteeringComposerTarget,
  SteeringSend,
} from "@t3tools/contracts/factorySteering";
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
      readonly restarted?: SteeringComposerSelection;
    };

/**
 * With no choice made, the only default is `defaultStepId`: the child whose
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
    if (target.attemptId !== selection.attemptId) {
      return { kind: "pick", options: targets, ended: null, restarted: selection };
    }
    return { kind: "ready", target, seenAttemptId: selection.attemptId };
  }
  if (targets.length === 0) return { kind: "idle" };
  const viewed = targets.find((candidate) => candidate.stepId === input.defaultStepId);
  return viewed === undefined
    ? { kind: "pick", options: targets, ended: null }
    : { kind: "ready", target: viewed, seenAttemptId: viewed.attemptId };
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
  /** The Stop holding the step, which this Send lets run again (Fable 02:44 UTC). */
  readonly releasesStop?: CommandId | null;
}): SteeringSend | null => {
  if (
    input.state.kind !== "ready" ||
    input.state.target.attemptId !== input.state.seenAttemptId ||
    input.content.trim().length === 0
  )
    return null;
  return {
    commandId: input.commandId,
    author: input.author,
    requestId: input.requestId,
    target: { stepId: input.state.target.stepId, seenAttemptId: input.state.seenAttemptId },
    expectedIntentRevision: input.expectedIntentRevision,
    kind: input.kind,
    content: input.content,
    ...(input.releasesStop == null ? {} : { releasesStop: input.releasesStop }),
  };
};

/**
 * Send again or Queue for a Blocked command: a new command with the same content, aimed at the
 * step's current attempt when it has one. `resendOf` links the Blocked command (Q8), so the server
 * allows it to be sent again once only.
 */
export const buildSteeringResend = (input: {
  readonly blocked: SteeringSend;
  readonly commandId: CommandId;
  readonly author: SteeringAuthorId;
  readonly kind: "steer" | "queue";
  readonly expectedIntentRevision: FactoryIntentRevision;
  readonly currentAttemptId: FactoryAttemptId | null;
  /** The Stop holding the step now; the earlier command's own choice never carries over. */
  readonly releasesStop?: CommandId | null;
}): SteeringSend => {
  const { releasesStop: _, ...blocked } = input.blocked;
  return {
    ...blocked,
    ...(input.releasesStop == null ? {} : { releasesStop: input.releasesStop }),
    commandId: input.commandId,
    target:
      input.currentAttemptId === null
        ? input.blocked.target
        : { stepId: input.blocked.target.stepId, seenAttemptId: input.currentAttemptId },
    author: input.author,
    kind: input.kind,
    expectedIntentRevision: input.expectedIntentRevision,
    resendOf: input.blocked.commandId,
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
