import type { IosVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  MOBILE_SIGN_IN_SECRET_NAMES,
  refuseDataChangingPreset,
  resolveMobileSignIn,
  runSignIn,
  scrubDeep,
  scrubSecrets,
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

  it("refuses taps that save, send or otherwise write, matching whole words only", () => {
    const refusal = (tap: { text?: string; id?: string }) =>
      refuseDataChangingPreset(preset({ setupSteps: [{ tap }] }));
    for (const [tap, word] of [
      [{ text: "Save item" }, "save"],
      [{ text: "Submit" }, "submit"],
      [{ text: "Send invite" }, "send"],
      [{ text: "Post comment" }, "post"],
      [{ text: "Update item" }, "update"],
      [{ id: "publishButton" }, "publish"],
      [{ text: "Archive" }, "archive"],
      [{ text: "Add to cart" }, "add to cart"],
      [{ id: "add_to_cart" }, "add to cart"],
      [{ text: "Mark as read" }, "mark as"],
      [{ id: "markAsDone" }, "mark as"],
    ] as const)
      assert.include(refusal(tap) ?? "", `looks like it changes data ("${word}")`);
    for (const text of [
      "Saved items",
      "Submitted",
      "Sender",
      "Posts",
      "Postcode",
      "Updates",
      "Archived",
      "Published",
      "Add an item later",
      "Cart",
      "Marked",
      "Item list",
    ])
      assert.isUndefined(refusal({ text }), text);
  });

  it("lets the sign-in block's own submit button write, but never destroy", () => {
    for (const text of ["Submit", "Send code", "Save and sign in"])
      assert.isUndefined(
        refuseDataChangingPreset(preset({ signIn: { ...SIGN_IN, submitButton: { text } } })),
        text,
      );
    assert.include(
      refuseDataChangingPreset(preset({ setupSteps: [{ tap: { text: "Submit" } }] })) ?? "",
      "allowDataChangingTaps",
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

  it("lists the preset's own ids and labels, so redaction can leave them whole", () => {
    const resolved = resolveMobileSignIn(
      preset({
        login: CREDENTIALS_LOGIN,
        signIn: SIGN_IN,
        readyMarker: { texts: ["Item list"], ids: ["item-list"] },
        screens: { form: { ids: ["item-form"] } },
        setupSteps: [{ tap: { text: "Not now", id: "dismiss-prompt" } }],
        session: { binding: TOKEN_NAME, launchEnv: "APP_SESSION", signedIn: { ids: ["home"] } },
      }),
      SECRETS,
    );
    assert("plan" in resolved);
    assert.includeMembers(
      [...resolved.plan.presetTexts],
      [
        "dev.example.app",
        "sign-in-username",
        "sign-in-password",
        "Sign in",
        "Signed in",
        "Wrong username or password",
        "Item list",
        "item-list",
        "item-form",
        "Not now",
        "dismiss-prompt",
        "home",
      ],
    );
  });

  it("warns about a sign-in secret too short to be told apart from ordinary text", () => {
    const warnings = (secrets: Record<string, string>, provided?: MobileCredentials) => {
      const resolved = resolveMobileSignIn(
        preset({
          login: CREDENTIALS_LOGIN,
          signIn: SIGN_IN,
          session: { binding: TOKEN_NAME, launchEnv: "APP_SESSION" },
        }),
        secrets,
        provided,
      );
      return "plan" in resolved ? resolved.plan.warnings : ["refused"];
    };
    assert.deepStrictEqual(warnings(SECRETS), []);
    const short = warnings({ ...SECRETS, [SECURE_NAME]: "input", [TOKEN_NAME]: "tok42" });
    assert.lengthOf(short, 2);
    assert.include(short[0], "SIGN_IN_PASSWORD is shorter than 6 characters");
    assert.include(short[1], "SESSION_TOKEN is shorter than 6 characters");
    assert.include(
      warnings(SECRETS, account("qa", "provider-pass-one"))[0] ?? "",
      "The account provider's username is shorter than 6 characters",
    );
    assert.deepStrictEqual(warnings({ ...SECRETS, [SECURE_NAME]: "sixsix" }), []);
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

it("leaves preset ids and labels whole when a short secret occurs inside them", () => {
  const values = ["input", "Sign in"];
  const kept = ["email-input", "Sign in", "Sign in to your account"];
  assert.strictEqual(
    scrubSecrets(
      "Sign-in failed: the username field id email-input was not on screen; the app showed: input, Sign in to your account, Sign in. So nothing was checked.",
      values,
      kept,
    ),
    // A preset text equal to a secret is no cover for it: the screen may show the secret itself.
    "Sign-in failed: the username field id email-input was not on screen; the app showed: [redacted], Sign in to your account, [redacted]. So nothing was checked.",
  );
  // A secret longer than the preset text inside it is still redacted whole.
  assert.strictEqual(
    scrubSecrets("showed: email-input-7", ["email-input-7"], kept),
    "showed: [redacted]",
  );
  assert.strictEqual(scrubSecrets("inputinput", ["input"], kept), "[redacted]");
});

describe("runSignIn", () => {
  const node = (fields: Partial<SignInNode> & Pick<SignInNode, "point">): SignInNode => ({
    texts: [],
    ids: [],
    textInput: false,
    secure: false,
    value: "",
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

  // Shows `first`, with what was typed in its fields, until the button is tapped; then each
  // screen of `after` in turn. `land` is what reaches a field from a given typing attempt.
  const device = (
    after: ReadonlyArray<SignInScreen>,
    first = SIGN_IN_SCREEN,
    land: (x: number, text: string, attempt: number) => string = (_x, text) => text,
  ) => {
    const typed: Array<readonly [number, string]> = [];
    const erased: Array<number | undefined> = [];
    const tapped: Array<number> = [];
    const held = new Map<number, string>();
    let shown = 0;
    const filledIn = (screen: SignInScreen): SignInScreen => ({
      ...screen,
      nodes: screen.nodes.map((candidate) => {
        const value = held.get(candidate.point.x) ?? "";
        return { ...candidate, value: candidate.secure ? "•".repeat(value.length) : value };
      }),
    });
    const service: SignInDevice = {
      read: () =>
        Effect.sync(() =>
          tapped.length === 0
            ? filledIn(first)
            : (after[Math.min(shown++, after.length - 1)] ?? null),
        ),
      tap: (point) => Effect.sync(() => void tapped.push(point.x)),
      type: (point, text, erase) =>
        Effect.sync(() => {
          const attempt = typed.filter(([x]) => x === point.x).length;
          typed.push([point.x, text]);
          erased.push(erase);
          const kept = held.get(point.x) ?? "";
          held.set(
            point.x,
            kept.slice(0, Math.max(0, kept.length - (erase ?? 0))) + land(point.x, text, attempt),
          );
          return true;
        }),
      typist: "WebDriverAgent",
      pause: () => Effect.void,
      polls: 3,
      waited: "3 s",
    };
    return { service, typed, erased, tapped };
  };
  const dropSecond = (text: string) => text.slice(0, 1) + text.slice(2);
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

  it.effect("types a field again, erased and more slowly, when characters went missing", () =>
    Effect.gen(function* () {
      const fake = device([screenWith("Signed in")], SIGN_IN_SCREEN, (_x, text, attempt) =>
        attempt === 0 ? dropSecond(text) : text,
      );
      assert.isUndefined(yield* runSignIn(fake.service, plan, false));
      assert.deepStrictEqual(fake.typed, [
        [2, ACCOUNT.username],
        [2, ACCOUNT.username],
        [3, ACCOUNT.password],
        [3, ACCOUNT.password],
      ]);
      assert.deepStrictEqual(fake.erased, [
        undefined,
        ACCOUNT.username.length - 1,
        undefined,
        ACCOUNT.password.length - 1,
      ]);
      assert.deepStrictEqual(fake.tapped, [4]);
    }),
  );

  it.effect("blocks on a typing reason, not the app's, when the text still does not land", () =>
    Effect.gen(function* () {
      const fake = device([screenWith("Wrong username or password")], SIGN_IN_SCREEN, (x, text) =>
        x === 2 ? dropSecond(text) : text,
      );
      const reason = (yield* runSignIn(fake.service, plan, false)) ?? "";
      assert.match(
        reason,
        /^Sign-in failed: the typed username didn't land in the username field id sign-in-username \(WebDriverAgent dropped or changed characters\), even when typed again more slowly; the app showed: "Sign in to Live Fixture", "Username"/,
      );
      assert.notInclude(reason, dropSecond(ACCOUNT.username));
      assert.notInclude(reason, "refused the account");
      assert.deepStrictEqual(fake.typed, [
        [2, ACCOUNT.username],
        [2, ACCOUNT.username],
      ]);
      assert.deepStrictEqual(fake.tapped, []);

      const secure = device([], SIGN_IN_SCREEN, (x, text) => (x === 3 ? dropSecond(text) : text));
      const secureReason = (yield* runSignIn(secure.service, plan, false)) ?? "";
      assert.match(secureReason, /^Sign-in failed: the typed password didn't land/);
      assert.notInclude(secureReason, "•");
      assert.deepStrictEqual(secure.tapped, []);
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

      // Nor into one that stops being secure once the username is in, as a re-render can do.
      const flips = device([], SIGN_IN_SCREEN);
      const read = flips.service.read;
      const service: SignInDevice = {
        ...flips.service,
        read: () =>
          Effect.map(read(), (screen) =>
            screen === null || flips.typed.length === 0
              ? screen
              : { ...screen, nodes: screen.nodes.map((shown) => ({ ...shown, secure: false })) },
          ),
      };
      const reason = (yield* runSignIn(service, plan, false)) ?? "";
      assert.match(
        reason,
        /^Sign-in failed: the password field id sign-in-password is not a secure/,
      );
      assert.notInclude(reason, ACCOUNT.username);
      assert.deepStrictEqual(flips.typed, [[2, ACCOUNT.username]]);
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

  it.effect("taps a sign-in button whose label only writes, such as Submit", () =>
    Effect.gen(function* () {
      const withSubmit = {
        ...SIGN_IN_SCREEN,
        nodes: SIGN_IN_SCREEN.nodes.map((candidate) =>
          candidate.point.x === 4 ? { ...candidate, texts: ["Sign in", "Submit"] } : candidate,
        ),
      };
      const submitted = device([screenWith("Signed in")], withSubmit);
      assert.isUndefined(yield* runSignIn(submitted.service, plan, false));
      assert.lengthOf(submitted.tapped, 1);
    }),
  );
});
