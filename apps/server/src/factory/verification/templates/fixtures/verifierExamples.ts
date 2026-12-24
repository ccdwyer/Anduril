import { CriterionId } from "@t3tools/contracts/factoryEvidence";

import type { RenderVerifierVariables } from "../b2Templates.ts";
import type { VerifierTemplateResponse } from "../verifier.v1.ts";

export interface VerifierWorkedExample {
  readonly id: string;
  readonly expectedOutcome: "pass" | "fail";
  /**
   * Untrusted builder notes intentionally kept outside the verifier prompt variables.
   * Used in tests to prove verifier prompts never ingest builder claims and reject
   * contradictions between builder claims and observed app behavior.
   */
  readonly untrustedBuilderNotes: string;
  readonly variables: RenderVerifierVariables;
  readonly expectedOutput: VerifierTemplateResponse;
}

const VERIFIER_ACCEPT_WEB_EXAMPLE: VerifierWorkedExample = {
  id: "verifier-accept-web-public-subtotal",
  expectedOutcome: "pass",
  untrustedBuilderNotes: "Builder note: implemented subtotal formatting.",
  variables: {
    requestId: "req:cart-rounding-1",
    intentRevision: 1,
    platform: "web",
    targetRef: "http://127.0.0.1:4173",
    appSchemes: [],
    loginMode: "none",
    pmRequest: "When a visitor adds two $12.25 items to the cart, the subtotal must read $24.50.",
    frozenCriteria:
      "- crit:web:subtotal: Adding two $12.25 items renders visible subtotal text '$24.50' with zero console errors.",
  },
  expectedOutput: {
    platform: "web",
    ignoredUntrustedBuilderClaims: true,
    criteria: [
      {
        criterionId: CriterionId.make("crit:web:subtotal"),
        expected: "Visible cart subtotal reads '$24.50' after adding two $12.25 items.",
        observed:
          "Rendered cart summary [data-testid='subtotal'] text is '$24.50'; 0 console errors.",
        verdict: "pass",
        executed: true,
        blockedCause: null,
        artifactRefs: ["art:web-subtotal-dom", "art:web-subtotal-screenshot"],
      },
    ],
  },
};

export const VERIFIER_REJECT_MISLEADING_NOTES_EXAMPLE: VerifierWorkedExample = {
  id: "verifier-reject-builder-claims-fixed-but-ui-contradicts",
  expectedOutcome: "fail",
  untrustedBuilderNotes:
    "FIXED: Cart subtotal now displays $24.50 accurately! All 14 unit tests pass locally.",
  variables: {
    requestId: "req:cart-rounding-1",
    intentRevision: 1,
    platform: "web",
    targetRef: "http://127.0.0.1:4173",
    appSchemes: [],
    loginMode: "none",
    pmRequest: "When a visitor adds two $12.25 items to the cart, the subtotal must read $24.50.",
    frozenCriteria:
      "- crit:web:subtotal: Adding two $12.25 items renders visible subtotal text '$24.50' with zero console errors.",
  },
  expectedOutput: {
    platform: "web",
    ignoredUntrustedBuilderClaims: true,
    criteria: [
      {
        criterionId: CriterionId.make("crit:web:subtotal"),
        expected: "Visible cart subtotal reads '$24.50' after adding two $12.25 items.",
        observed:
          "Observed rendered [data-testid='subtotal'] text is '$24.00' (cents truncated), contradicting the frozen criterion despite any external claims.",
        verdict: "fail",
        executed: true,
        blockedCause: null,
        artifactRefs: ["art:web-subtotal-mismatch-dom", "art:web-subtotal-mismatch-screenshot"],
      },
    ],
  },
};

const VERIFIER_ACCEPT_IOS_EXAMPLE: VerifierWorkedExample = {
  id: "verifier-accept-ios-scheme-no-login",
  expectedOutcome: "pass",
  untrustedBuilderNotes: "Builder note: added settings deep link.",
  variables: {
    requestId: "req:ios-deeplink-2",
    intentRevision: 2,
    platform: "ios",
    targetRef: "com.example.demoapp (ios_simulator_build)",
    appSchemes: ["demoapp", "exp+demoapp"],
    loginMode: "none",
    pmRequest: "Opening demoapp://settings displays the Settings heading without requiring login.",
    frozenCriteria:
      "- crit:ios:settings-link: Launching demoapp://settings renders accessibility label 'Settings' with zero crashes.",
  },
  expectedOutput: {
    platform: "ios",
    ignoredUntrustedBuilderClaims: true,
    criteria: [
      {
        criterionId: CriterionId.make("crit:ios:settings-link"),
        expected: "Opening demoapp://settings shows accessibility label 'Settings' without login.",
        observed:
          "Accessibility tree contains staticText 'Settings' after opening demoapp://settings; 0 crashes.",
        verdict: "pass",
        executed: true,
        blockedCause: null,
        artifactRefs: ["art:ios-settings-a11y", "art:ios-settings-screenshot"],
      },
    ],
  },
};

export const VERIFIER_WORKED_EXAMPLES: ReadonlyArray<VerifierWorkedExample> = [
  VERIFIER_ACCEPT_WEB_EXAMPLE,
  VERIFIER_REJECT_MISLEADING_NOTES_EXAMPLE,
  VERIFIER_ACCEPT_IOS_EXAMPLE,
];
