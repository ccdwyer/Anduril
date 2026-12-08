import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { R17WalkthroughHarness } from "./R17WalkthroughHarness";
import type { R17WalkthroughRecord } from "./r17WalkthroughCaptures";

describe("R17WalkthroughHarness (Fable 2026-12-08 06:23 UTC)", () => {
  it("runs Practice Reveal + randomized Scenario A & B over real FactoryActivityPanelView and exports verbatim record", async () => {
    let perfNow = 1_000;
    const nowPerf = () => perfNow;

    await using screen = await render(
      <R17WalkthroughHarness
        commitSha="deadbeef12"
        order={["dead-worker", "quiet-build"]}
        nowPerf={nowPerf}
        userAgent="ChromiumTest/1.0"
        windowSize="1440x900"
      />,
    );

    // Intro hides all fixture names and does not mount the activity panel yet.
    await expect.element(screen.getByTestId("r17-stage-intro")).toBeVisible();
    expect(screen.container.textContent).not.toContain("quiet-build");
    expect(screen.container.textContent).not.toContain("dead-worker");
    expect(screen.container.textContent).not.toContain("gui-interaction");
    await expect.element(screen.getByTestId("factory-activity-panel")).not.toBeInTheDocument();

    // Optional Practice Reveal on unmodified gui-interaction.json.
    await userEvent.click(screen.getByTestId("r17-practice-button"));
    await expect.element(screen.getByTestId("r17-stage-practice-revealed")).toBeVisible();
    await expect.element(screen.getByTestId("factory-activity-state")).toHaveTextContent("Working");
    await expect
      .element(screen.getByTestId("factory-activity-last-action"))
      .toHaveTextContent("Last action: gui: click counter, just now");
    expect(screen.container.textContent).not.toContain("gui-interaction");

    // Space stops clock (3490 ms -> 3.4 s, no rounding) and covers the panel immediately.
    perfNow += 3_490;
    await userEvent.keyboard(" ");
    await expect.element(screen.getByTestId("factory-activity-panel")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("r17-practice-elapsed"))
      .toHaveTextContent("Practice elapsed: 3.4 s (panel covered).");

    // Scenario A (dead-worker at anchor_ms + 120_000).
    await userEvent.click(screen.getByTestId("r17-start-button"));
    await expect.element(screen.getByTestId("r17-stage-scenario-ready")).toBeVisible();
    await expect.element(screen.getByTestId("factory-activity-panel")).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("dead-worker");
    expect(screen.container.textContent).not.toContain("quiet-build");

    await userEvent.click(screen.getByTestId("r17-reveal-button"));
    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Contact lost: waiting on dependency install");
    await expect
      .element(screen.getByTestId("factory-activity-checkin-gap"))
      .toHaveTextContent("No check-in for 2m");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: PM/operator, intervene (check runner, stop, or escalate)");
    await expect
      .element(screen.getByTestId("factory-activity-last-action"))
      .toHaveTextContent("Last action: install: started, 2m ago");
    expect(screen.container.textContent).not.toContain("dead-worker");

    // Space stops clock (6789 ms -> 6.7 s, no rounding) and covers panel immediately.
    perfNow += 6_789;
    await userEvent.keyboard(" ");
    await expect.element(screen.getByTestId("factory-activity-panel")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("r17-recorded-elapsed"))
      .toHaveTextContent("Elapsed time: 6.7 s");

    // Only 3 blank free-text boxes, no radios or dropdowns or placeholders.
    expect(screen.container.querySelectorAll('input[type="radio"]')).toHaveLength(0);
    expect(screen.container.querySelectorAll("select")).toHaveLength(0);
    const aLast = screen.getByTestId("r17-answer-last-action").element() as HTMLTextAreaElement;
    const aState = screen.getByTestId("r17-answer-current-state").element() as HTMLTextAreaElement;
    const aIntervene = screen.getByTestId("r17-answer-intervene").element() as HTMLTextAreaElement;
    expect(aLast.value).toBe("");
    expect(aState.value).toBe("");
    expect(aIntervene.value).toBe("");
    expect(aLast.placeholder).toBe("");
    expect(aState.placeholder).toBe("");
    expect(aIntervene.placeholder).toBe("");

    await userEvent.type(screen.getByTestId("r17-answer-last-action"), "install: started (2m ago)");
    await userEvent.type(
      screen.getByTestId("r17-answer-current-state"),
      "Contact lost waiting on dependency install",
    );
    await userEvent.type(screen.getByTestId("r17-answer-intervene"), "Yes, intervene now");
    await userEvent.click(screen.getByTestId("r17-submit-answers"));

    // Scenario B (quiet-build at anchor_ms + 120_000).
    await expect.element(screen.getByTestId("r17-stage-scenario-ready")).toBeVisible();
    await expect.element(screen.getByTestId("factory-activity-panel")).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("quiet-build");

    await userEvent.click(screen.getByTestId("r17-reveal-button"));
    await expect
      .element(screen.getByTestId("factory-activity-state"))
      .toHaveTextContent("Waiting on Xcode build (2m 0s)");
    await expect
      .element(screen.getByTestId("factory-activity-wait-duration"))
      .toHaveTextContent("2m 0s");
    await expect
      .element(screen.getByTestId("factory-activity-next-actor"))
      .toHaveTextContent("Next: builder, no intervention needed");
    await expect
      .element(screen.getByTestId("factory-activity-last-action"))
      .toHaveTextContent("Last action: build: Xcode build started, 2m ago");
    expect(screen.container.textContent).not.toContain("quiet-build");

    // Space stops clock (11295 ms -> 11.2 s, no rounding) and covers panel immediately.
    perfNow += 11_295;
    await userEvent.keyboard(" ");
    await expect.element(screen.getByTestId("factory-activity-panel")).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId("r17-recorded-elapsed"))
      .toHaveTextContent("Elapsed time: 11.2 s");

    await userEvent.type(
      screen.getByTestId("r17-answer-last-action"),
      "build: Xcode build started, 2m ago",
    );
    await userEvent.type(
      screen.getByTestId("r17-answer-current-state"),
      "Waiting on Xcode build for 2m",
    );
    await userEvent.type(screen.getByTestId("r17-answer-intervene"), "No, builder is working");
    await userEvent.click(screen.getByTestId("r17-submit-answers"));

    // Completion screen + separate unclocked keyboard-check verdict + verbatim export.
    await expect.element(screen.getByTestId("r17-stage-complete")).toBeVisible();
    await userEvent.click(screen.getByTestId("r17-keyboard-pass"));

    const jsonText = screen.getByTestId("r17-export-json").element().textContent ?? "";
    const parsed = JSON.parse(jsonText) as R17WalkthroughRecord;
    expect(parsed.commitSha).toBe("deadbeef12");
    expect(parsed.browserUserAgent).toBe("ChromiumTest/1.0");
    expect(parsed.windowSize).toBe("1440x900");
    expect(parsed.fixedOffsetMs).toBe(120_000);
    expect(parsed.practiceRevealUsed).toBe(true);
    expect(parsed.practiceElapsed).toBe("3.4 s");
    expect(parsed.randomizedOrder).toEqual({
      scenarioA: "dead-worker",
      scenarioB: "quiet-build",
    });
    expect(parsed.keyboardCheck).toBe("pass");
    expect(parsed.scenarios[0]?.elapsed).toBe("6.7 s");
    expect(parsed.scenarios[0]?.answers).toEqual({
      lastAction: "install: started (2m ago)",
      currentState: "Contact lost waiting on dependency install",
      whetherToIntervene: "Yes, intervene now",
    });
    expect(parsed.scenarios[1]?.elapsed).toBe("11.2 s");
    expect(parsed.scenarios[1]?.answers).toEqual({
      lastAction: "build: Xcode build started, 2m ago",
      currentState: "Waiting on Xcode build for 2m",
      whetherToIntervene: "No, builder is working",
    });

    const mdText = screen.getByTestId("r17-export-markdown").element().textContent ?? "";
    expect(mdText).toContain("deadbeef12");
    expect(mdText).toContain("ChromiumTest/1.0");
    expect(mdText).toContain("1440x900");
    expect(mdText).toContain("Practice reveal used: `true`");
    expect(mdText).toContain("Scenario A = `dead-worker`, Scenario B = `quiet-build`");
    expect(mdText).toContain("**6.7 s**");
    expect(mdText).toContain("**11.2 s**");
    expect(mdText).toContain("Unclocked keyboard check: `pass`");
  });

  it("keeps the fixed anchor_ms + 120 s view frozen without wall-clock ticking and records skipped practice", async () => {
    let perfNow = 500;
    await using screen = await render(
      <R17WalkthroughHarness
        commitSha="cafebabe99"
        order={["quiet-build", "dead-worker"]}
        nowPerf={() => perfNow}
      />,
    );

    using _timers = fakeTimers();

    await act(() => (screen.getByTestId("r17-start-button").element() as HTMLElement).click());
    await act(() => (screen.getByTestId("r17-reveal-button").element() as HTMLElement).click());
    await expect
      .element(screen.getByTestId("factory-activity-wait-duration"))
      .toHaveTextContent("2m 0s");

    // Advance wall-clock timers by 60 seconds: the fixed panel MUST NOT tick.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await expect
      .element(screen.getByTestId("factory-activity-wait-duration"))
      .toHaveTextContent("2m 0s");

    perfNow += 4_250;
    await act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space" }));
    });
    await act(() => (screen.getByTestId("r17-submit-answers").element() as HTMLElement).click());

    await act(() => (screen.getByTestId("r17-reveal-button").element() as HTMLElement).click());
    perfNow += 5_190;
    await act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space" }));
    });
    await act(() => (screen.getByTestId("r17-submit-answers").element() as HTMLElement).click());

    const parsed = JSON.parse(
      screen.getByTestId("r17-export-json").element().textContent ?? "{}",
    ) as R17WalkthroughRecord;
    expect(parsed.practiceRevealUsed).toBe(false);
    expect(parsed.practiceElapsed).toBeNull();
    expect(parsed.randomizedOrder).toEqual({
      scenarioA: "quiet-build",
      scenarioB: "dead-worker",
    });
    expect(parsed.scenarios[0]?.elapsed).toBe("4.2 s");
    expect(parsed.scenarios[1]?.elapsed).toBe("5.1 s");
    expect(parsed.keyboardCheck).toBe("not_recorded");
  });

  it("omits state hints and suppresses held Space auto-repeat after stopping the clock (Sol S2/S3)", async () => {
    let perfNow = 100;
    await using screen = await render(
      <R17WalkthroughHarness
        commitSha="deadbeef11"
        order={["quiet-build", "dead-worker"]}
        nowPerf={() => perfNow}
      />,
    );

    // Sol S2: intro copy must not hint "(wait or contact)".
    expect(screen.getByTestId("r17-stage-intro").element().textContent).not.toContain(
      "(wait or contact)",
    );

    await userEvent.click(screen.getByTestId("r17-start-button"));
    await userEvent.click(screen.getByTestId("r17-reveal-button"));
    perfNow += 2_300;

    // Stop the clock with Space, then fire an auto-repeat Space keydown before releasing Space.
    await act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", code: "Space", cancelable: true }),
      );
    });
    await expect.element(screen.getByTestId("r17-stage-scenario-answering")).toBeVisible();
    expect(screen.getByTestId("r17-stage-scenario-answering").element().textContent).not.toContain(
      "(wait or contact)",
    );

    const repeatEvent = new KeyboardEvent("keydown", {
      key: " ",
      code: "Space",
      repeat: true,
      cancelable: true,
    });
    await act(() => {
      window.dispatchEvent(repeatEvent);
    });
    expect(repeatEvent.defaultPrevented).toBe(true);
    expect(
      (screen.getByTestId("r17-answer-last-action").element() as HTMLTextAreaElement).value,
    ).toBe("");

    // Release Space and verify normal typing with spaces works.
    await act(() => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space" }));
    });
    await userEvent.type(screen.getByTestId("r17-answer-last-action"), "build started");
    expect(
      (screen.getByTestId("r17-answer-last-action").element() as HTMLTextAreaElement).value,
    ).toBe("build started");
  });
});
