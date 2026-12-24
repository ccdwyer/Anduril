import { FactoryWaitClass } from "@t3tools/contracts/factory";
import { factoryActivityViewAt } from "@t3tools/shared/factoryActivity";
import { describe, expect, it } from "vite-plus/test";

import {
  buildWalkthroughSnapshot,
  formatElapsedTenthsNoRound,
  normalizeWaitClass,
  pickRandomizedScoredOrder,
  R17_FIXED_OFFSET_MS,
} from "./r17WalkthroughCaptures";

describe("r17WalkthroughCaptures", () => {
  it("keeps every wait class the contract defines, scheduler_slot included, and folds others to unclassified", () => {
    for (const waitClass of FactoryWaitClass.literals) {
      expect(normalizeWaitClass(waitClass)).toBe(waitClass);
    }
    expect(normalizeWaitClass("scheduler_slot")).toBe("scheduler_slot");
    expect(normalizeWaitClass("gpu_queue")).toBe("unclassified");
  });

  it("folds unmodified quiet-build.json cleanly at +30s, +120s, and past warning (+180.2s)", () => {
    const at30 = buildWalkthroughSnapshot("quiet-build", 30_000);
    const view30 = factoryActivityViewAt(at30.clientState.projection, at30.fixedNowMs);
    expect(view30.state).toBe("waiting_on");
    expect(view30.detail).toBe("Xcode build");
    expect(view30.waitingForMs).toBe(30_000);
    expect(view30.lastAction).toBe("build: Xcode build started");
    expect(view30.nextActor).toBe("builder");
    expect(view30.interventionNeeded).toBe(false);

    const at120 = buildWalkthroughSnapshot("quiet-build", R17_FIXED_OFFSET_MS);
    const view120 = factoryActivityViewAt(at120.clientState.projection, at120.fixedNowMs);
    expect(view120.state).toBe("waiting_on");
    expect(view120.detail).toBe("Xcode build");
    expect(view120.waitingForMs).toBe(120_000);
    expect(view120.lastAction).toBe("build: Xcode build started");
    expect(view120.nextActor).toBe("builder");
    expect(view120.interventionNeeded).toBe(false);

    const pastWarn = buildWalkthroughSnapshot("quiet-build", 180_200);
    const viewWarn = factoryActivityViewAt(pastWarn.clientState.projection, pastWarn.fixedNowMs);
    expect(viewWarn.state).toBe("longer_than_usual");
    expect(viewWarn.detail).toBe("Xcode build");
    expect(viewWarn.waitingForMs).toBe(180_200);
    expect(viewWarn.nextActor).toBe("builder");
    expect(viewWarn.interventionNeeded).toBe(false);
  });

  it("folds unmodified dead-worker.json cleanly at +30s, +120s, and +200s with G2 detail and G3 intervene cue", () => {
    for (const offsetMs of [30_000, R17_FIXED_OFFSET_MS, 200_000]) {
      const snap = buildWalkthroughSnapshot("dead-worker", offsetMs);
      const view = factoryActivityViewAt(snap.clientState.projection, snap.fixedNowMs);
      expect(view.state).toBe("contact_lost");
      expect(view.detail).toBe("dependency install");
      expect(view.sinceCheckInMs).toBeGreaterThanOrEqual(30_000);
      expect(view.lastAction).toBe("install: started");
      expect(view.nextActor).toBe("pm_or_operator");
      expect(view.interventionNeeded).toBe(true);
    }
  });

  it("folds unmodified gui-interaction.json practice capture into Working at +120s", () => {
    const snap = buildWalkthroughSnapshot("gui-interaction", R17_FIXED_OFFSET_MS);
    const view = factoryActivityViewAt(snap.clientState.projection, snap.fixedNowMs);
    expect(view.state).toBe("working");
    expect(view.lastAction).toBe("gui: click counter");
    expect(view.nextActor).toBe("builder");
    expect(view.interventionNeeded).toBe(false);
  });

  it("formats elapsed time to 0.1 s with strict truncation and no rounding", () => {
    expect(formatElapsedTenthsNoRound(0)).toBe("0.0 s");
    expect(formatElapsedTenthsNoRound(99)).toBe("0.0 s");
    expect(formatElapsedTenthsNoRound(4_399)).toBe("4.3 s");
    expect(formatElapsedTenthsNoRound(14_999)).toBe("14.9 s");
    expect(formatElapsedTenthsNoRound(15_000)).toBe("15.0 s");
  });

  it("randomizes Scenario A and Scenario B deterministically from the random bit", () => {
    expect(pickRandomizedScoredOrder(() => 0)).toEqual(["quiet-build", "dead-worker"]);
    expect(pickRandomizedScoredOrder(() => 1)).toEqual(["dead-worker", "quiet-build"]);
  });
});
