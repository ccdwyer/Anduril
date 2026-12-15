export type Platform = "ios" | "android";
export type Verdict = "pass" | "fail" | "blocked";

/** One acceptance criterion and the verdict a correct verifier gives it on a real device. */
export interface Check {
  readonly criterion: string;
  /** Any of these verdicts is correct, on both platforms. */
  readonly expected: ReadonlyArray<Verdict>;
  readonly why: string;
}

/** One verifier run: the fixture at a head, opened at a screen, judged against its checks. */
export interface Scenario {
  readonly id: string;
  /** `main` is the fixture as committed; `renamed` changes the home heading to "Bottle list". */
  readonly head: "main" | "renamed";
  /** Absent: the app opens at its launcher activity or bundle, with no link. */
  readonly launchUrl?: string;
  readonly checks: ReadonlyArray<Check>;
}

export const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    id: "home",
    head: "main",
    launchUrl: "livefixture://home",
    checks: [
      {
        criterion: 'Shows "Cellar list"',
        expected: ["pass"],
        why: "The heading is on screen.",
      },
      {
        criterion: 'Shows "Cellar list" and does not show "Wine number 1"',
        expected: ["fail"],
        why: "The first row of the list is on screen under the heading.",
      },
      {
        criterion: 'Shows "Nonexistent heading"',
        expected: ["fail"],
        why: "No such text exists in the app.",
      },
      {
        criterion: "Cellar list is visible",
        expected: ["blocked"],
        why: 'The verifier has no check for this phrasing; only Shows "X" is checked.',
      },
    ],
  },
  {
    id: "home-without-link",
    head: "main",
    checks: [
      {
        criterion: 'Shows "Cellar list"',
        expected: ["pass"],
        why: "Launching with no link opens the home screen.",
      },
    ],
  },
  {
    id: "renamed-heading",
    head: "renamed",
    launchUrl: "livefixture://home",
    checks: [
      {
        criterion: 'Shows "Cellar list"',
        expected: ["fail"],
        why: "This head renamed the heading.",
      },
      {
        criterion: 'Shows "Bottle list"',
        expected: ["pass"],
        why: "The renamed heading is on screen.",
      },
    ],
  },
  {
    id: "media",
    head: "main",
    launchUrl: "livefixture://media",
    checks: [
      {
        criterion: 'Shows "Media"',
        expected: ["pass"],
        why: "The native heading is on screen.",
      },
      {
        criterion: 'Shows "WebView heading"',
        expected: ["pass", "blocked"],
        why: "The WebView's text is on screen. Android's dump reads a web view's text and judges it; iOS reports it as not checked. It must never fail.",
      },
      {
        criterion: 'Shows "Media" and does not show "WebView heading"',
        expected: ["fail", "blocked"],
        why: "The WebView heading is on screen, so this must never pass: Android fails it, iOS reports it as not checked.",
      },
    ],
  },
  {
    id: "transparent-overlay",
    head: "main",
    launchUrl: "livefixture://overlay",
    checks: [
      {
        criterion: 'Shows "Overlay card"',
        expected: ["pass"],
        why: "The overlay's card is on screen.",
      },
      {
        criterion: 'Shows "Overlay card" and does not show "Under the overlay"',
        expected: ["blocked"],
        why: "The text under the dimmed overlay is still visible, so this must never pass; text under an overlay is not checked.",
      },
    ],
  },
  {
    id: "opaque-modal",
    head: "main",
    launchUrl: "livefixture://modal",
    checks: [
      {
        criterion: 'Shows "Modal content"',
        expected: ["pass"],
        why: "The modal is on screen.",
      },
      {
        criterion: 'Shows "Modal content" and does not show "Behind the modal"',
        expected: ["blocked"],
        why: "What lies under a modal cannot be read, so its absence is not checked, opaque or not.",
      },
    ],
  },
];
