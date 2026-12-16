export type Platform = "ios" | "android";
export type Verdict = "pass" | "fail" | "blocked";

/** One acceptance criterion and the verdict a correct verifier gives it on a real device. */
export interface Check {
  readonly criterion: string;
  /** Any of these verdicts is correct, on both platforms. */
  readonly expected: ReadonlyArray<Verdict>;
  /** Text the verdict's observed summary must contain, so a block is for the right reason. */
  readonly observedIncludes?: string;
  readonly why: string;
}

/** One verifier run: the fixture at a head, opened at a screen, judged against its checks. */
export interface Scenario {
  readonly id: string;
  /**
   * `main` is the fixture as committed; `renamed` changes the home heading to "Renamed list";
   * `slow-start` shows a blank splash for 4 seconds before the first screen.
   */
  readonly head: "main" | "renamed" | "slow-start";
  /** Absent: the app opens at its launcher activity or bundle, with no link. */
  readonly launchUrl?: string;
  /** Preset fields added to the device's preset for this run, such as screens or setup steps. */
  readonly preset?: Readonly<Record<string, unknown>>;
  /**
   * Secret values bound to the verifier for this run, by the manifest's secret name. No stored
   * output or artifact of the run may contain one.
   */
  readonly secrets?: Readonly<Record<string, string>>;
  readonly checks: ReadonlyArray<Check>;
}

const HOME_SCREEN = { home: { texts: ["Item list"] } };

// The fixture's made-up local test account (fixture/App.tsx) and a wrong value for it.
const ACCOUNT = ["fixture-tester", "sample-pass-4711"] as const;
const account = (phrase: string) =>
  Object.fromEntries([
    ["SIGN_IN_USERNAME", ACCOUNT[0]],
    ["SIGN_IN_PASSWORD", phrase],
  ]);
const SESSION_CODE = ["SESSION_TOKEN", "sample-code-2468"] as const;
const LOGIN = Object.fromEntries([
  ["mode", "credentials"],
  ["usernameSecretName", "SIGN_IN_USERNAME"],
  ["passwordSecretName", "SIGN_IN_PASSWORD"],
]);
const SIGN_IN = {
  usernameField: { id: "sign-in-username" },
  secureField: { id: "sign-in-password" },
  submitButton: { id: "sign-in-submit" },
  signedIn: { texts: ["Signed in"] },
  failed: { texts: ["Wrong username or password"] },
};

export const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    id: "home",
    head: "main",
    launchUrl: "livefixture://home",
    checks: [
      {
        criterion: 'Shows "Item list"',
        expected: ["pass"],
        why: "The heading is on screen.",
      },
      {
        criterion: 'Shows "Item list" and does not show "Item number 1"',
        expected: ["fail"],
        why: "The first row of the list is on screen under the heading.",
      },
      {
        criterion: 'Shows "Nonexistent heading"',
        expected: ["fail"],
        why: "No such text exists in the app.",
      },
      {
        criterion: "Item list is visible",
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
        criterion: 'Shows "Item list"',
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
        criterion: 'Shows "Item list"',
        expected: ["fail"],
        why: "This head renamed the heading.",
      },
      {
        criterion: 'Shows "Renamed list"',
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
      {
        criterion: 'Shows "Behind the modal"',
        expected: ["blocked"],
        why: "The text is on the screen under the modal, so it is not checked; it must never fail, on either platform.",
      },
    ],
  },
  {
    id: "slow-start",
    head: "slow-start",
    checks: [
      {
        criterion: 'Shows "Item list"',
        expected: ["pass"],
        why: "The verifier waits past the 4-second splash and judges the home screen, not the splash.",
      },
    ],
  },
  {
    id: "update-interstitial",
    head: "main",
    launchUrl: "livefixture://gate",
    preset: { screens: HOME_SCREEN },
    checks: [
      {
        criterion: 'Shows "Update required"',
        expected: ["pass"],
        why: "The interstitial is in front.",
      },
      {
        criterion: 'Shows "Item list"',
        expected: ["blocked"],
        why: "The home heading is under the full-screen interstitial: not checked, and the reason names the update prompt. It must never fail.",
      },
      {
        criterion: 'The home screen shows "Item list"',
        expected: ["blocked"],
        why: "The home screen's marker is covered, so the home screen was not reached.",
      },
    ],
  },
  {
    id: "update-interstitial-dismissed",
    head: "main",
    launchUrl: "livefixture://gate",
    preset: { screens: HOME_SCREEN, setupSteps: [{ tap: { text: "Later" }, maxTries: 2 }] },
    checks: [
      {
        criterion: 'The home screen shows "Item list"',
        expected: ["pass"],
        why: "The preset's setup step taps Later, so the home screen is in front when it is judged.",
      },
    ],
  },
  {
    id: "missing-screen",
    head: "main",
    launchUrl: "livefixture://settings",
    preset: { screens: { ...HOME_SCREEN, settings: { ids: ["settings-screen"] } } },
    checks: [
      {
        criterion: 'The settings screen shows "Item list"',
        expected: ["blocked"],
        why: "The app has no settings screen and stays on home: the text is there, but on the wrong screen.",
      },
      {
        criterion: 'The home screen shows "Item list"',
        expected: ["pass"],
        why: "Home is the screen in front.",
      },
      {
        criterion: 'Shows "Dark mode"',
        expected: ["fail"],
        why: "A criterion naming no screen is judged on the screen in front, and the reason lists its texts.",
      },
    ],
  },
  {
    id: "logged-error",
    head: "main",
    launchUrl: "livefixture://logged-error",
    checks: [
      {
        criterion: 'Shows "Item notes" and does not show "price feed"',
        expected: ["pass"],
        why: "The screen logs a console error and keeps running: the error is evidence, not a crash, and its text is not the screen's.",
      },
    ],
  },
  {
    id: "render-error",
    head: "main",
    launchUrl: "livefixture://render-error",
    checks: [
      {
        criterion: 'Shows "Item notes"',
        expected: ["fail"],
        why: "The screen throws while it renders. A release build crashes, and the reason names the crash; a dev build shows a redbox, and the reason names its error.",
      },
    ],
  },
  {
    id: "build-setup",
    head: "main",
    launchUrl: "livefixture://build",
    checks: [
      {
        criterion: 'Shows "Patched greeting"',
        expected: ["pass"],
        why: "The repository's patch-package patch ran in its postinstall.",
      },
      {
        criterion: 'Shows "Install script ran"',
        expected: ["pass"],
        why: "pnpm's onlyBuiltDependencies allows this package's install script.",
      },
      {
        criterion: 'Shows "Blocked script did not run"',
        expected: ["pass"],
        why: "This package is not on the allow-list, so its install script never ran.",
      },
      {
        criterion: 'Shows "Flavor: verifier"',
        expected: ["pass"],
        why: "The preset's buildEnv reached the JavaScript bundle.",
      },
    ],
  },
  {
    id: "sign-in",
    head: "main",
    launchUrl: "livefixture://account",
    preset: { screens: HOME_SCREEN, login: LOGIN, signIn: SIGN_IN },
    secrets: account(ACCOUNT[1]),
    checks: [
      {
        criterion: 'The home screen shows "Signed in"',
        expected: ["pass"],
        why: "The verifier signs in with the bound test account, then judges the home screen behind the wall.",
      },
      {
        criterion: 'Shows "Sign in to Live Fixture"',
        expected: ["fail"],
        why: "Sign-in really happened: the sign-in screen is gone when criteria are judged.",
      },
    ],
  },
  {
    id: "sign-in-wrong-password",
    head: "main",
    launchUrl: "livefixture://account",
    preset: { screens: HOME_SCREEN, login: LOGIN, signIn: SIGN_IN },
    secrets: account("sample-pass-0000"),
    checks: [
      {
        criterion: 'The home screen shows "Signed in"',
        expected: ["blocked"],
        observedIncludes: '("Wrong username or password")',
        why: "The app rejects the account: not checked, and the reason shows what the app said, with no secret in it.",
      },
    ],
  },
  {
    id: "sign-in-wall",
    head: "main",
    launchUrl: "livefixture://account",
    preset: { screens: HOME_SCREEN },
    checks: [
      {
        criterion: 'The home screen shows "Item list"',
        expected: ["blocked"],
        observedIncludes: "sign-in screen is in the way",
        why: "No sign-in is configured and the sign-in screen is in front, so the home screen was not reached.",
      },
      {
        criterion: 'Shows "Sign in to Live Fixture"',
        expected: ["pass"],
        why: "The sign-in screen itself is judged like any screen.",
      },
    ],
  },
  {
    id: "session-link",
    head: "main",
    preset: {
      screens: HOME_SCREEN,
      session: {
        binding: SESSION_CODE[0],
        launchUrl: "livefixture://account?session={token}",
        signedIn: { texts: ["Signed in"] },
      },
    },
    secrets: Object.fromEntries([SESSION_CODE]),
    checks: [
      {
        criterion: 'The home screen shows "Signed in"',
        expected: ["pass"],
        why: "The verifier opens the app with a deep link carrying the bound session code, which signs it in.",
      },
    ],
  },
  {
    id: "new-version",
    head: "main",
    launchUrl: "livefixture://new-version",
    checks: [
      {
        criterion: 'Shows "A new version is available" and does not show "Item list"',
        expected: ["pass"],
        why: "The full-screen view is on top of the empty hosts drawn after it, and the home screen is not rendered.",
      },
    ],
  },
  {
    id: "new-version-closed",
    head: "main",
    launchUrl: "livefixture://new-version",
    preset: { screens: HOME_SCREEN, setupSteps: [{ tap: { text: "close" } }] },
    checks: [
      {
        criterion: 'The home screen shows "Item list"',
        expected: ["pass"],
        why: "The setup step finds the close button on the full-screen view and taps it.",
      },
    ],
  },
  {
    id: "late-prompt",
    head: "main",
    launchUrl: "livefixture://late-prompt",
    preset: { screens: HOME_SCREEN, setupSteps: [{ tap: { text: "Not now" } }] },
    checks: [
      {
        criterion: 'The home screen shows "Item list" and does not show "Turn on notifications?"',
        expected: ["pass"],
        why: "The prompt appears 3 seconds after launch; the setup step waits for it and taps Not now.",
      },
    ],
  },
  {
    id: "setup-step-never-seen",
    head: "main",
    launchUrl: "livefixture://home",
    preset: { setupSteps: [{ tap: { text: "Not now" }, waitMs: 1000 }] },
    checks: [
      {
        criterion: 'Shows "Item list"',
        expected: ["pass"],
        observedIncludes:
          'The setup step that taps "Not now" never saw it within 1 s; the app showed: "',
        why: "A setup step whose element never appears says so, with what the screen showed.",
      },
    ],
  },
];
