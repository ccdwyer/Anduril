import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId, type SteeringComposerTarget } from "@t3tools/contracts/factorySteering";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSteeringResend,
  buildSteeringSend,
  joinCorrectionText,
  resolveSteeringComposer,
  selectSteeringTarget,
  splitCorrectionText,
  type SteeringComposerState,
} from "./steeringComposer.logic.ts";

const target = (step: string, attempt: string, label: string): SteeringComposerTarget => ({
  stepId: FactoryStepId.make(step),
  attemptId: FactoryAttemptId.make(attempt),
  parentStepId: null,
  label,
});

const ios = target("step:ios", "attempt:ios-1", "iOS build");
const android = target("step:android", "attempt:android-1", "Android build");

const send = (state: SteeringComposerState, kind: "steer" | "queue" = "steer") =>
  buildSteeringSend({
    state,
    kind,
    commandId: CommandId.make("command:1"),
    author: SteeringAuthorId.make("pm:alice"),
    requestId: FactoryRequestId.make("request:1"),
    expectedIntentRevision: FactoryIntentRevision.make(2),
    content: "Use the new icon.",
  });

describe("resolveSteeringComposer", () => {
  it("leaves the upstream composer alone when no child is active", () => {
    expect(resolveSteeringComposer({ targets: [], selection: null })).toEqual({ kind: "idle" });
  });

  it("names the viewed child as the Steer target", () => {
    const state = resolveSteeringComposer({
      targets: [ios],
      selection: null,
      defaultStepId: ios.stepId,
    });
    expect(state).toEqual({
      kind: "ready",
      target: ios,
      seenAttemptId: ios.attemptId,
    });
    expect(send(state)?.target).toEqual({ stepId: ios.stepId, seenAttemptId: ios.attemptId });
  });

  it("asks the author to pick when several children are active", () => {
    const state = resolveSteeringComposer({ targets: [ios, android], selection: null });
    expect(state).toEqual({ kind: "pick", options: [ios, android], ended: null });
    expect(send(state)).toBeNull();
  });

  it("sends to the picked child among several", () => {
    const state = resolveSteeringComposer({
      targets: [ios, android],
      selection: selectSteeringTarget(android),
    });
    expect(send(state)?.target).toEqual({
      stepId: android.stepId,
      seenAttemptId: android.attemptId,
    });
  });

  it("defaults to the child whose thread is being viewed among several", () => {
    const state = resolveSteeringComposer({
      targets: [ios, android],
      selection: null,
      defaultStepId: android.stepId,
    });
    expect(state).toEqual({ kind: "ready", target: android, seenAttemptId: android.attemptId });
  });

  it("asks for a pick when the viewed child is not among the targets", () => {
    const state = resolveSteeringComposer({
      targets: [ios, android],
      selection: null,
      defaultStepId: FactoryStepId.make("step:ended"),
    });
    expect(state).toEqual({ kind: "pick", options: [ios, android], ended: null });
  });

  it("never assumes a lone unviewed recipient", () => {
    expect(send(resolveSteeringComposer({ targets: [ios], selection: null }))).toBeNull();
  });

  it("requires a new choice when the selected attempt changes", () => {
    const restarted = { ...android, attemptId: FactoryAttemptId.make("attempt:android-2") };
    const selection = selectSteeringTarget(android);
    const state = resolveSteeringComposer({ targets: [restarted], selection });
    expect(state).toMatchObject({ kind: "pick", restarted: selection });
    expect(send(state)).toBeNull();
    expect(send({ kind: "ready", target: restarted, seenAttemptId: android.attemptId })).toBeNull();
  });

  it("never falls back to another child when the picked one ended", () => {
    const picked = selectSteeringTarget(android);
    const state = resolveSteeringComposer({ targets: [ios], selection: picked });
    expect(state).toEqual({ kind: "pick", options: [ios], ended: picked });
    expect(send(state)).toBeNull();
  });

  it("does not drop back to the upstream composer when the picked child ended last", () => {
    const picked = selectSteeringTarget(android);
    const state = resolveSteeringComposer({ targets: [], selection: picked });
    expect(state).toEqual({ kind: "pick", options: [], ended: picked });
    expect(send(state)).toBeNull();
  });
});

describe("buildSteeringSend", () => {
  it("sends to the target the author was shown, even if it ended before the click", () => {
    const shown = resolveSteeringComposer({
      targets: [ios],
      selection: null,
      defaultStepId: ios.stepId,
    });
    // The iOS child ends and an Android child starts before the click: the Send still names iOS,
    // so the server reports it undeliverable instead of steering Android.
    expect(
      resolveSteeringComposer({
        targets: [android],
        selection: null,
        defaultStepId: android.stepId,
      }),
    ).toMatchObject({
      target: android,
    });
    expect(send(shown)?.target.stepId).toBe(ios.stepId);
  });

  it("queues only when the author chose Queue", () => {
    const state = resolveSteeringComposer({
      targets: [ios],
      selection: null,
      defaultStepId: ios.stepId,
    });
    expect(send(state)?.kind).toBe("steer");
    expect(send(state, "queue")?.kind).toBe("queue");
  });
});

describe("correction text around context chips", () => {
  const chip = "[npm test](t3-context://v1/terminal/terminal_1)";

  it("keeps chips out of the correction and round-trips typed text, trailing space included", () => {
    const { text, references } = splitCorrectionText(`Fix the header ${chip}`);
    expect(text).toBe("Fix the header");
    expect(references).toEqual([chip]);
    for (const typed of ["Fix the ", "Fix the header", ""]) {
      expect(splitCorrectionText(joinCorrectionText(typed, references)).text).toBe(typed);
    }
  });
});

// Q8: Send again names the Blocked command it replaces, so the server allows one re-send only.
describe("buildSteeringResend", () => {
  it("makes a new command linked to the Blocked one, aimed at the step's current attempt", () => {
    const blocked = send({ kind: "ready", target: ios, seenAttemptId: ios.attemptId });
    if (blocked === null) throw new Error("no send");
    const resend = buildSteeringResend({
      blocked: { ...blocked, resendOf: CommandId.make("command:0") },
      commandId: CommandId.make("command:2"),
      author: SteeringAuthorId.make("pm:alice"),
      kind: "steer",
      expectedIntentRevision: FactoryIntentRevision.make(3),
      currentAttemptId: FactoryAttemptId.make("attempt:ios-2"),
    });
    expect(resend).toEqual({
      ...blocked,
      commandId: CommandId.make("command:2"),
      target: { stepId: ios.stepId, seenAttemptId: FactoryAttemptId.make("attempt:ios-2") },
      expectedIntentRevision: FactoryIntentRevision.make(3),
      resendOf: blocked.commandId,
    });
  });

  // Fable 02:44 UTC: only the Stop holding the step now may be named, never the earlier one's.
  it("names the Stop holding the step now, and drops one the Blocked command named", () => {
    const blocked = send({ kind: "ready", target: ios, seenAttemptId: ios.attemptId });
    if (blocked === null) throw new Error("no send");
    const input = {
      blocked: { ...blocked, releasesStop: CommandId.make("stop:old") },
      commandId: CommandId.make("command:2"),
      author: SteeringAuthorId.make("pm:alice"),
      kind: "steer" as const,
      expectedIntentRevision: FactoryIntentRevision.make(3),
      currentAttemptId: null,
    };
    expect(buildSteeringResend(input).releasesStop).toBeUndefined();
    expect(
      buildSteeringResend({ ...input, releasesStop: CommandId.make("stop:new") }).releasesStop,
    ).toBe(CommandId.make("stop:new"));
  });
});
