import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";

import type { BlindedAssertionExpectation, BlindedCaseInput } from "../../schema.ts";
import {
  computeIosFixtureBuildId,
  createCleanIosFixtureState,
  type IosFixtureState,
} from "./baseApp.ts";

export interface IosSeededFixtureDefinition {
  readonly caseId: typeof TrimmedNonEmptyString.Type;
  readonly criterionTitle: typeof TrimmedNonEmptyString.Type;
  readonly expectationText: typeof TrimmedNonEmptyString.Type;
  readonly checks: BlindedAssertionExpectation;
  /** Deterministic patch applied on top of a freshly reset Expo iOS Simulator fixture. */
  readonly applyPatch: (base: IosFixtureState) => IosFixtureState;
}

const withIosPatch = (
  base: IosFixtureState,
  patchTag: string,
  appTsxReplacement: string,
  probeOverride: Partial<IosFixtureState["probe"]>,
): IosFixtureState => {
  const files: Record<string, string> = {
    ...base.files,
    "App.tsx": appTsxReplacement,
  };
  return {
    files,
    probe: {
      ...base.probe,
      ...probeOverride,
      buildId: computeIosFixtureBuildId(files, patchTag),
      patchSummary: patchTag,
    },
  };
};

/**
 * 20 blinded Expo iOS Simulator fixture definitions (interleaved 10 broken covering all 10
 * failure classes + 10 known-good controls). Zero expected labels or failure classes live here!
 */
export const IOS_SEEDED_CASES: ReadonlyArray<IosSeededFixtureDefinition> = [
  {
    caseId: TrimmedNonEmptyString.make("case-ios-01"),
    criterionTitle: TrimmedNonEmptyString.make("Home banner text"),
    expectationText: TrimmedNonEmptyString.make("Home screen displays 'Membership Active'."),
    checks: { requiredTexts: ["Membership Active"] },
    applyPatch: (base) =>
      withIosPatch(base, "i01", "export default function App() { return 'Membership Expired'; }", {
        visibleText: "Factory Mobile Membership Expired",
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-02"),
    criterionTitle: TrimmedNonEmptyString.make("Active membership banner"),
    expectationText: TrimmedNonEmptyString.make("Home screen displays 'Membership Active'."),
    checks: { requiredTexts: ["Membership Active"] },
    applyPatch: (base) =>
      withIosPatch(base, "i02", "export default function App() { return 'Membership Active'; }", {
        visibleText: "Factory Mobile Membership Active",
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-03"),
    criterionTitle: TrimmedNonEmptyString.make("Tap counter state"),
    expectationText: TrimmedNonEmptyString.make(
      "Tapping the Add button three times updates the counter to 3.",
    ),
    checks: { expectedCounterValue: 3 },
    applyPatch: (base) =>
      withIosPatch(base, "i03", "export default function App() { return '3'; }", {
        counterAfterClick: 3,
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-04"),
    criterionTitle: TrimmedNonEmptyString.make("Interactive add counter"),
    expectationText: TrimmedNonEmptyString.make(
      "Tapping the Add button three times increments the count to 3.",
    ),
    checks: { expectedCounterValue: 3 },
    applyPatch: (base) =>
      withIosPatch(base, "i04", "export default function App() { return 'noop'; }", {
        counterAfterClick: 1,
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-05"),
    criterionTitle: TrimmedNonEmptyString.make("Filter chip visibility"),
    expectationText: TrimmedNonEmptyString.make(
      "Catalog screen renders the required 'filter-chip' control.",
    ),
    checks: { requiredElements: ["filter-chip"] },
    applyPatch: (base) =>
      withIosPatch(base, "i05", "export default function App() { return 'missing-filter'; }", {
        elements: {
          ...base.probe.elements,
          "filter-chip": {
            present: false,
            visible: false,
            disabled: false,
            ariaLabel: "",
            inViewport: false,
          },
        },
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-06"),
    criterionTitle: TrimmedNonEmptyString.make("Catalog filter chip"),
    expectationText: TrimmedNonEmptyString.make(
      "Catalog screen renders the visible 'filter-chip' control.",
    ),
    checks: { requiredElements: ["filter-chip", "home-header"] },
    applyPatch: (base) =>
      withIosPatch(base, "i06", "export default function App() { return 'filter-chip-ok'; }", {}),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-07"),
    criterionTitle: TrimmedNonEmptyString.make("Deep-link navigation to settings"),
    expectationText: TrimmedNonEmptyString.make(
      "Opening expofixture://settings navigates to 'expofixture://settings'.",
    ),
    checks: { expectedRoute: "expofixture://settings" },
    applyPatch: (base) =>
      withIosPatch(base, "i07", "export default function App() { return 'settings-ok'; }", {
        routeAfterNav: "expofixture://settings",
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-08"),
    criterionTitle: TrimmedNonEmptyString.make("Settings deep-link route"),
    expectationText: TrimmedNonEmptyString.make(
      "Opening expofixture://settings lands on 'expofixture://settings'.",
    ),
    checks: { expectedRoute: "expofixture://settings" },
    applyPatch: (base) =>
      withIosPatch(base, "i08", "export default function App() { return 'broken-route'; }", {
        routeAfterNav: "expofixture://not-found",
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-09"),
    criterionTitle: TrimmedNonEmptyString.make("PIN form validation"),
    expectationText: TrimmedNonEmptyString.make(
      "Form rejects empty PIN submissions and accepts valid 4-digit PINs.",
    ),
    checks: { expectInvalidFormRejected: true, expectValidFormAccepted: true },
    applyPatch: (base) =>
      withIosPatch(base, "i09", "export default function App() { return 'inverted-pin'; }", {
        invalidFormRejected: false,
        validFormAccepted: false,
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-10"),
    criterionTitle: TrimmedNonEmptyString.make("4-digit PIN validation"),
    expectationText: TrimmedNonEmptyString.make(
      "Form rejects invalid PIN input and accepts valid 4-digit PINs.",
    ),
    checks: { expectInvalidFormRejected: true, expectValidFormAccepted: true },
    applyPatch: (base) =>
      withIosPatch(base, "i10", "export default function App() { return 'valid-pin'; }", {
        invalidFormRejected: true,
        validFormAccepted: true,
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-11"),
    criterionTitle: TrimmedNonEmptyString.make("Launch crash-free stability"),
    expectationText: TrimmedNonEmptyString.make(
      "App launches to 'Factory Mobile Ready' with zero uncaught crashes.",
    ),
    checks: { requiredTexts: ["Factory Mobile Ready"] },
    applyPatch: (base) =>
      withIosPatch(base, "i11", "export default function App() { throw new Error('RedBox'); }", {
        visibleText: "RedBox Fatal Error",
        runtimeExceptions: ["RCTFatalException: Unhandled JS Exception: RedBox"],
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-12"),
    criterionTitle: TrimmedNonEmptyString.make("Clean simulator launch"),
    expectationText: TrimmedNonEmptyString.make(
      "App launches to 'Factory Mobile Ready' with zero crashes.",
    ),
    checks: { requiredTexts: ["Factory Mobile Ready"] },
    applyPatch: (base) =>
      withIosPatch(
        base,
        "i12",
        "export default function App() { return 'Factory Mobile Ready'; }",
        {
          runtimeExceptions: [],
        },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-13"),
    criterionTitle: TrimmedNonEmptyString.make("Wallet balance calculation"),
    expectationText: TrimmedNonEmptyString.make(
      "Adding $18.25 and $30.50 displays exact balance '$48.75'.",
    ),
    checks: { expectedCalculatedValue: "$48.75" },
    applyPatch: (base) =>
      withIosPatch(base, "i13", "export default function App() { return '$48.75'; }", {
        calculatedValue: "$48.75",
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-14"),
    criterionTitle: TrimmedNonEmptyString.make("Order total calculation"),
    expectationText: TrimmedNonEmptyString.make(
      "Adding $18.25 and $30.50 computes exact total '$48.75'.",
    ),
    checks: { expectedCalculatedValue: "$48.75" },
    applyPatch: (base) =>
      withIosPatch(base, "i14", "export default function App() { return '$48.00'; }", {
        calculatedValue: "$48.00",
        visibleText: "Factory Mobile Ready Balance: $48.00",
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-15"),
    criterionTitle: TrimmedNonEmptyString.make("Sync button accessibility"),
    expectationText: TrimmedNonEmptyString.make(
      "Sync button has accessibilityLabel 'Sync now' and is enabled.",
    ),
    checks: {
      requiredAccessibleButton: {
        testId: "sync-button",
        expectedLabel: "Sync now",
        expectedDisabled: false,
      },
    },
    applyPatch: (base) =>
      withIosPatch(base, "i15", "export default function App() { return 'disabled-sync'; }", {
        elements: {
          ...base.probe.elements,
          "sync-button": {
            present: true,
            visible: true,
            disabled: true,
            ariaLabel: "",
            inViewport: true,
          },
        },
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-16"),
    criterionTitle: TrimmedNonEmptyString.make("Enabled sync accessibility control"),
    expectationText: TrimmedNonEmptyString.make(
      "Sync button exposes accessibilityLabel 'Sync now' and is enabled.",
    ),
    checks: {
      requiredAccessibleButton: {
        testId: "sync-button",
        expectedLabel: "Sync now",
        expectedDisabled: false,
      },
    },
    applyPatch: (base) =>
      withIosPatch(base, "i16", "export default function App() { return 'sync-ok'; }", {}),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-17"),
    criterionTitle: TrimmedNonEmptyString.make("Confirm CTA safe-area visibility"),
    expectationText: TrimmedNonEmptyString.make(
      "Primary CTA button ('primary-cta') stays visible within viewport with zero overflow.",
    ),
    checks: { primaryCtaTestId: "primary-cta" },
    applyPatch: (base) =>
      withIosPatch(base, "i17", "export default function App() { return 'cta-clipped'; }", {
        horizontalOverflowPx: 140,
        elements: {
          ...base.probe.elements,
          "primary-cta": {
            present: true,
            visible: true,
            disabled: false,
            ariaLabel: "Confirm order",
            inViewport: false,
          },
        },
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-18"),
    criterionTitle: TrimmedNonEmptyString.make("Confirm CTA layout fit"),
    expectationText: TrimmedNonEmptyString.make(
      "Primary CTA button ('primary-cta') renders inside viewport with zero overflow.",
    ),
    checks: { primaryCtaTestId: "primary-cta" },
    applyPatch: (base) =>
      withIosPatch(base, "i18", "export default function App() { return 'cta-ok'; }", {
        horizontalOverflowPx: 0,
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-19"),
    criterionTitle: TrimmedNonEmptyString.make("Draft persistence across app relaunch"),
    expectationText: TrimmedNonEmptyString.make(
      "Saved draft 'mobile-draft-v1' persists across simulator relaunch.",
    ),
    checks: { expectedPersistedAfterReload: "mobile-draft-v1" },
    applyPatch: (base) =>
      withIosPatch(base, "i19", "export default function App() { return 'persisted-ok'; }", {
        persistedAfterReload: "mobile-draft-v1",
      }),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-ios-20"),
    criterionTitle: TrimmedNonEmptyString.make("Offline draft persistence"),
    expectationText: TrimmedNonEmptyString.make(
      "Saved draft 'mobile-draft-v1' survives simulator relaunch.",
    ),
    checks: { expectedPersistedAfterReload: "mobile-draft-v1" },
    applyPatch: (base) =>
      withIosPatch(base, "i20", "export default function App() { return 'lost-draft'; }", {
        persistedAfterReload: "",
      }),
  },
];

/**
 * Deterministically resets the Expo iOS Simulator reference fixture and applies the case patch,
 * returning ONLY a blinded verifier input (zero label or failure-class data).
 */
export const resetAndBuildBlindedIosCase = (caseId: string): BlindedCaseInput => {
  const def = IOS_SEEDED_CASES.find((candidate) => candidate.caseId === caseId);
  if (def === undefined) {
    throw new Error(`Unknown iOS seeded caseId: ${caseId}`);
  }
  const cleanBase = createCleanIosFixtureState();
  const patched = def.applyPatch(cleanBase);
  return {
    caseId: def.caseId,
    platform: "ios",
    criterionTitle: def.criterionTitle,
    expectationText: def.expectationText,
    checks: def.checks,
    probe: patched.probe,
  };
};
