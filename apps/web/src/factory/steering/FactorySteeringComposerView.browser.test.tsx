import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  SteeringAuthorId,
  SteeringHoldId,
  type SteeringReceipt,
} from "@t3tools/contracts/factorySteering";
import type {
  SteeringConfirmation,
  SteeringStopHoldView,
} from "@t3tools/contracts/factorySteeringRpc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { FactoryComposerTarget } from "./factoryComposerModel";
import {
  FactorySteeringComposerView,
  type FactorySteeringComposerViewProps,
} from "./FactorySteeringComposerView";
import type { SteeringOutboxEntry } from "./steeringCommandView";
import { resolveSteeringComposer, selectSteeringTarget } from "./steeringComposer.logic";

const target = (
  name: string,
  capabilities: FactoryComposerTarget["capabilities"],
  harness = "codex",
  unavailable: FactoryComposerTarget["unavailable"] = null,
): FactoryComposerTarget => ({
  stepId: FactoryStepId.make(`step:${name}`),
  attemptId: FactoryAttemptId.make(`attempt:${name}-1`),
  parentStepId: null,
  label: `${name} build`,
  threadId: ThreadId.make(`thread:${name}`),
  role: "child",
  harness,
  capabilities,
  unavailable,
});

const ios = target("iOS", { sameTurn: true, nextTurn: false });
const android = target("Android", { sameTurn: true, nextTurn: true });
const claude = target(
  "Claude",
  { sameTurn: false, nextTurn: false },
  "claudeAgent",
  "harness_cannot_take_corrections",
);

const props = (
  overrides: Partial<FactorySteeringComposerViewProps> = {},
): FactorySteeringComposerViewProps => {
  const targets = overrides.targets ?? [ios];
  return {
    state: resolveSteeringComposer({
      targets,
      selection: null,
      defaultStepId: targets.length === 1 ? (targets[0]?.stepId ?? null) : null,
    }),
    targets,
    rootTargetable: true,
    controlMode: "open",
    controlReason: null,
    controlSetAtMs: null,
    text: "",
    heldAttachmentCount: 0,
    offline: false,
    canSend: true,
    entries: [],
    stopHolds: [],
    formatServerTime: (ms) => `t+${ms}`,
    formatServerDateTime: (ms) => `d+${ms}`,
    onTextChange: vi.fn(),
    onPick: vi.fn(),
    onChangeTarget: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onConfirm: vi.fn(),
    onWithdraw: vi.fn(),
    onEscalate: vi.fn(),
    onClarify: vi.fn(),
    onQueueNextTurn: vi.fn(),
    onResend: vi.fn(),
    onResendRelease: vi.fn(),
    onChooseTarget: vi.fn(),
    ...overrides,
  };
};

const commandId = CommandId.make("command:1");

const entry = (
  receipt: Partial<SteeringReceipt> | null,
  status: Partial<NonNullable<SteeringOutboxEntry["record"]>["status"]> = {},
  transport: SteeringOutboxEntry["transport"] = receipt === null ? "unsent" : "received",
  confirmation: SteeringConfirmation | null = null,
): SteeringOutboxEntry => ({
  send: {
    commandId,
    author: SteeringAuthorId.make("pm:alice"),
    requestId: FactoryRequestId.make("request:1"),
    target: { stepId: ios.stepId, seenAttemptId: ios.attemptId },
    expectedIntentRevision: FactoryIntentRevision.make(2),
    kind: "steer",
    content: "Use the new icon.",
  },
  targetLabel: ios.label,
  attempt: 0,
  createdAt: 0,
  transport,
  rejection: null,
  record:
    receipt === null
      ? null
      : {
          receipt: {
            commandId,
            requestId: FactoryRequestId.make("request:1"),
            kind: "steer",
            receiptOrder: 0,
            deliveryState: "received",
            targetAttemptId: ios.attemptId,
            retargetedFromAttemptId: null,
            currentIntentRevision: null,
            undeliverableReason: null,
            stopRelease: null,
            holds: [
              {
                holdId: SteeringHoldId.make("hold:1"),
                commandId,
                stepId: ios.stepId,
                state: "held",
                classification: "pending",
              },
            ],
            ...receipt,
          },
          status: {
            blockedReason: null,
            toolWait: null,
            deliveryLevel: null,
            continued: false,
            notApplied: null,
            verified: null,
            escalation: null,
            escalationRecipient: null,
            escalationRecipientMissingReason: null,
            blockedEscalation: null,
            duplicateAtMs: null,
            stoppedBy: null,
            withdrawnTooLate: false,
            ...status,
          },
          confirmation,
        },
});

const stopId = CommandId.make("stop:1");
const stopHold = (overrides: Partial<SteeringStopHoldView> = {}): SteeringStopHoldView => ({
  commandId: stopId,
  stepId: ios.stepId,
  label: ios.label,
  stoppedAtMs: 5,
  settledBy: "turn_end",
  state: "holding",
  reapplied: [],
  notHoldingAtMs: null,
  runLive: false,
  released: null,
  escalation: null,
  ...overrides,
});

describe("FactorySteeringComposerView", () => {
  it("keeps drafts and receipts readable without offering Stop or correction actions to a viewer", async () => {
    const viewer = (targets: FactoryComposerTarget[]) => (
      <FactorySteeringComposerView
        {...props({
          targets,
          text: "Use the new icon.",
          canSend: false,
          author: null,
          entries: [entry({ deliveryState: "blocked" }, { blockedReason: "ran_after_turn" })],
        })}
      />
    );
    await using screen = await render(viewer([ios]));
    await expect.element(screen.getByRole("textbox")).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Steer iOS build" })).toBeDisabled();
    await expect.element(screen.getByTestId("factory-command-status")).toBeVisible();
    expect(screen.getByRole("button", { name: /^Stop / }).elements()).toHaveLength(0);
    await screen.rerender(viewer([ios, android]));
    await expect.element(screen.getByRole("radio", { name: /Android build/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Stop / }).elements()).toHaveLength(0);
  });

  it("names the single target beside Steer and sends Steer on Enter", async () => {
    const onSend = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView {...props({ text: "Use the new icon.", onSend })} />,
    );
    await expect.element(screen.getByTestId("factory-steer-target")).toHaveTextContent("iOS build");
    await expect.element(screen.getByRole("button", { name: "Steer iOS build" })).toBeEnabled();
    await userEvent.type(screen.getByRole("textbox"), "{Enter}");
    expect(onSend).toHaveBeenCalledWith("steer");
  });

  it("numbers matching names and stops exactly the chosen step without printing ids", async () => {
    const onStop = vi.fn();
    const targets = [ios, android].map((item) => ({ ...item, label: "Builder" }));
    await using screen = await render(
      <FactorySteeringComposerView {...props({ targets, onStop })} />,
    );
    expect(screen.container.textContent).not.toContain("step:");
    await userEvent.hover(screen.getByText("Builder 1", { exact: true }));
    await expect.element(page.getByText("step:iOS", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Stop Builder 2" }));
    expect(onStop).toHaveBeenCalledWith(android.stepId);
  });

  it("sends nothing until the author picks one of several children", async () => {
    const onSend = vi.fn();
    const onPick = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({ targets: [ios, android], text: "Use the new icon.", onSend, onPick })}
      />,
    );
    await expect.element(screen.getByRole("button", { name: "Steer" })).toBeDisabled();
    await userEvent.type(screen.getByRole("textbox"), "{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    // The unstyled test page gives the radio no size, so press it from the keyboard.
    (screen.getByRole("radio", { name: /Android build/ }).element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    expect(onPick).toHaveBeenCalledWith(android);
  });

  it("says the chosen child ended and offers the remaining ones, never switching silently", async () => {
    const state = resolveSteeringComposer({
      targets: [ios],
      selection: selectSteeringTarget(android),
    });
    await using screen = await render(
      <FactorySteeringComposerView {...props({ targets: [ios], state, text: "x" })} />,
    );
    await expect
      .element(screen.getByText("Android build has ended. Choose who receives this instead."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Steer" })).toBeDisabled();
  });

  it("offers Queue only as a separate button and only where the target takes it", async () => {
    const onSend = vi.fn();
    await using queueable = await render(
      <FactorySteeringComposerView
        {...props({ targets: [android], text: "Later, please.", onSend })}
      />,
    );
    await userEvent.click(queueable.getByRole("button", { name: "Queue for next turn" }));
    expect(onSend).toHaveBeenCalledWith("queue");
    await queueable.unmount();

    await using steerOnly = await render(
      <FactorySteeringComposerView {...props({ targets: [ios], text: "Now." })} />,
    );
    await expect
      .element(steerOnly.getByRole("button", { name: "Queue for next turn" }))
      .not.toBeInTheDocument();
  });

  it("shows a harness limitation before typing and keeps Stop reachable", async () => {
    const onStop = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView {...props({ targets: [claude], text: "Fix it.", onStop })} />,
    );
    await expect
      .element(
        screen.getByText(
          "Claude can't take a correction during a run yet. Stop is still available.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Steer Claude build" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Stop Claude build" }));
    expect(onStop).toHaveBeenCalledWith(claude.stepId);

    await screen.rerender(
      <FactorySteeringComposerView {...props({ targets: [claude], canStop: false })} />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Stop Claude build" }))
      .not.toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Factory steering" }).element().textContent,
    ).not.toContain("Stop is still available.");
    await expect.element(screen.getByText("Claude · Unavailable")).toBeVisible();
  });

  it("says a step can't take a correction when its capabilities are both off", async () => {
    const other = target("Other", { sameTurn: false, nextTurn: false }, "opencode");
    await using screen = await render(
      <FactorySteeringComposerView {...props({ targets: [other], text: "Fix it." })} />,
    );
    await expect
      .element(
        screen.getByText("This step can't take a correction right now. Stop is still available."),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Stop Other build" })).toBeEnabled();
  });

  it("states the text-only limit, held attachments and a root that cannot be targeted", async () => {
    await using screen = await render(
      <FactorySteeringComposerView {...props({ heldAttachmentCount: 2, rootTargetable: false })} />,
    );
    await expect
      .element(screen.getByText("Text only during a factory run: attachments and voice are off."))
      .toBeVisible();
    await expect
      .element(
        screen.getByText("2 attached items stay in your draft. They can't be sent during a run."),
      )
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "The request's own agent isn't running, so it can't receive a correction.",
        ),
      )
      .toBeVisible();
  });

  it("shows freeze without refusing a Send", async () => {
    const onSend = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView {...props({ controlMode: "freeze", text: "Wait.", onSend })} />,
    );
    await expect
      .element(
        screen.getByText(
          "Factory frozen: a correction still reaches a turn that is open. One that needs a new turn is held during the freeze",
        ),
      )
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Steer iOS build" }));
    expect(onSend).toHaveBeenCalledWith("steer");
  });

  // Fable Q5 (b): the mode in force shows why and since when it was set. Drain never holds a Send
  // (Steering, B1-18), so its banner never speaks of a lift.
  it("shows the mode's reason and when it was set, and never says drain waits for a lift", async () => {
    const control = { controlReason: "Release audit", controlSetAtMs: 5 };
    await using screen = await render(
      <FactorySteeringComposerView {...props({ controlMode: "freeze", ...control })} />,
    );
    await expect
      .element(screen.getByTestId("factory-control-banner"))
      .toHaveTextContent(
        "Factory frozen: a correction still reaches a turn that is open. One that needs a new turn is held during the freezeSince d+5: Release audit",
      );
    await screen.rerender(
      <FactorySteeringComposerView {...props({ controlMode: "drain", ...control })} />,
    );
    await expect
      .element(screen.getByTestId("factory-control-banner"))
      .toHaveTextContent(
        "Factory draining: corrections are received; no new requests startSince d+5: Release audit",
      );
    await screen.rerender(
      <FactorySteeringComposerView {...props({ controlMode: "open", ...control })} />,
    );
    await expect.element(screen.getByTestId("factory-control-banner")).not.toBeInTheDocument();
  });

  // B1-18: a Send the freeze holds says it goes when the freeze lifts; a stored verdict the freeze
  // keeps from releasing publishing leaves the hold pending (Sol S1), and says so.
  it("says what the freeze holds on a correction and on its publishing", async () => {
    const withFreeze = (
      base: SteeringOutboxEntry,
      flags: { frozen?: boolean; holdFrozen?: boolean },
    ): SteeringOutboxEntry => ({ ...base, record: { ...base.record!, ...flags } });
    // Sol S3: a continuation the freeze holds has not started, so it does not say it continued.
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            withFreeze(entry({ deliveryState: "routed" }, { continued: true }), { frozen: true }),
          ],
        })}
      />,
    );
    await expect
      .element(screen.getByTestId("factory-command-frozen"))
      .toHaveTextContent("Held by the freeze: it goes to the agent when the freeze lifts");
    await expect.element(screen.getByText(/continued in a new turn/)).not.toBeInTheDocument();

    await screen.rerender(
      <FactorySteeringComposerView
        {...props({ entries: [withFreeze(entry({}), { holdFrozen: true })] })}
      />,
    );
    await expect
      .element(
        screen.getByText(
          "The factory has checked this; publishing stays held until the freeze lifts",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText(/factory checks whether/)).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("factory-command-frozen")).not.toBeInTheDocument();
  });

  // Fable 19:53/19:59 UTC: an escalation names who received it, or says nobody could.
  it("says who an ambiguous hold escalated to, or that nobody could receive it", async () => {
    const ambiguous = (status: Parameters<typeof entry>[1]) =>
      entry(
        {
          holds: [
            {
              holdId: SteeringHoldId.make("hold:1"),
              commandId,
              stepId: ios.stepId,
              state: "held",
              classification: "ambiguous",
            },
          ],
        },
        status,
      );
    const owner = SteeringAuthorId.make("pm:owner");
    const cases = [
      [
        { escalation: "owner", escalationRecipientMissingReason: "no_project_owner" },
        "Publishing held: unclear whether this changes the plan, escalated with no project owner to receive it",
      ],
      [
        { escalation: "author", escalationRecipientMissingReason: "no_author" },
        "Publishing held: unclear whether this changes the plan, escalated with no author to receive it",
      ],
      [
        { escalation: "owner", escalationRecipient: owner },
        "Publishing held: unclear whether this changes the plan. The project owner, pm:owner, was asked",
      ],
    ] as const;
    await using screen = await render(
      <FactorySteeringComposerView {...props({ entries: [ambiguous(cases[0][0])] })} />,
    );
    for (const [status, text] of cases) {
      await screen.rerender(
        <FactorySteeringComposerView {...props({ entries: [ambiguous(status)] })} />,
      );
      await expect.element(screen.getByText(text)).toBeVisible();
      if ("escalationRecipientMissingReason" in status) {
        await expect.element(screen.getByText(/project owner was asked/)).not.toBeInTheDocument();
        await expect
          .element(screen.getByText(/escalated to the project owner/i))
          .not.toBeInTheDocument();
      }
    }
  });

  it("shows an instruction as unsent while this browser is offline", async () => {
    await using screen = await render(
      <FactorySteeringComposerView {...props({ offline: true, entries: [entry(null)] })} />,
    );
    await expect
      .element(screen.getByTestId("factory-command-status"))
      .toHaveTextContent("No receipt yet. The factory may already have this correction.");
    await expect
      .element(
        screen.getByText("You are offline. Unsent corrections are sent again when you reconnect."),
      )
      .toBeVisible();
  });

  it("shows the receipt and the publication hold", async () => {
    await using screen = await render(
      <FactorySteeringComposerView {...props({ entries: [entry({})] })} />,
    );
    await expect
      .element(screen.getByTestId("factory-command-status"))
      .toHaveTextContent("Received by the factory");
    await expect
      .element(
        screen.getByText(
          "Publishing is held while the factory checks whether this changes the plan",
        ),
      )
      .toBeVisible();
  });

  it("binds resend consent to the displayed attempt and distinguishes the receipt from it", async () => {
    const blocked = entry(
      { deliveryState: "blocked", receiptOrder: 42 },
      { blockedReason: "no_open_turn" },
    );
    const onResend = vi.fn();
    const show = (attempt: string) => (
      <FactorySteeringComposerView
        {...props({
          targets: [{ ...ios, attemptId: FactoryAttemptId.make(attempt) }],
          entries: [blocked],
          onResend,
        })}
      />
    );
    await using screen = await render(show("attempt:second"));
    await userEvent.click(screen.getByText(/Factory receipt/));
    expect(screen.getByText(/Receipt attempt/).element().textContent).toContain(ios.attemptId);
    const resend = screen.getByRole("button", { name: "Send again" });
    await expect.element(resend).toBeDisabled();
    const review = screen.getByRole("checkbox");
    (review.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(resend).toBeEnabled();
    await screen.rerender(show("attempt:third"));
    await expect.element(resend).toBeDisabled();
    expect(onResend).not.toHaveBeenCalled();
  });

  it("does not offer another author's draft or a refused retry for recovery", async () => {
    const rejected = { ...entry(null, {}, "rejected"), rejection: "not_permitted" as const };
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({ entries: [rejected], author: SteeringAuthorId.make("other") })}
      />,
    );
    const restore = screen.getByRole("button", { name: "Restore to draft" });
    await expect.element(restore).not.toBeInTheDocument();
    await screen.rerender(
      <FactorySteeringComposerView
        {...props({
          author: rejected.send.author,
          entries: [{ ...rejected, send: { ...rejected.send, resendOf: CommandId.make("old") } }],
        })}
      />,
    );
    await expect.element(restore).not.toBeInTheDocument();
  });

  it("confirms a stale expectation against the current revision", async () => {
    const onConfirm = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          onConfirm,
          entries: [
            entry({
              deliveryState: "needs_confirmation",
              currentIntentRevision: FactoryIntentRevision.make(3),
            }),
          ],
        })}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onConfirm).toHaveBeenCalledWith(commandId, FactoryIntentRevision.make(3));
  });

  // S5 (Fable Q1): the author sees what changed before confirming, and Confirm binds to the
  // revision whose changes are shown.
  it("shows what changed since the Send was written and confirms against that revision", async () => {
    const onConfirm = vi.fn();
    const change = (revision: number, summary: string, author: string, atMs: number) => ({
      revision: FactoryIntentRevision.make(revision),
      summary,
      author: SteeringAuthorId.make(author),
      atMs,
    });
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          onConfirm,
          formatServerTime: (ms) => `t${ms}`,
          entries: [
            entry(
              {
                deliveryState: "needs_confirmation",
                currentIntentRevision: FactoryIntentRevision.make(3),
              },
              {},
              "received",
              {
                seenRevision: FactoryIntentRevision.make(2),
                currentRevision: FactoryIntentRevision.make(5),
                changes: [
                  change(3, "Ship Android first.", "environment-owner", 10),
                  change(5, "Drop the tablet layout.", "pm:bob", 20),
                ],
                omittedCount: 1,
              },
            ),
          ],
        })}
      />,
    );
    const changes = screen.getByTestId("factory-confirmation-changes");
    await expect.element(changes).toBeVisible();
    const text = changes.element().textContent;
    expect(text).toContain("Ship Android first. (the environment owner, t10)");
    expect(text).toContain("Drop the tablet layout. (pm:bob, t20)");
    expect(text).toContain("and 1 other change with no record");
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onConfirm).toHaveBeenCalledWith(commandId, FactoryIntentRevision.make(5));
  });

  it("asks the author to clarify an ambiguous hold", async () => {
    const onClarify = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          onClarify,
          entries: [
            entry({
              deliveryState: "delivered",
              holds: [
                {
                  holdId: SteeringHoldId.make("hold:1"),
                  commandId,
                  stepId: ios.stepId,
                  state: "held",
                  classification: "ambiguous",
                },
              ],
            }),
          ],
        })}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "It doesn't change the plan" }));
    expect(onClarify).toHaveBeenCalledWith(commandId, "immaterial");
  });

  it("shows the tool wait, the end-of-turn fallback and a blocked Claude correction", async () => {
    await using waiting = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            entry(
              { deliveryState: "waiting_on_tool" },
              {
                toolWait: { label: "build submission", waitClass: "build_link", deadlineAtMs: 9 },
              },
            ),
          ],
        })}
      />,
    );
    await expect
      .element(waiting.getByTestId("factory-command-status"))
      .toHaveTextContent("Delivers after the build, or is blocked at t+9");
    await waiting.unmount();

    await using continued = await render(
      <FactorySteeringComposerView
        {...props({ entries: [entry({ deliveryState: "delivered" }, { continued: true })] })}
      />,
    );
    await expect
      .element(
        continued.getByText(
          "The turn ended before the agent read it, so it continued in a new turn.",
        ),
      )
      .toBeVisible();
    await continued.unmount();

    const onStop = vi.fn();
    await using blocked = await render(
      <FactorySteeringComposerView
        {...props({
          onStop,
          targets: [ios],
          entries: [
            entry({ deliveryState: "blocked" }, { blockedReason: "adapter_cannot_deliver" }),
          ],
        })}
      />,
    );
    await expect
      .element(blocked.getByTestId("factory-command-status"))
      .toHaveTextContent("Blocked, not sent: this agent can't take a correction during a run yet");
    const list = blocked.getByRole("list", { name: "Your corrections" });
    await expect
      .element(list.getByRole("button", { name: "Queue for next turn" }))
      .not.toBeInTheDocument();
    await userEvent.click(list.getByRole("button", { name: "Stop iOS build" }));
    expect(onStop).toHaveBeenCalledWith(ios.stepId);
  });

  // Q8: a correction that missed its turn may still run, so it never reads "not sent" and offers
  // only Stop.
  it("explains a correction that missed its turn and offers only Stop", async () => {
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          targets: [ios],
          entries: [entry({ deliveryState: "blocked" }, { blockedReason: "ran_after_turn" })],
        })}
      />,
    );
    const status = screen.getByTestId("factory-command-status");
    await expect.element(status).toBeVisible();
    const text = status.element().textContent;
    expect(text).toContain("started acting on it as new work");
    expect(text).not.toContain("not sent");
    const list = screen.getByRole("list", { name: "Your corrections" });
    await expect.element(list.getByRole("button", { name: "Stop iOS build" })).toBeVisible();
    await expect.element(list.getByRole("button", { name: "Send again" })).not.toBeInTheDocument();
  });

  // Q8 (Fable 18:08 UTC): a command sent again shows the new one's status, no second re-send,
  // and when it still reached the agent; the new one says what it replaced.
  it("links a command sent again to the new one and marks a late duplicate", async () => {
    const blocked = entry(
      { deliveryState: "blocked" },
      { blockedReason: "session_ended_unrun", duplicateAtMs: 42 },
    );
    const newer: SteeringOutboxEntry = {
      ...entry({ deliveryState: "received", commandId: CommandId.make("command:2") }),
      send: { ...blocked.send, commandId: CommandId.make("command:2"), resendOf: commandId },
    };
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          targets: [ios],
          entries: [blocked, newer],
          resentAsFor: (id) => (id === commandId ? newer : null),
        })}
      />,
    );
    await expect
      .element(screen.getByTestId("factory-command-resent"))
      .toHaveTextContent("Sent again. The new one: Received by the factory");
    const duplicate = screen.getByTestId("factory-command-duplicate");
    await expect.element(duplicate).toBeVisible();
    expect(duplicate.element().textContent).toContain(
      "It also reached the agent at t+42, after it was sent again",
    );
    await expect.element(screen.getByText("Sent again for an earlier correction")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Send again" }))
      .not.toBeInTheDocument();
  });

  // Sol C1: a re-send is not called sent again, on either row, until its receipt arrives.
  it("says a command is being sent again until the new one's receipt arrives", async () => {
    const blocked = entry({ deliveryState: "blocked" }, { blockedReason: "session_ended_unrun" });
    const resend = { ...blocked.send, commandId: CommandId.make("command:2"), resendOf: commandId };
    const pending: SteeringOutboxEntry = {
      ...blocked,
      send: resend,
      transport: "unsent",
      record: null,
    };
    const refused: SteeringOutboxEntry = {
      ...pending,
      transport: "rejected",
      rejection: "resend_exists",
    };
    const resentLine = async (newer: SteeringOutboxEntry) => {
      await using screen = await render(
        <FactorySteeringComposerView
          {...props({
            targets: [ios],
            entries: [blocked, newer],
            resentAsFor: (id) => (id === commandId ? newer : null),
          })}
        />,
      );
      const line = screen.getByTestId("factory-command-resent");
      await expect.element(line).toBeVisible();
      const earlier = screen.getByText("Sent again for an earlier correction").query();
      return { text: line.element().textContent, linked: earlier !== null };
    };
    expect(await resentLine(pending)).toEqual({
      text: "Sending it again. The new one: No receipt yet. The factory may already have this correction.",
      linked: false,
    });
    expect(await resentLine(refused)).toEqual({ text: "It was already sent again", linked: false });
  });

  // Sol Q1: a Send's own reply has no reason yet; it must not claim "not sent" meanwhile.
  it("does not say not sent while a blocked reason is still loading", async () => {
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({ entries: [entry({ deliveryState: "blocked" }, { blockedReason: null })] })}
      />,
    );
    await expect
      .element(screen.getByTestId("factory-command-status"))
      .toHaveTextContent("Blocked: loading the reason");
  });

  // A Send whose routing kept failing never reached the agent, so it may be sent again.
  it("offers Send again for a correction that could not be routed", async () => {
    const blocked = entry({ deliveryState: "blocked" }, { blockedReason: "routing_failed" });
    await using screen = await render(
      <FactorySteeringComposerView {...props({ entries: [blocked] })} />,
    );
    const status = screen.getByTestId("factory-command-status");
    await expect.element(status).toBeVisible();
    expect(status.element().textContent).toBe(
      "Blocked, not sent: it could not be routed to the agent",
    );
    await expect.element(screen.getByRole("button", { name: "Send again" })).toBeVisible();
  });

  // Sol B4: once it was sent again the button is gone, so the copy must not ask for it.
  it("does not ask to send a restarted step's correction again after it was", async () => {
    const blocked = entry({ deliveryState: "blocked" }, { blockedReason: "target_kept_changing" });
    const newer: SteeringOutboxEntry = {
      ...entry({ deliveryState: "received", commandId: CommandId.make("command:2") }),
      send: { ...blocked.send, commandId: CommandId.make("command:2"), resendOf: commandId },
    };
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({ entries: [blocked], resentAsFor: (id) => (id === commandId ? newer : null) })}
      />,
    );
    const status = screen.getByTestId("factory-command-status");
    await expect.element(status).toBeVisible();
    expect(status.element().textContent).toBe("Blocked, not sent: the step kept restarting");
    await expect
      .element(screen.getByRole("button", { name: "Send again" }))
      .not.toBeInTheDocument();
  });

  // Fable Q4 (20:45 UTC): Applied is an acknowledgement; a blind scan is never "ignored".
  it("says Applied only acknowledges and a blind scan is not determined", async () => {
    const text = async (entryArg: SteeringOutboxEntry) => {
      await using screen = await render(
        <FactorySteeringComposerView {...props({ entries: [entryArg] })} />,
      );
      const status = screen.getByTestId("factory-command-status");
      await expect.element(status).toBeVisible();
      return status.element().textContent;
    };
    expect(await text(entry({ deliveryState: "applied" }))).toBe(
      "Applied: the agent said it is acting on this. That acknowledges it; it does not prove the work was done",
    );
    expect(
      await text(entry({ deliveryState: "delivered" }, { notApplied: "not_determined" })),
    ).toBe(
      "Not determined: the factory could not see all of the agent's work after this reached it",
    );
    // Fable 22:50 UTC: a never-classified hand-off is not determined, never Ignored.
    expect(
      await text(
        entry(
          { deliveryState: "delivered" },
          { notApplied: "not_determined", notAppliedBlindSource: "unclassified" },
        ),
      ),
    ).toBe(
      "Not determined: this correction was never classified, so the factory could not judge the agent's response",
    );
    expect(
      await text(
        entry(
          { deliveryState: "delivered" },
          { notApplied: "not_determined", notAppliedBlindSource: "prune" },
        ),
      ),
    ).toBe(
      "Not determined: the factory could not see all of the agent's work after this reached it",
    );
    // Fable 05:14 UTC: a material correction whose changed plan never reached the agent. Fable
    // 22:19 UTC: it says the correction itself arrived, so the person checks before resending.
    expect(
      await text(entry({ deliveryState: "delivered" }, { notApplied: "revision_not_delivered" })),
    ).toBe(
      "Not confirmed: your correction reached the agent, which may already have acted on it, but the changed plan did not reach it before its turn ended. Check the agent's work before you send it again.",
    );
    // Only a receipt that says it was delivered claims the correction reached the agent.
    expect(
      await text(entry({ deliveryState: "routed" }, { notApplied: "revision_not_delivered" })),
    ).toBe(
      "Not confirmed: the changed plan did not reach the agent before its turn ended. Check the agent's work before you send it again.",
    );
  });

  // R3-4 (Fable 23:40 UTC): a Send withdrawn after it reached the agent reads delivered. Example: a
  // Send held on an ambiguous verdict, delivered into an open turn, then withdrawn.
  it("shows a withdrawal that came too late as delivered, with its hold withdrawn", async () => {
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            entry(
              {
                deliveryState: "delivered",
                holds: [
                  {
                    holdId: SteeringHoldId.make("hold:1"),
                    commandId,
                    stepId: ios.stepId,
                    state: "withdrawn",
                    classification: "ambiguous",
                  },
                ],
              },
              { withdrawnTooLate: true },
            ),
          ],
        })}
      />,
    );
    const status = screen.getByTestId("factory-command-status");
    await expect.element(status).toBeVisible();
    expect(status.element().textContent).toBe("Delivered to the agent");
    expect(screen.getByTestId("factory-command-withdrawn-too-late").element().textContent).toBe(
      "Withdrawn too late: the agent had already received it",
    );
    await expect.element(screen.getByText(/Publishing held/)).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Withdraw/ })).not.toBeInTheDocument();
  });

  // Fable 00:55 UTC (Option b): withdrawing an adapter error keeps it Blocked, since whether it
  // reached the agent is unknown; the row never says the agent received it.
  it("shows a withdrawn adapter error as Blocked, saying it may have reached the agent", async () => {
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            entry(
              {
                deliveryState: "blocked",
                holds: [
                  {
                    holdId: SteeringHoldId.make("hold:1"),
                    commandId,
                    stepId: ios.stepId,
                    state: "withdrawn",
                    classification: "ambiguous",
                  },
                ],
              },
              { blockedReason: "adapter_error", withdrawnTooLate: true },
            ),
          ],
        })}
      />,
    );
    const status = screen.getByTestId("factory-command-status");
    await expect.element(status).toBeVisible();
    expect(status.element().textContent).toBe(
      "Blocked: the hand-off to the agent did not complete, and it may or may not have reached the agent. Check the agent's work before you send it again.",
    );
    expect(screen.getByTestId("factory-command-withdrawn-too-late").element().textContent).toBe(
      "Withdrawn: it may already have reached the agent. Check the agent's work",
    );
    await expect.element(screen.getByText(/Publishing held/)).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Withdraw/ })).not.toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Your corrections" });
    await expect.element(list.getByRole("button", { name: "Stop iOS build" })).toBeVisible();
  });

  // Fable 00:44 UTC: the hand-off may have reached the agent, so it never reads "not sent", and
  // only Stop and Escalate are offered.
  it("says an adapter error may have reached the agent", async () => {
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [entry({ deliveryState: "blocked" }, { blockedReason: "adapter_error" })],
        })}
      />,
    );
    const status = screen.getByTestId("factory-command-status");
    await expect.element(status).toBeVisible();
    expect(status.element().textContent).toBe(
      "Blocked: the hand-off to the agent did not complete, and it may or may not have reached the agent. Check the agent's work before you send it again.",
    );
    await expect
      .element(screen.getByRole("button", { name: "Send again" }))
      .not.toBeInTheDocument();
  });

  it("names a tool wait by what the agent is doing, and the harness's label only otherwise", async () => {
    const text = async (entryArg: SteeringOutboxEntry) => {
      await using screen = await render(
        <FactorySteeringComposerView {...props({ entries: [entryArg] })} />,
      );
      const status = screen.getByTestId("factory-command-status");
      await expect.element(status).toBeVisible();
      return status.element().textContent;
    };
    const waiting = (waitClass: string, label: string) =>
      entry(
        { deliveryState: "waiting_on_tool" },
        { toolWait: { label, waitClass, deadlineAtMs: 9 } },
      );
    expect(await text(waiting("test_run", "command"))).toBe(
      "Delivers after the tests, or is blocked at t+9",
    );
    expect(await text(waiting("tool", "command"))).toBe(
      "Delivers after the running tool (command), or is blocked at t+9",
    );
    expect(
      await text(
        entry(
          { deliveryState: "blocked" },
          {
            blockedReason: "tool_wait_deadline",
            toolWait: { label: "command", waitClass: "lint", deadlineAtMs: 9 },
          },
        ),
      ),
    ).toBe("Blocked, not sent: waited past the deadline for the lint run");
    expect(
      await text(
        entry(
          { deliveryState: "blocked" },
          {
            blockedReason: "tool_wait_deadline",
            toolWait: { label: "node", waitClass: "unclassified", deadlineAtMs: 9 },
          },
        ),
      ),
    ).toBe("Blocked, not sent: waited past the deadline for the running tool (node)");
    // Before the server's status arrives, or when it carries no wait, the row names no tool.
    expect(await text(entry({ deliveryState: "waiting_on_tool" }))).toBe(
      "Delivers after the running tool",
    );
    expect(
      await text(entry({ deliveryState: "blocked" }, { blockedReason: "tool_wait_deadline" })),
    ).toBe("Blocked, not sent: waited past the deadline for the running tool");
  });

  it("escalates a Blocked correction beside Stop, also under freeze, and then shows it (B1-13)", async () => {
    const onEscalate = vi.fn();
    await using blocked = await render(
      <FactorySteeringComposerView
        {...props({
          controlMode: "freeze",
          onEscalate,
          entries: [entry({ deliveryState: "blocked" }, { blockedReason: "adapter_error" })],
        })}
      />,
    );
    await userEvent.click(blocked.getByRole("button", { name: "Escalate to the project owner" }));
    expect(onEscalate).toHaveBeenCalledWith(commandId);
    await blocked.unmount();

    const owner = SteeringAuthorId.make("environment-owner");
    const escalation = { by: owner, recipient: owner, reason: "adapter_error" as const, atMs: 7 };
    await using escalated = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            entry(
              { deliveryState: "blocked" },
              { blockedReason: "adapter_error", blockedEscalation: escalation },
            ),
          ],
        })}
      />,
    );
    const line = escalated.getByTestId("factory-command-escalated");
    await expect.element(line).toBeVisible();
    // The row already reads this reason, so it is not repeated.
    expect(line.element().textContent).toBe("Escalated to the project owner at t+7");
    await expect
      .element(escalated.getByRole("button", { name: "Escalate to the project owner" }))
      .not.toBeInTheDocument();
    await escalated.unmount();

    // Once the command moves on, the row still says why it was escalated.
    await using movedOn = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            entry(
              { deliveryState: "delivered" },
              {
                blockedEscalation: {
                  ...escalation,
                  recipient: SteeringAuthorId.make("pm:owner"),
                },
              },
            ),
          ],
        })}
      />,
    );
    await expect
      .element(movedOn.getByTestId("factory-command-escalated"))
      .toHaveTextContent(
        "Escalated to the project owner, pm:owner, at t+7It was escalated because the hand-off to the agent did not go through",
      );
  });

  it("says a Send to a stopped step lets it run again, and that a freeze still applies", async () => {
    const onSend = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({ text: "Use the new icon.", onSend, stopHolds: [stopHold()] })}
      />,
    );
    await expect
      .element(screen.getByTestId("factory-send-releases"))
      .toHaveTextContent("iOS build is stopped. Sending this lets it run again.");
    // S2: Enter never lets a stopped step run again; only the labelled button does.
    await userEvent.type(screen.getByRole("textbox"), "{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.click(
      screen.getByRole("button", { name: "Steer iOS build and let it run again" }),
    );
    expect(onSend).toHaveBeenCalledWith("steer");
    await screen.unmount();

    // A released hold no longer holds the step; a freeze is never lifted by a release.
    await using released = await render(
      <FactorySteeringComposerView
        {...props({
          text: "Use the new icon.",
          stopHolds: [stopHold({ state: "released" })],
        })}
      />,
    );
    await expect.element(released.getByRole("button", { name: "Steer iOS build" })).toBeEnabled();
    await released.unmount();
    await using frozen = await render(
      <FactorySteeringComposerView
        {...props({
          controlMode: "freeze",
          stopHolds: [stopHold({ state: "not_holding", runLive: true })],
        })}
      />,
    );
    await expect
      .element(frozen.getByTestId("factory-send-releases"))
      .toHaveTextContent(
        "A Stop was sent to iOS build. Sending this lets it run again; the freeze still applies.",
      );
  });

  it("reads a hand-off the Stop caught as Stopped only once no run is live", async () => {
    const onResendRelease = vi.fn();
    const caught = entry({ deliveryState: "delivered" }, { stoppedBy: stopId });
    await using live = await render(
      <FactorySteeringComposerView
        {...props({ onResendRelease, stopHolds: [stopHold({ runLive: true })], entries: [caught] })}
      />,
    );
    await expect
      .element(live.getByTestId("factory-command-status"))
      .toHaveTextContent(
        "Stop sent: your Stop caught this on its way to the agent. It is not sent again",
      );
    await userEvent.click(
      live.getByRole("button", { name: "Send it again and let the step run again" }),
    );
    expect(onResendRelease).toHaveBeenCalledWith(commandId);
    await live.unmount();

    // S4: a newer Stop replaced the one that caught it; the step's run is what counts.
    await using ended = await render(
      <FactorySteeringComposerView
        {...props({
          stopHolds: [stopHold({ commandId: CommandId.make("stop:2") })],
          entries: [caught],
        })}
      />,
    );
    await expect
      .element(ended.getByTestId("factory-command-status"))
      .toHaveTextContent(
        "Stopped: your Stop caught this on its way to the agent. It is not sent again",
      );
  });

  it("blocks a Send to a stopped step and offers it again with the release, never Queue", async () => {
    const onWithdraw = vi.fn();
    const blocked = entry(
      {
        deliveryState: "blocked",
        stopRelease: { outcome: "missing", named: null, heldBy: stopId },
      },
      { blockedReason: "step_stopped" },
    );
    await using held = await render(
      <FactorySteeringComposerView
        {...props({ onWithdraw, stopHolds: [stopHold()], entries: [blocked] })}
      />,
    );
    await expect
      .element(held.getByTestId("factory-command-status"))
      .toHaveTextContent("Blocked, not sent: the step is stopped");
    // Fable 04:47 UTC (S1): a retry may have sent it before it could park, so it can be withdrawn.
    await userEvent.click(held.getByRole("button", { name: "Withdraw" }));
    expect(onWithdraw).toHaveBeenCalledWith(commandId);
    // The Blocked headline already says it; the release line is not repeated.
    await expect.element(held.getByTestId("factory-command-stop-release")).not.toBeInTheDocument();
    await expect
      .element(held.getByRole("button", { name: "Send it again and let the step run again" }))
      .toBeVisible();
    await expect
      .element(held.getByRole("button", { name: "Escalate to the project owner" }))
      .toBeVisible();
    await expect
      .element(held.getByRole("button", { name: "Queue for next turn" }))
      .not.toBeInTheDocument();
    await held.unmount();

    // Released since: a plain Send again runs.
    await using freed = await render(
      <FactorySteeringComposerView
        {...props({ stopHolds: [stopHold({ state: "released" })], entries: [blocked] })}
      />,
    );
    await expect.element(freed.getByRole("button", { name: "Send again" })).toBeVisible();
  });

  it("says what a Send did to the Stop holding its step", async () => {
    await using released = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [entry({ stopRelease: { outcome: "released", named: stopId, heldBy: null } })],
        })}
      />,
    );
    await expect
      .element(released.getByTestId("factory-command-stop-release"))
      .toHaveTextContent("This let the stopped step run again");
    await released.unmount();

    await using stale = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            entry({
              stopRelease: {
                outcome: "stale",
                named: stopId,
                heldBy: CommandId.make("stop:2"),
              },
            }),
          ],
        })}
      />,
    );
    await expect
      .element(stale.getByTestId("factory-command-stop-release"))
      .toHaveTextContent("The step was stopped again after you wrote this, so it is still stopped");
    await stale.unmount();

    // Steering S1: a Send from someone who may not lift a Stop leaves the step stopped.
    await using refused = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            entry({ stopRelease: { outcome: "not_permitted", named: stopId, heldBy: stopId } }),
          ],
        })}
      />,
    );
    await expect
      .element(refused.getByTestId("factory-command-stop-release"))
      .toHaveTextContent(
        "Only the request's PM or the project owner can let the step run again, so it is still stopped",
      );
  });

  // F3/F4 (Fable 05:00 UTC, Sol S3): an unconfirmed withdrawal stays said on the server's row.
  it("says a withdrawal was not confirmed beside the server's state", async () => {
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          entries: [
            {
              ...entry({ deliveryState: "blocked" }, { blockedReason: "step_stopped" }),
              withdrawUnconfirmed: true,
            },
          ],
        })}
      />,
    );
    await expect
      .element(screen.getByTestId("factory-command-withdraw-unconfirmed"))
      .toHaveTextContent(
        "Not withdrawn yet: the factory did not confirm the withdrawal, so it may still have this correction",
      );
  });

  it("offers Send again when the agent had no turn open", async () => {
    const onResend = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          onResend,
          entries: [entry({ deliveryState: "blocked" }, { blockedReason: "no_open_turn" })],
        })}
      />,
    );
    await expect
      .element(screen.getByTestId("factory-command-status"))
      .toHaveTextContent("Blocked, not sent: the agent had no turn open to take it");
    await userEvent.click(screen.getByRole("button", { name: "Send again" }));
    expect(onResend).toHaveBeenCalledWith(commandId);
  });

  it("asks for a new target when the step ended", async () => {
    const onChooseTarget = vi.fn();
    await using screen = await render(
      <FactorySteeringComposerView
        {...props({
          onChooseTarget,
          entries: [
            entry({
              deliveryState: "undeliverable",
              targetAttemptId: null,
              undeliverableReason: "step_ended",
            }),
          ],
        })}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Choose who receives it" }));
    expect(onChooseTarget).toHaveBeenCalledWith(commandId);
  });
});
