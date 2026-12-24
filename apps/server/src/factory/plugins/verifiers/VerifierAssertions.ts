import type { CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type { MobileScreenMarker } from "@t3tools/contracts/factoryPlugins";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decodePng } from "./web/InkCheck.ts";

export const noCheck = (criterion: CriterionSpec, observedSummary: string) => ({
  verdict: "blocked" as const,
  executed: false,
  expectedSummary: criterion.expectationText,
  observedSummary,
  blockedCause: "no_check_executed" as const,
});

export const validAssertionCount = (count: number) => Number.isSafeInteger(count) && count > 0;

export const missingScreenshot = (criterion: CriterionSpec) => ({
  ...noCheck(criterion, "The requested transition is missing screenshot evidence."),
  blockedCause: "missing_artifact" as const,
});

// Parse the entire assertion. Extracting isolated quoted words can turn a missing
// interaction or a compound condition into an unrelated successful text search.
// `namedScreens` also accepts "the <name> screen" or "the <name> page", for verifiers that can
// tell which screen is in front; the result names that screen.
export function parseVisibleAssertion(text: string, options: { namedScreens?: boolean } = {}) {
  const named = options.namedScreens
    ? "|[\\p{L}\\p{N}][\\p{L}\\p{N}'’-]*(?: [\\p{L}\\p{N}][\\p{L}\\p{N}'’-]*){0,2} (?:screen|page)"
    : "";
  const match = new RegExp(
    `^(?:(?:the )?(page|screen|app|dashboard|widget|home screen|ios screen|cart summary${named}) )?(shows|displays|renders|contains) (?:"([^"\\n]+)"|'([^'\\n]+)')(?: and (?:does not show|must not contain|no longer displays) (?:"([^"\\n]+)"|'([^'\\n]+)'))?(?: with zero (console errors|crashes))?\\.?$`,
    "iu",
  ).exec(text.trim());
  if (!match) return null;
  const present = (match[3] ?? match[4])?.trim();
  const absent = (match[5] ?? match[6])?.trim();
  if (!present || absent === "") return null;
  return {
    present,
    absent,
    health: match[7]?.toLowerCase(),
    substring: match[2]?.toLowerCase() === "contains",
    screen: screenNamed(match[1]),
  };
}

// "The screen", "the app" and "the iOS screen" name no particular screen.
const UNNAMED_SCREEN = /^(?:the|this|ios|android|app|current|same|main app)$/i;
const screenNamed = (subject: string | undefined) => {
  const name = /^(.+) (?:screen|page)$/i.exec(subject ?? "")?.[1]?.trim();
  if (name !== undefined) return UNNAMED_SCREEN.test(name) ? undefined : name.toLowerCase();
  return subject?.toLowerCase() === "dashboard" ? "dashboard" : undefined;
};

export function parseButtonAction(text: string) {
  const match =
    /^After (?:tapping|clicking) (?:"([^"\n]+)"|'([^'\n]+)'), (?:the )?page (?:shows|displays) (?:"([^"\n]+)"|'([^'\n]+)')( and still shows it after reload)?\.?$/i.exec(
      text.trim(),
    );
  const button = (match?.[1] ?? match?.[2])?.trim();
  const present = (match?.[3] ?? match?.[4])?.trim();
  return button && present ? { button, present, reload: !!match?.[5] } : null;
}

// Accessibility trees can split one warning across lines or adjacent nodes. Forbidden text
// counts in any case and through characters that render as nothing.
const asSeen = (text: string) =>
  text
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();

export function containsExcludedText(
  excluded: string,
  visible: string,
  additionalTexts: ReadonlyArray<string> = [],
) {
  const forbidden = asSeen(excluded);
  return [visible, additionalTexts.join(" ")].some((text) => asSeen(text).includes(forbidden));
}

const words = new Intl.Segmenter(undefined, { granularity: "word" });

// Only explicit "contains" checks may match part of a word, e.g. "paid" in "unpaid".
function showsLabel(visible: string, label: string) {
  const startsNumeric = /^\p{Nd}/u.test(label);
  const endsNumeric = /\p{Nd}$/u.test(label);
  const segments = words.segment(visible);
  for (let i = visible.indexOf(label); i >= 0; i = visible.indexOf(label, i + 1)) {
    const end = i + label.length;
    const first = segments.containing(i);
    if (first?.isWordLike && first.index !== i) continue;
    const last = segments.containing(end - 1);
    if (last?.isWordLike && last.index + last.segment.length !== end) continue;
    if (startsNumeric && /\p{Nd}[.,]?$/u.test(visible.slice(Math.max(0, i - 3), i))) continue;
    if (endsNumeric && /^[.,]?\p{Nd}/u.test(visible.slice(end, end + 3))) continue;
    return true;
  }
  return false;
}

/**
 * Records failures, and returns why a label could not be judged either way: it appears only in
 * text whose readability is unknown, or a drawn canvas may show a forbidden label.
 */
export function checkVisibleText(
  assertion: { present: string; absent?: string | undefined; substring?: boolean },
  visible: string,
  failures: Array<string>,
  additionalTexts: ReadonlyArray<string> = [],
  uncertain: {
    readonly unjudged?: string | undefined;
    readonly drawnCanvas?: boolean;
    /** A native screen, where the hidden layer is another view. */
    readonly screen?: boolean;
    readonly coverReason?: (matches: (text: string) => boolean) => string | undefined;
    /** Something on screen whose text the tree may lack, such as a web view; no text is judged absent. */
    readonly unreadSurface?: string | undefined;
  } = {},
): Array<string> {
  const undecided: Array<string> = [];
  const underLayer = (text: string, matches: (label: string) => boolean) =>
    uncertain.coverReason?.(matches) ??
    (uncertain.screen
      ? `"${text}" is on the screen but under another view the verifier cannot see through, so whether a person can read it was not checked.`
      : `"${text}" is on the page over an image or under a layer the verifier cannot see through, so whether a person can read it was not checked.`);
  const shows = (text: string) =>
    assertion.substring ? text.includes(assertion.present) : showsLabel(text, assertion.present);
  if (!shows(visible)) {
    if (uncertain.unjudged !== undefined && shows(uncertain.unjudged))
      undecided.push(underLayer(assertion.present, shows));
    else if (uncertain.unreadSurface !== undefined)
      undecided.push(
        `The screen shows ${uncertain.unreadSurface}, so whether it shows "${assertion.present}" was not checked.`,
      );
    else failures.push(`expected text "${assertion.present}" was not visible`);
  }
  if (assertion.absent) {
    // On a native screen the extra texts are the same views' texts, covered ones included, and
    // covered text is not checked either way.
    const covered =
      uncertain.screen &&
      uncertain.unjudged !== undefined &&
      !containsExcludedText(assertion.absent, visible) &&
      containsExcludedText(assertion.absent, uncertain.unjudged);
    if (!covered && containsExcludedText(assertion.absent, visible, additionalTexts))
      failures.push(`forbidden text "${assertion.absent}" was visible`);
    else if (
      uncertain.unjudged !== undefined &&
      containsExcludedText(assertion.absent, uncertain.unjudged)
    )
      undecided.push(
        underLayer(assertion.absent, (label) => containsExcludedText(assertion.absent!, label)),
      );
    else if (uncertain.unreadSurface !== undefined)
      undecided.push(
        `The screen shows ${uncertain.unreadSurface}, so the absence of "${assertion.absent}" was not checked.`,
      );
    else if (uncertain.drawnCanvas)
      undecided.push(
        `The page draws on a canvas, which the verifier cannot read, so whether it shows "${assertion.absent}" was not checked.`,
      );
  }
  return undecided;
}

/** Why a mobile criterion was not checked when its phrasing is not one the verifier knows. */
export const unsupportedAssertion = (criterion: CriterionSpec, platform: string) =>
  `"${criterion.expectationText}" is not a criterion the ${platform} verifier can check. It checks text on screen: Shows "X", or The <name> screen shows "X", optionally followed by and does not show "Y".`;

const markerSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    texts: { type: "array", items: { type: "string", minLength: 1 } },
    ids: { type: "array", items: { type: "string", minLength: 1 } },
  },
} as const;

const selectorSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    text: { type: "string", minLength: 1 },
    id: { type: "string", minLength: 1 },
  },
} as const;

/** How long a setup step waits for its element to appear, unless the step says. */
export const SETUP_STEP_WAIT_MS = 5_000;
const SETUP_STEP_MAX_WAIT_MS = 60_000;

/** The mobile manifests' config schema for `MobileScreenMarker` and setup step preset fields. */
export const MOBILE_SCREEN_CONFIG_PROPERTIES = {
  readyMarker: markerSchema,
  screens: { type: "object", additionalProperties: markerSchema },
  setupSteps: {
    type: "array",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["tap"],
      properties: {
        tap: selectorSchema,
        maxTries: { type: "integer", minimum: 1, maximum: 5 },
        waitMs: { type: "integer", minimum: 0, maximum: SETUP_STEP_MAX_WAIT_MS },
      },
    },
  },
  signIn: {
    type: "object",
    additionalProperties: false,
    required: ["usernameField", "secureField", "submitButton", "signedIn"],
    properties: {
      usernameField: selectorSchema,
      secureField: selectorSchema,
      submitButton: selectorSchema,
      signedIn: markerSchema,
      failed: markerSchema,
    },
  },
  session: {
    type: "object",
    additionalProperties: false,
    required: ["binding"],
    properties: {
      binding: { type: "string", minLength: 1 },
      launchUrl: { type: "string", minLength: 1 },
      launchEnv: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
      signedIn: markerSchema,
    },
  },
  allowDataChangingTaps: { type: "boolean" },
} as const;

/** How a mobile preset lets the verifier tell which screen is in front. */
export interface MobileJudgingContext {
  readonly screens?: Readonly<Record<string, MobileScreenMarker>> | undefined;
}

/** Whether any of a marker's texts is shown, or any of its ids is on a shown element. */
export const showsMarker = (
  marker: MobileScreenMarker,
  visible: string,
  ids: ReadonlyArray<string>,
) =>
  (marker.texts ?? []).some((text) => showsLabel(visible, text)) ||
  (marker.ids ?? []).some((id) => ids.includes(id));

/** The first few distinct texts on screen, quoted, for a reason a person reads. */
export const topTexts = (texts: ReadonlyArray<string>, limit = 5) => {
  const seen = [...new Set(texts.map((text) => text.replace(/\s+/g, " ").trim()).filter(Boolean))];
  if (seen.length === 0) return "nothing readable";
  const shown = seen
    .slice(0, limit)
    .map((text) => `"${text.length > 60 ? `${text.slice(0, 57)}…` : text}"`);
  return `${shown.join(", ")}${seen.length > limit ? ", …" : ""}`;
};

// Screens that stand in front of every other until a person answers them. English only: in any
// other language the screen is still named by its texts, and the criterion fails or blocks as usual.
const INTERSTITIALS: ReadonlyArray<readonly [string, RegExp]> = [
  ["an update prompt", /\b(?:update (?:now|required|available)|new version|please update)\b/i],
  ["a permission prompt", /\b(?:allow .+ to |don[’']t allow|allow while using)/i],
  [
    "a consent prompt",
    /\b(?:accept (?:all )?cookies|cookie (?:settings|preferences)|we value your privacy)\b/i,
  ],
  ["an onboarding screen", /\b(?:get started|welcome to)\b/i],
];

// A screen, or a control, that asks the person to sign in. English only, like the interstitials.
const SIGN_IN_NAME = /^(?:sign[ -]?in|log[ -]?in|login)(?: to .+)?$/i;

const interstitialKind = (texts: ReadonlyArray<string>) => {
  const all = texts.join(" \n ");
  return INTERSTITIALS.find(([, pattern]) => pattern.test(all))?.[0];
};

/**
 * Why a visible-text criterion cannot be judged on this screen, or undefined when it can: the
 * screen it names is not in front, or an interstitial stands where the expected text should be.
 * Only the screen the criterion is about may pass or fail it.
 */
export const screenGate = (
  assertion: {
    readonly present: string;
    readonly substring?: boolean;
    readonly screen?: string | undefined;
  },
  shown: {
    readonly visible: string;
    readonly texts: ReadonlyArray<string>;
    readonly ids: ReadonlyArray<string>;
    /** A secure (password) field is on screen. */
    readonly secureField?: boolean;
  },
  context: MobileJudgingContext = {},
): string | undefined => {
  const present = assertion.substring
    ? shown.visible.includes(assertion.present)
    : showsLabel(shown.visible, assertion.present);
  const seen = topTexts(shown.texts);
  const kind = present ? undefined : interstitialKind(shown.texts);
  const name = assertion.screen;
  const interstitial =
    kind &&
    `The app showed ${kind} (${seen}), not ${name === undefined ? "the screen under test" : `the ${name} screen`}, so "${assertion.present}" was not checked. A preset setup step can dismiss it, or a launch URL or account can point the app where it does not appear.`;
  if (name !== undefined) {
    const marker = Object.entries(context.screens ?? {}).find(
      ([key]) => key.toLowerCase().replace(/ (?:screen|page)$/, "") === name,
    )?.[1];
    const signInWall =
      !SIGN_IN_NAME.test(name) &&
      (shown.secureField || shown.texts.some((text) => SIGN_IN_NAME.test(text.trim()))) &&
      `A sign-in screen is in the way (${seen}): the ${name} screen was not reached, so "${assertion.present}" was not checked. Describe the sign-in screen in the preset's signIn, or inject a session with its session field, so the verifier signs in first.`;
    if (marker !== undefined) {
      if (!showsMarker(marker, shown.visible, shown.ids))
        return (
          interstitial ||
          signInWall ||
          `The ${name} screen was not reached; the app showed: ${seen}. So the criterion was not checked.`
        );
    } else if (!present)
      return (
        interstitial ||
        signInWall ||
        `The ${name} screen could not be confirmed, and "${assertion.present}" was not visible, so the criterion was not checked; the app showed: ${seen}. Add a "${name}" entry to the preset's screens so the verifier can tell that screen apart.`
      );
  }
  return interstitial || undefined;
};

interface Mark {
  readonly markId: string;
  readonly criterionId?: string;
  readonly reviewId?: string;
}

interface Disposition extends Mark {
  readonly status: "changed" | "unchanged" | "unchecked";
  readonly reason: string;
}

export function validReviewTargets(
  marks: ReadonlyArray<Mark> = [],
  criteria: ReadonlyArray<CriterionSpec>,
) {
  return (
    new Set(marks.map((mark) => mark.markId)).size === marks.length &&
    marks.every((mark) =>
      mark.criterionId === undefined
        ? criteria.length === 1
        : criteria.some((c) => c.criterionId === mark.criterionId),
    )
  );
}

/**
 * A mark checked and found unchanged fails the criterion. A mark that could not be checked
 * (missing proof, an unsupported note) blocks it instead: acceptance still waits, but the owner
 * is not told the build is broken.
 */
export function reviewFailure(
  marks: ReadonlyArray<Mark>,
  results: ReadonlyArray<Disposition>,
): { readonly verdict: "fail" | "blocked"; readonly message: string } | null {
  const byId = new Map(results.map((result) => [result.markId, result]));
  if (
    new Set(marks.map((mark) => mark.markId)).size !== marks.length ||
    byId.size !== results.length ||
    results.length !== marks.length
  ) {
    return {
      verdict: "fail",
      message: "Missing, duplicate or unexpected annotation dispositions.",
    };
  }
  const unresolved = marks.flatMap((mark) => {
    const result = byId.get(mark.markId);
    const wellFormed =
      !!result?.reason.trim() &&
      (mark.criterionId === undefined || mark.criterionId === result.criterionId) &&
      mark.reviewId === result.reviewId;
    if (wellFormed && result?.status === "changed") return [];
    return [
      {
        markId: mark.markId,
        unchecked: wellFormed && result?.status === "unchecked",
        reason: result?.reason.trim() ?? "",
      },
    ];
  });
  if (!unresolved.length) return null;
  const ids = unresolved.map(({ markId }) => markId).join(", ");
  if (unresolved.some(({ unchecked }) => !unchecked))
    return { verdict: "fail", message: `Unresolved review marks: ${ids}.` };
  return {
    verdict: "blocked",
    message: `Review marks ${ids} could not be checked: ${unresolved
      .map(({ reason }) => reason)
      .join(" ")} Review them again on a screenshot of the current build.`,
  };
}

/** A run of rendered text, in CSS pixels from the top left of a full-page screenshot. */
export interface ScreenTextBox {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The rendered label of the button this text belongs to. */
  readonly button?: string | undefined;
}

export interface ScreenText {
  readonly width: number;
  readonly height: number;
  readonly boxes: ReadonlyArray<ScreenTextBox>;
}

export const ScreenTextPayload = Schema.Struct({
  width: Schema.Number,
  height: Schema.Number,
  boxes: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      x: Schema.Number,
      y: Schema.Number,
      width: Schema.Number,
      height: Schema.Number,
      button: Schema.optional(Schema.String),
    }),
  ),
});

/** Screen text a proof records beside the screenshot it describes. */
export const RecordedScreenText = Schema.Struct({
  ...ScreenTextPayload.fields,
  screenshotId: Schema.String,
});

const decodeRecordedScreenText = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ screenText: Schema.optional(RecordedScreenText) })),
);

/** The screen text a proof run recorded for one of its screenshots. */
export const recordedScreenText = (
  proof: Uint8Array,
  screenshotId: string,
): ScreenText | undefined => {
  const screen = Option.getOrUndefined(
    decodeRecordedScreenText(new TextDecoder().decode(proof)),
  )?.screenText;
  return screen?.screenshotId === screenshotId
    ? { width: screen.width, height: screen.height, boxes: screen.boxes }
    : undefined;
};

export interface ScreenFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export const framesOverlap = (frame: ScreenFrame, screen: ScreenFrame) =>
  frame.width > 0 &&
  frame.height > 0 &&
  frame.x < screen.x + screen.width &&
  frame.x + frame.width > screen.x &&
  frame.y < screen.y + screen.height &&
  frame.y + frame.height > screen.y;

/** A native accessibility node in tree order, parents before children (-1 for a root). */
export interface LayeredNode {
  readonly parent: number;
  readonly visible: boolean;
  readonly frame?: ScreenFrame | undefined;
  /** Has text, or draws something such as an image or a spinner. */
  readonly content: boolean;
  readonly spinner: boolean;
  readonly foreign?: boolean | undefined;
  readonly devOverlay: boolean;
  readonly text: string;
}

const overlapSides = (a: ScreenFrame, b: ScreenFrame) =>
  [
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)),
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)),
  ] as const;

const overlapArea = (a: ScreenFrame, b: ScreenFrame) => {
  const [width, height] = overlapSides(a, b);
  return width * height;
};

// Bridges round frames to whole points, so neighbouring views share a one-point seam.
const drawnOver = (over: ScreenFrame, under: ScreenFrame) =>
  overlapSides(over, under).every((side) => side > 1);

// A smaller view lying wholly inside a text's frame, such as a field's show-password icon,
// hides part of it at most.
const insideOf = (over: ScreenFrame, under: ScreenFrame) =>
  over.x >= under.x - 1 &&
  over.y >= under.y - 1 &&
  over.x + over.width <= under.x + under.width + 1 &&
  over.y + over.height <= under.y + under.height + 1 &&
  over.width * over.height < under.width * under.height;

export interface MobileLayer {
  readonly underLayer?: boolean;
  readonly cover?: "loading" | "empty" | "flat";
}

const loadingView = "The screen is covered by a loading view. Wait for it to finish and try again.";

export const mobileCoverReason = (nodes: ReadonlyArray<MobileLayer>) =>
  nodes.some((node) => node.cover === "loading")
    ? loadingView
    : nodes.some((node) => node.cover === "flat")
      ? "The screen is covered where the text should appear. Wait for it to clear and try again."
      : undefined;

// A uniform patch can rule text out. Even a one-step colour difference is inconclusive.
const flatFrame = (
  pixels: NonNullable<ReturnType<typeof decodePng>>,
  screen: ScreenFrame,
  frame: ScreenFrame,
) => {
  const sx = pixels.width / screen.width;
  const sy = pixels.height / screen.height;
  const left = Math.max(0, Math.ceil((frame.x - screen.x) * sx));
  const top = Math.max(0, Math.ceil((frame.y - screen.y) * sy));
  const right = Math.min(pixels.width, Math.floor((frame.x + frame.width - screen.x) * sx));
  const bottom = Math.min(pixels.height, Math.floor((frame.y + frame.height - screen.y) * sy));
  if (right <= left || bottom <= top) return false;
  const [r, g, b] = pixels.rgb(left, top);
  for (let y = top; y < bottom; y++)
    for (let x = left; x < right; x++) {
      const [red, green, blue] = pixels.rgb(x, y);
      if (r !== red || g !== green || b !== blue) return false;
    }
  return true;
};

/** A later empty host can be transparent. Only check pixels when the tree cannot decide. */
export function underLaterLayers(
  nodes: ReadonlyArray<LayeredNode>,
  screen?: ScreenFrame,
  screenshotPng?: Uint8Array,
): ReadonlyMap<number, MobileLayer> {
  const spans = (frame: ScreenFrame) =>
    screen !== undefined && overlapArea(frame, screen) >= 0.9 * screen.width * screen.height;

  const end = nodes.map((_, index) => index);
  const shows = nodes.map((node) => node.visible && node.content);
  for (let index = nodes.length - 1; index >= 0; index--) {
    const parent = nodes[index]!.parent;
    if (parent < 0 || parent >= index) continue;
    end[parent] = Math.max(end[parent]!, end[index]!);
    shows[parent] = shows[parent]! || shows[index]!;
  }
  // Android can hoist the children beside their container. Look through the entire
  // remaining draw order so a busy control on a page with content is not a loading screen.
  const lastContent = nodes.findLastIndex((node) => node.visible && !node.foreign && node.content);
  const lastNonSpinner = nodes.findLastIndex(
    (node) => node.visible && !node.foreign && node.content && !node.spinner,
  );
  const covered = new Map<number, MobileLayer>();
  let pixels: ReturnType<typeof decodePng> | null = null;
  nodes.forEach((node, index) => {
    if (!node.visible || !node.text.trim() || !node.frame) return;
    for (let later = end[index]! + 1; later < nodes.length; later++) {
      const over = nodes[later]!;
      if (
        !over.visible ||
        !over.frame ||
        !drawnOver(over.frame, node.frame) ||
        insideOf(over.frame, node.frame)
      )
        continue;
      const whole = spans(over.frame);
      const contentAfter = lastContent > end[later]!;
      if (over.devOverlay && contentAfter) continue;
      if (whole && !over.foreign && lastContent >= later && lastNonSpinner < later) {
        covered.set(index, { underLayer: true, cover: "loading" });
        return;
      }
      if (shows[later] || (whole && contentAfter)) {
        covered.set(index, { underLayer: true });
        return;
      }
      if (whole && screen) {
        if (!screenshotPng) covered.set(index, { cover: "empty" });
        else {
          if (pixels === null) pixels = decodePng(screenshotPng);
          if (pixels && flatFrame(pixels, screen, node.frame))
            covered.set(index, { underLayer: true, cover: "flat" });
        }
        return;
      }
    }
  });
  return covered;
}

/** One node of a native accessibility tree, with the index of its parent (-1 for a root). */
export interface PlacedText {
  readonly text: string;
  readonly visible: boolean;
  readonly parent: number;
  readonly frame?: ScreenFrame | undefined;
  readonly button?: string | undefined;
}

/**
 * The innermost visible texts with frames, relative to the screen. A container's label often
 * repeats its children's text across its whole frame, so only text without visible text beneath
 * it is placed.
 */
export const innermostScreenText = (
  nodes: ReadonlyArray<PlacedText>,
  screen: ScreenFrame | undefined,
): ScreenText | undefined => {
  if (!screen || screen.width <= 0 || screen.height <= 0) return undefined;
  const containers = new Set<number>();
  nodes.forEach((node) => {
    if (!node.visible || !node.text) return;
    for (let at = node.parent; at >= 0 && !containers.has(at); at = nodes[at]!.parent)
      containers.add(at);
  });
  const boxes: Array<ScreenTextBox> = [];
  nodes.forEach((node, index) => {
    if (containers.has(index) || !node.visible || !node.text || !node.frame) return;
    boxes.push({
      text: node.text,
      x: node.frame.x - screen.x,
      y: node.frame.y - screen.y,
      width: node.frame.width,
      height: node.frame.height,
      ...(node.button ? { button: node.button } : {}),
    });
  });
  return { width: screen.width, height: screen.height, boxes };
};

/** A pin or box as fractions of the screenshot the reviewer marked. */
export interface MarkRegion {
  readonly x: number;
  readonly y: number;
  readonly width?: number;
  readonly height?: number;
}

export interface MarkedPlace {
  readonly region: MarkRegion;
  readonly annotated: ScreenText;
  readonly current: ScreenText;
}

// A pin covers the text under it and a fingertip around it.
const PIN_RADIUS_PX = 16;

// Both revisions are read at the reviewer's place in pixels, so content growing below it
// does not move the region.
function textAt(screen: ScreenText, { region, annotated }: MarkedPlace) {
  const pin = region.width === undefined || region.height === undefined;
  const pad = pin ? PIN_RADIUS_PX : 0;
  const left = region.x * annotated.width - pad;
  const top = region.y * annotated.height - pad;
  const right = region.x * annotated.width + (pin ? pad : region.width! * annotated.width);
  const bottom = region.y * annotated.height + (pin ? pad : region.height! * annotated.height);
  const boxes = screen.boxes.filter(
    (box) =>
      box.x < right && box.x + box.width > left && box.y < bottom && box.y + box.height > top,
  );
  return {
    text: boxes
      .map((box) => box.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim(),
    buttons: boxes.flatMap((box) => (box.button === undefined ? [] : [box.button])),
  };
}

const CHANGE_NOTE =
  /^(?:change|replace|rename) (?:"([^"\n]+)"|'([^'\n]+)') (?:to|with) (?:"([^"\n]+)"|'([^'\n]+)')\.?$/i;

const LABEL_RENAME_NOTE =
  /^(?:rename (?:button|label) to|button label should read) (?:"([^"\n]+)"|'([^'\n]+)')\.?$/i;

/** `siblings`: the other marks on the same screen, whose renames still identify it. */
export function evaluateReviewNote(
  note: string,
  visible: string,
  buttonLabels?: ReadonlyArray<string>,
  generatedLabels?: ReadonlyArray<string>,
  place?: MarkedPlace | string,
  siblings: ReadonlyArray<{ readonly note: string; readonly region?: MarkRegion }> = [],
): Pick<Disposition, "status" | "reason"> {
  const change = CHANGE_NOTE.exec(note.trim());
  const label =
    /^(?:display|show|add|rename (?:button|label) to|button label should read) (?:"([^"\n]+)"|'([^'\n]+)')\.?$/i.exec(
      note.trim(),
    );
  const remove = /^(?:remove|hide) (?:"([^"\n]+)"|'([^'\n]+)')(?: banner| from header)?\.?$/i.exec(
    note.trim(),
  );
  const positive = (change?.[3] ?? change?.[4] ?? label?.[1] ?? label?.[2])?.trim();
  const negative = (change?.[1] ?? change?.[2] ?? remove?.[1] ?? remove?.[2])?.trim();
  if (!visible.trim() || (!positive && !negative) || positive === "" || negative === "") {
    return {
      status: "unchecked",
      reason: "This mark requires a supported text change or manual review.",
    };
  }
  if (positive && /^(?:rename button to|button label should read) /i.test(note.trim())) {
    if (!buttonLabels)
      return { status: "unchecked", reason: "No rendered button labels were captured." };
    if (!buttonLabels.includes(positive))
      return { status: "unchanged", reason: `Expected button "${positive}" was not visible.` };
  }
  if (positive && !showsLabel(visible, positive))
    return { status: "unchanged", reason: `Expected label "${positive}" was not visible.` };
  // Only a longer replacement can contain the old label as part of the requested change.
  const remaining =
    negative && positive && positive !== negative && asSeen(positive).includes(asSeen(negative))
      ? visible.replaceAll(positive, " ")
      : visible;
  if (negative && containsExcludedText(negative, remaining, generatedLabels))
    return { status: "unchanged", reason: `Old label "${negative}" remains visible.` };
  // The page as a whole now reads as asked. Only a comparison with the reviewed revision at the
  // marked place shows that this revision made the change.
  if (place === undefined || typeof place === "string")
    return {
      status: "unchecked",
      reason:
        place ??
        "The reviewed screenshot's page text was not available, so this revision cannot be compared with it.",
    };
  const before = textAt(place.annotated, place);
  const after = textAt(place.current, place);
  if (negative && !containsExcludedText(negative, before.text))
    return {
      status: "unchecked",
      reason: `"${negative}" was not shown at the marked place in the reviewed screenshot.`,
    };
  // An absence proves nothing on another screen, a blank one, or an unsettled launch. Some other
  // text from the reviewed screen must still show, as it was or as a sibling mark renamed it.
  // Clocks and counters appear on every screen, so an anchor needs three letters.
  if (!positive && negative) {
    const shown = new Set(place.current.boxes.map((box) => asSeen(box.text).trim()));
    // A label rename names no old text: it is what the reviewed screen showed at that mark.
    const renamed = new Map(
      siblings.flatMap(({ note: sibling, region }) => {
        const pair = CHANGE_NOTE.exec(sibling.trim());
        const relabel = pair ? null : LABEL_RENAME_NOTE.exec(sibling.trim());
        const from = pair
          ? (pair[1] ?? pair[2])?.trim()
          : relabel && region
            ? textAt(place.annotated, { ...place, region }).text
            : undefined;
        const to = (pair?.[3] ?? pair?.[4] ?? relabel?.[1] ?? relabel?.[2])?.trim();
        return from && to ? [[asSeen(from).trim(), asSeen(to).trim()] as const] : [];
      }),
    );
    const anchored = place.annotated.boxes.some((box) => {
      const text = asSeen(box.text).trim();
      const now = renamed.get(text);
      return (
        /\p{L}.*\p{L}.*\p{L}/u.test(text) &&
        !text.includes(asSeen(negative)) &&
        (shown.has(text) || (now !== undefined && shown.has(now)))
      );
    });
    if (!anchored)
      return {
        status: "unchecked",
        reason: `Nothing else from the reviewed screen is visible, so "${negative}" may be missing only because another screen is showing.`,
      };
  }
  if (positive) {
    const button = /^(?:rename button to|button label should read) /i.test(note.trim());
    const shown = (at: typeof before) =>
      button ? at.buttons.includes(positive) : showsLabel(at.text, positive);
    if (!shown(after))
      return {
        status: "unchanged",
        reason: `${button ? "No button reads" : "The page does not show"} "${positive}" at the marked place.`,
      };
    if (shown(before))
      return {
        status: "unchanged",
        reason: `"${positive}" was already shown at the marked place in the reviewed screenshot.`,
      };
  }
  return {
    status: "changed",
    reason: positive
      ? `At the marked place the page now shows "${positive}"${negative ? ` instead of "${negative}"` : ""}, which the reviewed screenshot did not.`
      : `"${negative}" was shown at the marked place in the reviewed screenshot and is no longer visible.`,
  };
}
