import type {
  AndroidVerifierPresetConfig,
  IosVerifierPresetConfig,
  MobileElementSelector,
  MobileScreenMarker,
  MobileSignIn,
} from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";

import { showsMarker, topTexts } from "./VerifierAssertions.ts";

/** The secrets a mobile project may bind for a test account or a session token. */
export const MOBILE_SIGN_IN_SECRET_NAMES = [
  "SIGN_IN_USERNAME",
  "SIGN_IN_PASSWORD",
  "SESSION_TOKEN",
] as const;

export interface MobileCredentials {
  readonly username: string;
  readonly password: string;
}

type MobilePreset = IosVerifierPresetConfig | AndroidVerifierPresetConfig;

// Taps that commonly change data or account state. A verification only reads. Whole words only,
// so "Saved items" is not "save". The sign-in block's own submit button may write, never destroy.
const DESTROYS =
  /\b(delete|remove|purchase|buy|pay|checkout|confirm\s+order|place\s+order|unsubscribe|sign\s+out|log\s+out|logout|signout)\b/i;
const WRITES = /\b(save|submit|send|post|update|publish|archive|add\s+to\s+cart|mark\s+as)\b/i;

const words = (text: string) =>
  text
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/[-_.:/]+/g, " ")
    .trim();

/** The word that makes a tap target look like it changes data, or undefined. */
const dataChangingWord = (text: string | undefined, signInSubmit = false) => {
  if (text === undefined) return undefined;
  const spaced = words(text);
  const match = DESTROYS.exec(spaced) ?? (signInSubmit ? null : WRITES.exec(spaced));
  return match?.[1]?.toLowerCase().replace(/\s+/g, " ");
};

const describeSelector = (selector: MobileElementSelector) =>
  [
    ...(selector.text !== undefined ? [`"${selector.text}"`] : []),
    ...(selector.id !== undefined ? [`id ${selector.id}`] : []),
  ].join(" or ") || "an element with no text or id";

const describeMarker = (marker: MobileScreenMarker) =>
  [
    ...(marker.texts ?? []).map((text) => `"${text}"`),
    ...(marker.ids ?? []).map((id) => `id ${id}`),
  ].join(" or ");

const ALLOW_HINT =
  "A verification must only read: point it at elements that change nothing, or set allowDataChangingTaps when the account and backend are for testing only.";

/** Why a tap on this element is refused, or undefined when it is allowed. */
export const refusedTap = (
  what: string,
  label: string | undefined,
  allowed: boolean,
  signInSubmit = false,
) => {
  const word = allowed ? undefined : dataChangingWord(label, signInSubmit);
  return word === undefined
    ? undefined
    : `${what} was not tapped: its label "${label}" looks like it changes data ("${word}"). ${ALLOW_HINT}`;
};

/** Why the preset's setup steps or sign-in may change data, or undefined when they look read-only. */
export const refuseDataChangingPreset = (preset: MobilePreset) => {
  if (preset.allowDataChangingTaps === true) return undefined;
  const targets: Array<readonly [string, MobileElementSelector, boolean?]> = [
    ...(preset.setupSteps ?? []).map(
      (step) => [`The setup step that taps ${describeSelector(step.tap)}`, step.tap] as const,
    ),
    ...(preset.signIn
      ? ([
          ["The sign-in username field", preset.signIn.usernameField],
          ["The sign-in password field", preset.signIn.secureField],
          ["The sign-in submit button", preset.signIn.submitButton, true],
        ] as const)
      : []),
  ];
  for (const [what, selector, signInSubmit] of targets) {
    const word =
      dataChangingWord(selector.text, signInSubmit) ?? dataChangingWord(selector.id, signInSubmit);
    if (word !== undefined)
      return `${what} looks like it changes data ("${word}"), so nothing was run or checked. ${ALLOW_HINT}`;
  }
  return undefined;
};

export interface MobileSignInPlan {
  readonly signIn?: { readonly screen: MobileSignIn; readonly credentials: MobileCredentials };
  /** The session token's sign: on screen once the injected session took. */
  readonly sessionSignedIn?: MobileScreenMarker;
  /** The preset's launch URL, or the session's with the token in it. */
  readonly launchUrl: string | undefined;
  /** The session token by the name the preset gives it, for the launch. */
  readonly launchEnv: Readonly<Record<string, string>>;
  /** Every secret value the run uses, for scrubbing what is stored. */
  readonly secretValues: ReadonlyArray<string>;
  /** The preset's own ids, labels and app id: redaction leaves them whole. */
  readonly presetTexts: ReadonlyArray<string>;
  /** Secrets too short to tell apart from ordinary text, for a person to replace. */
  readonly warnings: ReadonlyArray<string>;
}

// A secret shorter than this also turns up in ordinary words, so redaction hides more than it.
const MIN_SECRET_LENGTH = 6;

const markerTexts = (marker: MobileScreenMarker | undefined) => [
  ...(marker?.texts ?? []),
  ...(marker?.ids ?? []),
];
const selectorTexts = (selector: MobileElementSelector) => [
  ...(selector.text !== undefined ? [selector.text] : []),
  ...(selector.id !== undefined ? [selector.id] : []),
];

/** Text a reason may take from the preset: never a secret, since the preset is not one. */
const presetTexts = (preset: MobilePreset) => [
  ...new Set([
    "bundleId" in preset ? preset.bundleId : preset.packageName,
    ...markerTexts(preset.readyMarker),
    ...Object.values(preset.screens ?? {}).flatMap(markerTexts),
    ...(preset.setupSteps ?? []).flatMap((step) => selectorTexts(step.tap)),
    ...(preset.signIn
      ? [
          ...selectorTexts(preset.signIn.usernameField),
          ...selectorTexts(preset.signIn.secureField),
          ...selectorTexts(preset.signIn.submitButton),
          ...markerTexts(preset.signIn.signedIn),
          ...markerTexts(preset.signIn.failed),
        ]
      : []),
    ...markerTexts(preset.session?.signedIn),
  ]),
];

/**
 * Resolves the preset's sign-in and session from bound secrets. `provided` is an account an
 * account provider returned; it takes the place of the one `login` names.
 */
export const resolveMobileSignIn = (
  preset: MobilePreset,
  secrets: Readonly<Record<string, string>> | undefined,
  provided?: MobileCredentials,
): { readonly plan: MobileSignInPlan } | { readonly refusal: string } => {
  const { login, signIn, session } = preset;
  if (login.mode === "custom")
    return {
      refusal:
        'A custom login script does not run on mobile, so the app was not signed in and nothing was checked. Describe the sign-in screen in "signIn", or inject a session with "session".',
    };
  const secretValues: Array<string> = [];
  let credentials = provided;
  if (credentials === undefined && login.mode === "credentials") {
    const username = secrets?.[login.usernameSecretName];
    const secure = secrets?.[login.passwordSecretName];
    if (username === undefined || secure === undefined)
      return {
        refusal: `The test account's bound secrets ${login.usernameSecretName} and ${login.passwordSecretName} were not both set, so the app was not signed in and nothing was checked.`,
      };
    credentials = { username, password: secure };
  }
  if (login.mode === "credentials" && signIn === undefined)
    return {
      refusal:
        'The preset names a test account in "login" but does not describe the sign-in screen in "signIn", so the app was not signed in and nothing was checked.',
    };
  if (signIn !== undefined && credentials === undefined)
    return {
      refusal:
        'The preset describes a sign-in screen but names no test account: set "login" to credentials with bound secrets, so the app was not signed in and nothing was checked.',
    };
  if (credentials !== undefined) secretValues.push(credentials.username, credentials.password);
  const warnings: Array<string> = [];
  const checkLength = (name: string, value: string) => {
    if (Array.from(value).length < MIN_SECRET_LENGTH)
      warnings.push(
        `${name} is shorter than ${MIN_SECRET_LENGTH} characters, so it also matches ordinary text and redaction may hide parts of a reason that are not the secret. Use a longer value for the test account.`,
      );
  };
  if (credentials !== undefined) {
    const fromSecrets = provided === undefined && login.mode === "credentials";
    checkLength(
      fromSecrets
        ? `The bound secret ${login.usernameSecretName}`
        : "The account provider's username",
      credentials.username,
    );
    checkLength(
      fromSecrets
        ? `The bound secret ${login.passwordSecretName}`
        : "The account provider's password",
      credentials.password,
    );
  }

  let launchUrl = preset.launchUrl;
  const launchEnv: Record<string, string> = {};
  if (session !== undefined) {
    const token = secrets?.[session.binding];
    if (token === undefined)
      return {
        refusal: `The session token's bound secret ${session.binding} was not set, so the app was not signed in and nothing was checked.`,
      };
    if (session.launchUrl === undefined && session.launchEnv === undefined)
      return {
        refusal:
          'The preset\'s "session" names neither a launchUrl nor a launchEnv to carry the token, so the app was not signed in and nothing was checked.',
      };
    if (session.launchUrl !== undefined) {
      if (!session.launchUrl.includes("{token}"))
        return {
          refusal:
            'The session\'s launchUrl has no "{token}" for the token, so the app was not signed in and nothing was checked.',
        };
      launchUrl = session.launchUrl.replaceAll("{token}", encodeURIComponent(token));
    }
    if (session.launchEnv !== undefined) launchEnv[session.launchEnv] = token;
    secretValues.push(token);
    checkLength(`The bound secret ${session.binding}`, token);
  }
  return {
    plan: {
      ...(signIn !== undefined && credentials !== undefined
        ? { signIn: { screen: signIn, credentials } }
        : {}),
      ...(session?.signedIn !== undefined ? { sessionSignedIn: session.signedIn } : {}),
      launchUrl,
      launchEnv,
      // A command line quotes each value for the shell, and a link encodes it: both forms go too.
      secretValues: [
        ...new Set(
          secretValues.flatMap((value) => [
            value,
            encodeURIComponent(value),
            value.replaceAll("'", "'\\''"),
          ]),
        ),
      ],
      presetTexts: presetTexts(preset),
      warnings,
    },
  };
};

const REDACTED = "[redacted]";
// Shorter values match too much ordinary text to be told apart from a secret.
const MIN_SCRUBBED_LENGTH = 3;

/**
 * The text with every secret value replaced. A secret inside one of the `kept` texts is left, so
 * a preset id such as "email-input" stays readable when the password is "input". A kept text that
 * is itself a secret keeps nothing, because the screen may show the secret.
 */
export const scrubSecrets = (
  text: string,
  values: ReadonlyArray<string>,
  kept: ReadonlyArray<string> = [],
) => {
  const secrets = values.filter((value) => value.length >= MIN_SCRUBBED_LENGTH);
  if (secrets.length === 0) return text;
  const covers: Array<readonly [number, number]> = [];
  for (const cover of kept)
    if (cover !== "" && !values.includes(cover))
      for (let at = text.indexOf(cover); at !== -1; at = text.indexOf(cover, at + 1))
        covers.push([at, at + cover.length]);
  const hidden = new Array<boolean>(text.length).fill(false);
  for (const secret of secrets)
    for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
      const end = at + secret.length;
      if (!covers.some(([start, stop]) => start <= at && end <= stop)) hidden.fill(true, at, end);
    }
  let scrubbed = "";
  for (let index = 0; index < text.length; index++)
    if (!hidden[index]) scrubbed += text[index];
    else if (index === 0 || !hidden[index - 1]) scrubbed += REDACTED;
  return scrubbed;
};

/** A copy with every string scrubbed of the secret values; binary data is kept as it is. */
export const scrubDeep = <T>(
  value: T,
  values: ReadonlyArray<string>,
  kept: ReadonlyArray<string> = [],
): T => {
  if (values.length === 0) return value;
  const walk = (item: unknown): unknown =>
    typeof item === "string"
      ? scrubSecrets(item, values, kept)
      : item instanceof Uint8Array || item === null || typeof item !== "object"
        ? item
        : Array.isArray(item)
          ? item.map(walk)
          : Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]));
  return walk(value) as T;
};

/** A reason scrubbed for the plan, saying why when a short secret hid part of it. */
export const scrubReason = (plan: MobileSignInPlan, text: string) => {
  const scrubbed = scrubSecrets(text, plan.secretValues, plan.presetTexts);
  return scrubbed === text || plan.warnings.length === 0
    ? scrubbed
    : `${scrubbed} ${plan.warnings.join(" ")}`;
};

/** A secure field's value, as stored: never what was typed. */
export const REDACTED_FIELD_VALUE = REDACTED;

/** One element of a screen, as sign-in reads it. */
export interface SignInNode {
  /** Every text the element shows: label, value, placeholder or content description. */
  readonly texts: ReadonlyArray<string>;
  readonly ids: ReadonlyArray<string>;
  readonly textInput: boolean;
  readonly secure: boolean;
  /** What a field holds, masked for a secure one: read only to check typing, never stored. */
  readonly value: string;
  readonly point: { readonly x: number; readonly y: number };
}

/** The shown, uncovered elements of the screen in front. */
export interface SignInScreen {
  readonly nodes: ReadonlyArray<SignInNode>;
  /** What a person reads, for reasons. */
  readonly texts: ReadonlyArray<string>;
}

/** How sign-in reads and drives one platform's device. */
export interface SignInDevice {
  /** Null when the screen could not be read. */
  readonly read: () => Effect.Effect<SignInScreen | null>;
  readonly tap: (point: SignInNode["point"]) => Effect.Effect<void>;
  /**
   * Focuses the field and types into it; false when the device refused. Never reports the text.
   * `erase` is set on a retry: delete that many characters first, and type more slowly.
   */
  readonly type: (
    point: SignInNode["point"],
    text: string,
    erase?: number,
  ) => Effect.Effect<boolean>;
  /** What types, for a reason when characters go missing. */
  readonly typist: string;
  readonly pause: () => Effect.Effect<void>;
  /** How many reads the wait for the signed-in marker may take. */
  readonly polls: number;
  readonly waited: string;
}

const matches = (node: SignInNode, selector: MobileElementSelector) =>
  (selector.id !== undefined && node.ids.includes(selector.id)) ||
  (selector.text !== undefined && node.texts.some((text) => text.trim() === selector.text));

const shows = (screen: SignInScreen, marker: MobileScreenMarker) =>
  showsMarker(
    marker,
    screen.nodes.flatMap((node) => node.texts).join(" "),
    screen.nodes.flatMap((node) => node.ids),
  );

const failure = (detail: string, screen: SignInScreen | null) =>
  `Sign-in failed: ${detail}; the app showed: ${screen === null ? "nothing readable" : topTexts(screen.texts)}. So nothing was checked.`;

/**
 * Waits for the signed-in marker, or the failure marker. Returns why sign-in failed, or undefined
 * once the marker is on screen.
 */
export const awaitSignedIn = Effect.fn("MobileSignIn.awaitSignedIn")(function* (
  device: SignInDevice,
  signedIn: MobileScreenMarker,
  failed?: MobileScreenMarker,
) {
  let screen: SignInScreen | null = null;
  for (let poll = 0; poll < device.polls; poll++) {
    if (poll > 0) yield* device.pause();
    screen = yield* device.read();
    if (screen === null) continue;
    if (shows(screen, signedIn)) return undefined;
    if (failed !== undefined && shows(screen, failed))
      return failure(`the app refused the account (${describeMarker(failed)})`, screen);
  }
  return failure(
    `the signed-in marker ${describeMarker(signedIn)} did not appear within ${device.waited}`,
    screen,
  );
});

const MASK = /[\u2022\u25CF]/gu;
const length = (text: string) => Array.from(text).length;

/** Whether the field holds what was typed; a secure field only by how many characters it has. */
const holds = (field: SignInNode, text: string) => {
  if (!field.secure) return field.value === text;
  // A platform may show the last character for a moment before masking it.
  return (
    length(field.value) === length(text) &&
    (field.value.match(MASK)?.length ?? 0) >= length(text) - 1
  );
};

/**
 * Types into a field and reads it back, typing again once, more slowly, when characters went
 * missing. Returns the screen after typing, or why the text did not land.
 */
const typeChecked = Effect.fn("MobileSignIn.typeChecked")(function* (
  device: SignInDevice,
  config: MobileSignIn,
  field: "username" | "password",
  before: SignInScreen,
  text: string,
) {
  const selector = field === "username" ? config.usernameField : config.secureField;
  const named = `the ${field} field ${describeSelector(selector)}`;
  let screen = before;
  // What did land in a field is most of a secret: no reason from here names what fields hold.
  const unfilled = (shown: SignInScreen | null) => {
    if (shown === null) return null;
    const held = new Set(shown.nodes.flatMap((node) => (node.textInput ? [node.value] : [])));
    return { ...shown, texts: shown.texts.filter((text) => !held.has(text)) };
  };
  for (let attempt = 0; ; attempt++) {
    const target = screen.nodes.find((node) => matches(node, selector));
    if (target === undefined)
      return {
        failed: failure(
          `${named} was not on screen after typing, so what it holds was not checked`,
          unfilled(screen),
        ),
      };
    if (field === "password" && !(target.secure && target.textInput))
      return {
        failed: failure(
          `${named} is not a secure field, so the password was not typed: a screenshot would show it`,
          unfilled(screen),
        ),
      };
    if (attempt > 0 && holds(target, text)) return { screen };
    if (attempt === 2)
      return {
        failed: failure(
          `the typed ${field} didn't land in ${named} (${device.typist} dropped or changed characters), even when typed again more slowly`,
          unfilled(screen),
        ),
      };
    const erase = attempt === 0 ? undefined : length(target.value);
    if (!(yield* device.type(target.point, text, erase)))
      return { failed: failure(`the ${field} could not be typed`, unfilled(screen)) };
    const read = yield* device.read();
    if (read === null)
      return {
        failed: failure(
          `the screen could not be read after typing, so what ${named} holds was not checked`,
          null,
        ),
      };
    screen = read;
    // Closing the keyboard with its return key can submit the form.
    if (shows(screen, config.signedIn)) return { screen };
  }
});

/**
 * Signs in on the app's sign-in screen. Returns why it failed, or undefined once the signed-in
 * marker is on screen. The password goes only into a secure field.
 */
export const runSignIn = Effect.fn("MobileSignIn.runSignIn")(function* (
  device: SignInDevice,
  signIn: NonNullable<MobileSignInPlan["signIn"]>,
  allowDataChangingTaps: boolean,
) {
  const { screen: config, credentials } = signIn;
  const first = yield* device.read();
  if (first !== null && shows(first, config.signedIn)) return undefined;
  const find = (screen: SignInScreen | null, selector: MobileElementSelector) =>
    screen?.nodes.find((node) => matches(node, selector));
  const username = find(first, config.usernameField);
  const secure = find(first, config.secureField);
  const missing = [
    ...(username?.textInput
      ? []
      : [`the username field ${describeSelector(config.usernameField)}`]),
    ...(secure ? [] : [`the password field ${describeSelector(config.secureField)}`]),
    ...(find(first, config.submitButton)
      ? []
      : [`the button ${describeSelector(config.submitButton)}`]),
  ];
  if (missing.length > 0) return failure(`${missing.join(", ")} was not on screen`, first);
  if (!secure!.secure)
    return failure(
      `the password field ${describeSelector(config.secureField)} is not a secure field, so the password was not typed: a screenshot would show it`,
      first,
    );
  const named = yield* typeChecked(device, config, "username", first!, credentials.username);
  if ("failed" in named) return named.failed;
  if (shows(named.screen, config.signedIn)) return undefined;
  const typed = yield* typeChecked(device, config, "password", named.screen, credentials.password);
  if ("failed" in typed) return typed.failed;
  const filled = typed.screen;
  if (shows(filled, config.signedIn)) return undefined;
  const submit = find(filled, config.submitButton);
  if (submit === undefined)
    return failure(
      `the button ${describeSelector(config.submitButton)} was covered after typing`,
      filled,
    );
  const refused = refusedTap(
    `The sign-in button ${describeSelector(config.submitButton)}`,
    submit.texts.find((text) => dataChangingWord(text, true) !== undefined),
    allowDataChangingTaps,
    true,
  );
  if (refused !== undefined) return failure(refused, filled);
  yield* device.tap(submit.point);
  return yield* awaitSignedIn(device, config.signedIn, config.failed);
});
