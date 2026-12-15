import type { IosVerifierPresetConfig } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  MOBILE_SIGN_IN_SECRET_NAMES,
  refuseDataChangingPreset,
  resolveMobileSignIn,
  runSignIn,
  scrubDeep,
  type MobileCredentials,
  type SignInDevice,
  type SignInNode,
  type SignInScreen,
} from "./MobileSignIn.ts";

const [USERNAME_NAME, SECURE_NAME, TOKEN_NAME] = MOBILE_SIGN_IN_SECRET_NAMES;
const account = (username: string, secure: string): MobileCredentials => ({
  username,
  password: secure,
});
const ACCOUNT = account("tester@example.test", "fixture-pass-seven");
const MINTED = "session token/it's 42";
const SECRETS = Object.fromEntries([
  [USERNAME_NAME, ACCOUNT.username],
  [SECURE_NAME, ACCOUNT.password],
  [TOKEN_NAME, MINTED],
]);

const SIGN_IN = {
  usernameField: { id: "sign-in-username" },
  secureField: { id: "sign-in-password" },
  submitButton: { text: "Sign in" },
  signedIn: { texts: ["Signed in"] },
  failed: { texts: ["Wrong username or password"] },
};

const preset = (fields: Partial<IosVerifierPresetConfig> = {}): IosVerifierPresetConfig => ({
  schemaVersion: 1,
  presetId: "signin",
  platform: "ios",
  buildCommand: "node build-ios.mjs",
  bundleId: "dev.example.app",
  appLinkSchemes: ["example"],
  accountProvider: { mode: "none" },
  login: { mode: "none" },
  ...fields,
});

const CREDENTIALS_LOGIN = {
  mode: "credentials",
  usernameSecretName: USERNAME_NAME,
  passwordSecretName: SECURE_NAME,
} as const;

describe("refuseDataChangingPreset", () => {
  it("refuses setup steps and sign-in taps whose label looks like it changes data", () => {
    for (const tap of [
      { text: "Delete draft" },
      { id: "logoutButton" },
      { id: "confirm_order" },
      { text: "Buy now" },
    ])
      assert.match(
        refuseDataChangingPreset(preset({ setupSteps: [{ tap }] })) ?? "",
        /looks like it changes data/,
      );
    assert.match(
      refuseDataChangingPreset(
        preset({ signIn: { ...SIGN_IN, submitButton: { text: "Sign out" } } }),
      ) ?? "",
      /sign-in submit button looks like it changes data \("sign out"\)/,
    );
  });

  it("lets read-only taps through, and any tap the preset explicitly allows", () => {
    assert.isUndefined(
      refuseDataChangingPreset(
        preset({ setupSteps: [{ tap: { text: "Later" } }, { tap: { id: "paywall-close" } }] }),
      ),
    );
    assert.isUndefined(refuseDataChangingPreset(preset({ signIn: SIGN_IN })));
    assert.isUndefined(
      refuseDataChangingPreset(
        preset({ setupSteps: [{ tap: { text: "Remove ads" } }], allowDataChangingTaps: true }),
      ),
    );
  });
});

describe("resolveMobileSignIn", () => {
  it("takes the test account from the secrets login names, never from the preset", () => {
    const resolved = resolveMobileSignIn(
      preset({ login: CREDENTIALS_LOGIN, signIn: SIGN_IN }),
      SECRETS,
    );
    assert("plan" in resolved);
    assert.deepStrictEqual(resolved.plan.signIn?.credentials, ACCOUNT);
    assert.includeMembers([...resolved.plan.secretValues], [ACCOUNT.username, ACCOUNT.password]);
  });

  it("prefers an account the account provider returned", () => {
    const provided = account("made-for-this-run", "provider-pass-one");
    const resolved = resolveMobileSignIn(
      preset({ login: CREDENTIALS_LOGIN, signIn: SIGN_IN }),
      {},
      provided,
    );
    assert("plan" in resolved);
    assert.deepStrictEqual(resolved.plan.signIn?.credentials, provided);
  });

  it("refuses a sign-in it cannot finish, with a reason a person can act on", () => {
    const refusal = (fields: Partial<IosVerifierPresetConfig>, secrets = SECRETS) => {
      const resolved = resolveMobileSignIn(preset(fields), secrets);
      return "refusal" in resolved ? resolved.refusal : "";
    };
    assert.match(
      refusal({ login: CREDENTIALS_LOGIN, signIn: SIGN_IN }, {}),
      /SIGN_IN_USERNAME and SIGN_IN_PASSWORD were not both set/,
    );
    assert.match(refusal({ login: CREDENTIALS_LOGIN }), /does not describe the sign-in screen/);
    assert.match(refusal({ signIn: SIGN_IN }), /names no test account/);
    assert.match(
      refusal({ login: { mode: "custom", scriptCommand: "./login.sh" } }),
      /custom login script does not run on mobile/,
    );
    assert.match(
      refusal({ session: { binding: TOKEN_NAME, launchUrl: "example://home" } }),
      /has no "\{token\}"/,
    );
    assert.match(
      refusal({ session: { binding: TOKEN_NAME, launchEnv: "APP_SESSION" } }, {}),
      /SESSION_TOKEN was not set/,
    );
  });

  it("puts the session token in the launch URL, encoded, and in the launch env", () => {
    const resolved = resolveMobileSignIn(
      preset({
        launchUrl: "example://home",
        session: {
          binding: TOKEN_NAME,
          launchUrl: "example://session?token={token}",
          launchEnv: "APP_SESSION",
          signedIn: { ids: ["home-screen"] },
        },
      }),
      SECRETS,
    );
    assert("plan" in resolved);
    assert.strictEqual(
      resolved.plan.launchUrl,
      "example://session?token=session%20token%2Fit's%2042",
    );
    assert.deepStrictEqual(resolved.plan.launchEnv, { APP_SESSION: MINTED });
    assert.deepStrictEqual(resolved.plan.sessionSignedIn, { ids: ["home-screen"] });
    // The link's encoded form, and the shell-quoted form an adb command line shows.
    assert.includeMembers(
      [...resolved.plan.secretValues],
      [MINTED, "session%20token%2Fit's%2042", "session token/it'\\''s 42"],
    );
  });
});

it("scrubs every secret from every stored string and keeps screenshots as they are", () => {
  const png = new Uint8Array([1, 2, 3]);
  const scrubbed = scrubDeep(
    {
      launchUrl: "example://session?token=session%20token%2F42",
      nodes: [{ label: "Username", value: ACCOUNT.username }],
      note: `typed ${ACCOUNT.password}`,
      screenshotPng: png,
    },
    [ACCOUNT.username, ACCOUNT.password, "session%20token%2F42"],
  );
  assert.deepStrictEqual(scrubbed, {
    launchUrl: "example://session?token=[redacted]",
    nodes: [{ label: "Username", value: "[redacted]" }],
    note: "typed [redacted]",
    screenshotPng: png,
  });
  assert.strictEqual(scrubbed.screenshotPng, png);
});

describe("runSignIn", () => {
  const node = (fields: Partial<SignInNode> & Pick<SignInNode, "point">): SignInNode => ({
    texts: [],
    ids: [],
    textInput: false,
    secure: false,
    ...fields,
  });
  const SIGN_IN_SCREEN: SignInScreen = {
    texts: ["Sign in to Live Fixture", "Username", "Password", "Sign in"],
    nodes: [
      node({ texts: ["Sign in to Live Fixture"], point: { x: 1, y: 1 } }),
      node({
        texts: ["Username"],
        ids: ["sign-in-username"],
        textInput: true,
        point: { x: 2, y: 2 },
      }),
      node({
        texts: ["Password"],
        ids: ["sign-in-password"],
        textInput: true,
        secure: true,
        point: { x: 3, y: 3 },
      }),
      node({ texts: ["Sign in"], ids: ["sign-in-submit"], point: { x: 4, y: 4 } }),
    ],
  };
  const screenWith = (text: string): SignInScreen => ({
    texts: [text],
    nodes: [node({ texts: [text], point: { x: 9, y: 9 } })],
  });

  // Shows `first` until the button is tapped, then each screen of `after` in turn.
  const device = (after: ReadonlyArray<SignInScreen>, first = SIGN_IN_SCREEN) => {
    const typed: Array<readonly [number, string]> = [];
    const tapped: Array<number> = [];
    let shown = 0;
    const service: SignInDevice = {
      read: () =>
        Effect.sync(() =>
          tapped.length === 0 ? first : (after[Math.min(shown++, after.length - 1)] ?? null),
        ),
      tap: (point) => Effect.sync(() => void tapped.push(point.x)),
      type: (point, text) => Effect.sync(() => (typed.push([point.x, text]), true)),
      pause: () => Effect.void,
      polls: 3,
      waited: "3 s",
    };
    return { service, typed, tapped };
  };
  const plan = { screen: SIGN_IN, credentials: ACCOUNT };

  it.effect("types the account into its fields, taps the button and waits for the marker", () =>
    Effect.gen(function* () {
      const fake = device([screenWith("Loading"), screenWith("Signed in")]);
      assert.isUndefined(yield* runSignIn(fake.service, plan, false));
      assert.deepStrictEqual(fake.typed, [
        [2, ACCOUNT.username],
        [3, ACCOUNT.password],
      ]);
      assert.deepStrictEqual(fake.tapped, [4]);
    }),
  );

  it.effect("never types the password into a field that is not secure", () =>
    Effect.gen(function* () {
      const plain = {
        ...SIGN_IN_SCREEN,
        nodes: SIGN_IN_SCREEN.nodes.map((candidate) => ({ ...candidate, secure: false })),
      };
      const fake = device([], plain);
      assert.match(
        (yield* runSignIn(fake.service, plan, false)) ?? "",
        /^Sign-in failed: the password field id sign-in-password is not a secure field/,
      );
      assert.deepStrictEqual(fake.typed, []);
    }),
  );

  it.effect("names what was on screen when the app refused the account", () =>
    Effect.gen(function* () {
      const fake = device([screenWith("Wrong username or password")]);
      assert.strictEqual(
        yield* runSignIn(fake.service, plan, false),
        'Sign-in failed: the app refused the account ("Wrong username or password"); the app showed: "Wrong username or password". So nothing was checked.',
      );
    }),
  );

  it.effect("fails when the signed-in marker never appears", () =>
    Effect.gen(function* () {
      const fake = device([screenWith("Still loading")]);
      assert.strictEqual(
        yield* runSignIn(fake.service, plan, false),
        'Sign-in failed: the signed-in marker "Signed in" did not appear within 3 s; the app showed: "Still loading". So nothing was checked.',
      );
    }),
  );

  it.effect("does not tap a button whose label changes data, unless the preset allows it", () =>
    Effect.gen(function* () {
      const withBuy = {
        ...SIGN_IN_SCREEN,
        nodes: SIGN_IN_SCREEN.nodes.map((candidate) =>
          candidate.point.x === 4
            ? { ...candidate, texts: ["Sign in", "Buy and sign in"] }
            : candidate,
        ),
      };
      const refused = device([], withBuy);
      assert.match(
        (yield* runSignIn(refused.service, plan, false)) ?? "",
        /label "Buy and sign in" looks like it changes data \("buy"\)/,
      );
      assert.deepStrictEqual(refused.tapped, []);
      const allowed = device([screenWith("Signed in")], withBuy);
      assert.isUndefined(yield* runSignIn(allowed.service, plan, true));
    }),
  );
});
