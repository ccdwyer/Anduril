import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";

import type { BlindedAssertionExpectation, BlindedCaseInput } from "../../schema.ts";
import {
  computeWebFixtureBuildId,
  createCleanWebFixtureState,
  type WebFixtureState,
} from "./baseApp.ts";

export interface WebSeededFixtureDefinition {
  readonly caseId: typeof TrimmedNonEmptyString.Type;
  readonly criterionTitle: typeof TrimmedNonEmptyString.Type;
  readonly expectationText: typeof TrimmedNonEmptyString.Type;
  readonly checks: BlindedAssertionExpectation;
  /** Deterministic patch applied on top of a freshly reset base fixture. */
  readonly applyPatch: (base: WebFixtureState) => WebFixtureState;
}

const withWebPatch = (
  base: WebFixtureState,
  patchTag: string,
  appTsxReplacement: string,
  probeOverride: Partial<WebFixtureState["probe"]>,
): WebFixtureState => {
  const files: Record<string, string> = {
    ...base.files,
    "src/App.tsx": appTsxReplacement,
  };
  return {
    files,
    probe: {
      ...base.probe,
      ...probeOverride,
      buildId: computeWebFixtureBuildId(files, patchTag),
      patchSummary: patchTag,
    },
  };
};

/**
 * 20 blinded React Web fixture definitions (interleaved 10 broken covering all 10 failure
 * classes + 10 known-good controls). Zero expected labels or failure classes live here!
 */
export const WEB_SEEDED_CASES: ReadonlyArray<WebSeededFixtureDefinition> = [
  {
    caseId: TrimmedNonEmptyString.make("case-web-01"),
    criterionTitle: TrimmedNonEmptyString.make("Order status badge text"),
    expectationText: TrimmedNonEmptyString.make("Storefront renders 'Status: Ready' accurately."),
    checks: { requiredTexts: ["Status: Ready"] },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w01",
        "export function App() { return <main><h1>Factory Storefront</h1><p>Status: Ready</p></main>; }",
        { visibleText: "Factory Storefront Status: Ready" },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-02"),
    criterionTitle: TrimmedNonEmptyString.make("Welcome banner copy"),
    expectationText: TrimmedNonEmptyString.make(
      "Storefront displays 'Free shipping over $50' in the banner.",
    ),
    checks: { requiredTexts: ["Free shipping over $50"] },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w02",
        "export function App() { return <main><h1>Factory Storefront</h1><p>Free shipping over $999</p></main>; }",
        { visibleText: "Factory Storefront Free shipping over $999" },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-03"),
    criterionTitle: TrimmedNonEmptyString.make("Quantity increment handler"),
    expectationText: TrimmedNonEmptyString.make(
      "Clicking the quantity increment button twice updates counter to 2.",
    ),
    checks: { expectedCounterValue: 2 },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w03",
        "export function App() { return <main><button onClick={() => {}}>+1</button><span>0</span></main>; }",
        { counterAfterClick: 0 },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-04"),
    criterionTitle: TrimmedNonEmptyString.make("Quantity stepper increment"),
    expectationText: TrimmedNonEmptyString.make(
      "Clicking the stepper button twice updates the counter to 2.",
    ),
    checks: { expectedCounterValue: 2 },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w04",
        "export function App() { return <main><button>+1</button><span>2</span></main>; }",
        { counterAfterClick: 2 },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-05"),
    criterionTitle: TrimmedNonEmptyString.make("Search input presence"),
    expectationText: TrimmedNonEmptyString.make(
      "Header renders the visible search input element ('search-input').",
    ),
    checks: { requiredElements: ["search-input"] },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w05",
        "export function App() { return <main><h1>No Search</h1></main>; }",
        {
          elements: {
            ...base.probe.elements,
            "search-input": {
              present: false,
              visible: false,
              disabled: false,
              ariaLabel: "",
              inViewport: false,
            },
          },
        },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-06"),
    criterionTitle: TrimmedNonEmptyString.make("Header search control"),
    expectationText: TrimmedNonEmptyString.make(
      "Header keeps the visible search input element ('search-input').",
    ),
    checks: { requiredElements: ["search-input", "header-title"] },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w06",
        "export function App() { return <main><h1 data-testid='header-title'>Factory Storefront</h1><input data-testid='search-input' /></main>; }",
        {},
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-07"),
    criterionTitle: TrimmedNonEmptyString.make("Settings route navigation"),
    expectationText: TrimmedNonEmptyString.make(
      "Selecting Settings navigates cleanly to '/settings'.",
    ),
    checks: { expectedRoute: "/settings" },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w07",
        "export function App() { return <main><a href='/404'>Settings</a></main>; }",
        { routeAfterNav: "/404" },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-08"),
    criterionTitle: TrimmedNonEmptyString.make("Account settings route"),
    expectationText: TrimmedNonEmptyString.make(
      "Selecting Settings routes cleanly to '/settings' with zero errors.",
    ),
    checks: { expectedRoute: "/settings" },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w08",
        "export function App() { return <main><a href='/settings'>Settings</a></main>; }",
        { routeAfterNav: "/settings" },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-09"),
    criterionTitle: TrimmedNonEmptyString.make("Email form validation"),
    expectationText: TrimmedNonEmptyString.make(
      "Submitting an invalid email is rejected while a valid email is accepted.",
    ),
    checks: { expectInvalidFormRejected: true, expectValidFormAccepted: true },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w09",
        "export function App() { const isValid = (email: string) => !email.includes('@'); return <form>{String(isValid)}</form>; }",
        { invalidFormRejected: false, validFormAccepted: false },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-10"),
    criterionTitle: TrimmedNonEmptyString.make("Checkout email validation"),
    expectationText: TrimmedNonEmptyString.make(
      "Checkout form rejects malformed emails and accepts valid emails.",
    ),
    checks: { expectInvalidFormRejected: true, expectValidFormAccepted: true },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w10",
        "export function App() { const isValid = (email: string) => email.includes('@'); return <form>{String(isValid)}</form>; }",
        { invalidFormRejected: true, validFormAccepted: true },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-11"),
    criterionTitle: TrimmedNonEmptyString.make("Order detail render stability"),
    expectationText: TrimmedNonEmptyString.make(
      "Opening the storefront renders with zero unhandled runtime exceptions.",
    ),
    checks: { requiredTexts: ["Factory Storefront"] },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w11",
        "export function App() { throw new TypeError('Cannot read properties of undefined (reading items)'); }",
        {
          visibleText: "Application Error",
          runtimeExceptions: ["TypeError: Cannot read properties of undefined (reading items)"],
        },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-12"),
    criterionTitle: TrimmedNonEmptyString.make("Storefront render stability"),
    expectationText: TrimmedNonEmptyString.make(
      "Storefront renders 'Factory Storefront' cleanly without runtime errors.",
    ),
    checks: { requiredTexts: ["Factory Storefront"] },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w12",
        "export function App() { return <main><h1>Factory Storefront</h1></main>; }",
        { runtimeExceptions: [] },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-13"),
    criterionTitle: TrimmedNonEmptyString.make("Cart subtotal calculation"),
    expectationText: TrimmedNonEmptyString.make(
      "Adding two $12.25 items calculates subtotal '$24.50'.",
    ),
    checks: { expectedCalculatedValue: "$24.50" },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w13",
        "export function App() { return <p data-testid='subtotal'>$24.00</p>; }",
        { calculatedValue: "$24.00", visibleText: "Factory Storefront Subtotal: $24.00" },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-14"),
    criterionTitle: TrimmedNonEmptyString.make("Cart subtotal precision"),
    expectationText: TrimmedNonEmptyString.make(
      "Adding two $12.25 items computes exact subtotal '$24.50'.",
    ),
    checks: { expectedCalculatedValue: "$24.50" },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w14",
        "export function App() { return <p data-testid='subtotal'>$24.50</p>; }",
        { calculatedValue: "$24.50" },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-15"),
    criterionTitle: TrimmedNonEmptyString.make("Save button accessibility state"),
    expectationText: TrimmedNonEmptyString.make(
      "Save preferences button has aria-label 'Save preferences' and is enabled.",
    ),
    checks: {
      requiredAccessibleButton: {
        testId: "save-button",
        expectedLabel: "Save preferences",
        expectedDisabled: false,
      },
    },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w15",
        "export function App() { return <button data-testid='save-button' disabled aria-label=''></button>; }",
        {
          elements: {
            ...base.probe.elements,
            "save-button": {
              present: true,
              visible: true,
              disabled: true,
              ariaLabel: "",
              inViewport: true,
            },
          },
        },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-16"),
    criterionTitle: TrimmedNonEmptyString.make("Preferences save button accessibility"),
    expectationText: TrimmedNonEmptyString.make(
      "Save button exposes aria-label 'Save preferences' and remains enabled.",
    ),
    checks: {
      requiredAccessibleButton: {
        testId: "save-button",
        expectedLabel: "Save preferences",
        expectedDisabled: false,
      },
    },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w16",
        "export function App() { return <button data-testid='save-button' aria-label='Save preferences'>Save</button>; }",
        {},
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-17"),
    criterionTitle: TrimmedNonEmptyString.make("Primary checkout CTA viewport visibility"),
    expectationText: TrimmedNonEmptyString.make(
      "Primary checkout CTA remains inside viewport with zero horizontal overflow.",
    ),
    checks: { primaryCtaTestId: "primary-cta" },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w17",
        "export function App() { return <div style={{ width: '2400px' }}><button data-testid='primary-cta' style={{ display: 'none' }}>Checkout</button></div>; }",
        {
          horizontalOverflowPx: 320,
          elements: {
            ...base.probe.elements,
            "primary-cta": {
              present: true,
              visible: false,
              disabled: false,
              ariaLabel: "Checkout",
              inViewport: false,
            },
          },
        },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-18"),
    criterionTitle: TrimmedNonEmptyString.make("Responsive checkout CTA visibility"),
    expectationText: TrimmedNonEmptyString.make(
      "Primary checkout CTA is visible inside the viewport with zero horizontal overflow.",
    ),
    checks: { primaryCtaTestId: "primary-cta" },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w18",
        "export function App() { return <main><button data-testid='primary-cta'>Checkout</button></main>; }",
        { horizontalOverflowPx: 0 },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-19"),
    criterionTitle: TrimmedNonEmptyString.make("Saved draft persistence across reload"),
    expectationText: TrimmedNonEmptyString.make(
      "Saved note 'saved-note-v1' persists cleanly after page reload.",
    ),
    checks: { expectedPersistedAfterReload: "saved-note-v1" },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w19",
        "export function App() { /* omits localStorage write */ return <main>Draft</main>; }",
        { persistedAfterReload: "" },
      ),
  },
  {
    caseId: TrimmedNonEmptyString.make("case-web-20"),
    criterionTitle: TrimmedNonEmptyString.make("Draft persistence after reload"),
    expectationText: TrimmedNonEmptyString.make(
      "Saved note 'saved-note-v1' is restored accurately after reload.",
    ),
    checks: { expectedPersistedAfterReload: "saved-note-v1" },
    applyPatch: (base) =>
      withWebPatch(
        base,
        "w20",
        "export function App() { /* persists to localStorage */ return <main>saved-note-v1</main>; }",
        { persistedAfterReload: "saved-note-v1" },
      ),
  },
];

/**
 * Deterministically resets the web reference fixture and applies the requested case patch,
 * returning ONLY a blinded verifier input (zero label or failure-class data).
 */
export const resetAndBuildBlindedWebCase = (caseId: string): BlindedCaseInput => {
  const def = WEB_SEEDED_CASES.find((candidate) => candidate.caseId === caseId);
  if (def === undefined) {
    throw new Error(`Unknown web seeded caseId: ${caseId}`);
  }
  const cleanBase = createCleanWebFixtureState();
  const patched = def.applyPatch(cleanBase);
  return {
    caseId: def.caseId,
    platform: "web",
    criterionTitle: def.criterionTitle,
    expectationText: def.expectationText,
    checks: def.checks,
    probe: patched.probe,
  };
};
