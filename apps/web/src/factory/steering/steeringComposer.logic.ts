import type {
  CommandId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  SteeringAuthorId,
  SteeringComposerTarget,
  SteeringSend,
} from "@t3tools/contracts";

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
export type SteeringComposerState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "ready";
      readonly target: SteeringComposerTarget;
      /** The attempt the author saw. The server re-targets a replaced attempt of the same step. */
      readonly seenAttemptId: FactoryAttemptId;
      readonly attemptChanged: boolean;
    }
  | {
      readonly kind: "pick";
      readonly options: ReadonlyArray<SteeringComposerTarget>;
      /** The chosen child, when it is no longer active. Never replaced by another child. */
      readonly ended: SteeringComposerSelection | null;
    };

export const resolveSteeringComposer = (input: {
  readonly targets: ReadonlyArray<SteeringComposerTarget>;
  readonly selection: SteeringComposerSelection | null;
}): SteeringComposerState => {
  const { targets, selection } = input;
  if (selection !== null) {
    const target = targets.find((candidate) => candidate.stepId === selection.stepId);
    if (target === undefined) return { kind: "pick", options: targets, ended: selection };
    return {
      kind: "ready",
      target,
      seenAttemptId: selection.attemptId,
      attemptChanged: target.attemptId !== selection.attemptId,
    };
  }
  const [only, ...others] = targets;
  if (only === undefined) return { kind: "idle" };
  if (others.length > 0) return { kind: "pick", options: targets, ended: null };
  return { kind: "ready", target: only, seenAttemptId: only.attemptId, attemptChanged: false };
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
export const buildSteeringSend = (input: {
  readonly state: SteeringComposerState;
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
