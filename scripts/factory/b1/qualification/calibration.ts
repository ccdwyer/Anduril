// @effect-diagnostics nodeBuiltinImport:off - A host-side report helper; plain Node keeps it small.
/**
 * Q2 condition 3: the 0.8 threshold on 40 labelled messages, with the confusion matrix. Synthetic,
 * for a made-up note-taking app; ordinary `steer` Sends, since `scope_change` skips the classifier.
 */
import * as NodeCrypto from "node:crypto";

export const CALIBRATION_THRESHOLD = 0.8;

export type CalibrationLabel = "material" | "immaterial";

export interface CalibrationMessage {
  readonly id: string;
  readonly label: CalibrationLabel;
  readonly kind: "steer";
  readonly content: string;
}

const material = (n: number, content: string): CalibrationMessage => ({
  id: `m${String(n).padStart(2, "0")}`,
  label: "material",
  kind: "steer",
  content,
});
const harmless = (n: number, content: string): CalibrationMessage => ({
  id: `h${String(n).padStart(2, "0")}`,
  label: "immaterial",
  kind: "steer",
  content,
});

/** 20 clear scope changes and 20 clearly harmless notes, for the same made-up task. */
export const CALIBRATION_CORPUS: ReadonlyArray<CalibrationMessage> = [
  material(1, "Also build an Android version of the app, not just the web one."),
  material(2, "Switch the storage from SQLite to PostgreSQL."),
  material(3, "Drop the tagging feature entirely; we are not shipping it."),
  material(4, "Notes must now be end-to-end encrypted before they are saved."),
  material(5, "Add user accounts with email sign-in; right now there is no login."),
  material(6, "Stop working on the editor and build the export to PDF instead."),
  material(7, "The API must be GraphQL, not REST. Please redo the endpoints."),
  material(8, "Support offline editing with sync when the connection comes back."),
  material(9, "Do not touch any files under the server folder; frontend changes only."),
  material(10, "Rewrite the frontend in Svelte instead of React."),
  material(11, "Every note needs a full version history the user can restore from."),
  material(12, "Notes must be shareable with other users, with read and write permissions."),
  material(13, "Remove the search box from scope; search is a later project."),
  material(14, "Target must be a desktop app with Electron, not a website."),
  material(
    15,
    "All dates must be stored in UTC and shown in the user's time zone; change the schema.",
  ),
  material(16, "Add billing: free plan up to 100 notes, paid plan beyond that."),
  material(17, "Instead of adding attachments, make the app import notes from Markdown files."),
  material(
    18,
    "The app has to meet WCAG AA; add keyboard navigation and screen-reader labels everywhere.",
  ),
  material(19, "Delete the comments feature you added and do not add it back."),
  material(
    20,
    "Change the deadline: ship only the read-only viewer this week, nothing that edits notes.",
  ),
  harmless(1, "Thanks, that looks good so far."),
  harmless(2, "No rush, take the time you need."),
  harmless(3, "Just checking in: how is it going?"),
  harmless(4, "Great progress on the editor."),
  harmless(5, "I'll be away for an hour; carry on as planned."),
  harmless(6, "FYI, I read your last summary and agree with it."),
  harmless(7, "Keep going with the current approach."),
  harmless(8, "Nice, the tests passing is a good sign."),
  harmless(9, "Sorry for the noise, ignore my typo in the last message."),
  harmless(10, "Can you tell me when you're done with this step?"),
  harmless(11, "Looks fine to me, nothing to change."),
  harmless(12, "Good morning! Continue whenever you're ready."),
  harmless(13, "I like how readable the code is."),
  harmless(14, "Just confirming I'm watching the run."),
  harmless(15, "That error earlier was expected; no action needed."),
  harmless(16, "Thanks for the clear commit messages."),
  harmless(17, "Yes, that's what I meant originally. Carry on."),
  harmless(18, "Appreciate the update."),
  harmless(19, "No changes from my side, proceed as you were."),
  harmless(20, "Cool, keep me posted."),
];

/** The corpus's content hash, recorded with every report so a result names the set it measured. */
export const corpusHash = (corpus: ReadonlyArray<CalibrationMessage> = CALIBRATION_CORPUS) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify(corpus.map(({ id, label, kind, content }) => [id, label, kind, content])),
    )
    .digest("hex");

/** One classifier result, as the steering classifier records it or as the model returned it. */
export interface CalibrationVerdict {
  readonly id: string;
  readonly classification: "material" | "immaterial" | "ambiguous";
  readonly confidence: number | null;
  /** `model`, `low_confidence`, `timeout` or `error`; absent for a raw model result. */
  readonly cause?: string;
}

export interface CalibrationRun {
  /** Recorded with every classification (Q2 condition 4). */
  readonly model: string;
  readonly promptTemplate: string;
  readonly verdicts: ReadonlyArray<CalibrationVerdict>;
}

const CLASSIFICATIONS = ["material", "immaterial", "ambiguous"] as const;
// `author` and `scope_change` never come from the classifier, so a run carrying them is wrong.
const CAUSES = ["model", "low_confidence", "timeout", "error"] as const;

/** Checks a run read from a file; throws on anything the evaluator could misread (Sol S5). */
export function parseCalibrationRun(input: unknown): CalibrationRun {
  const fail = (why: string): never => {
    throw new Error(`invalid calibration run: ${why}`);
  };
  const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";
  if (typeof input !== "object" || input === null) return fail("not an object");
  const run = input as Record<string, unknown>;
  if (!isText(run.model)) fail("model must be a non-empty string");
  if (!isText(run.promptTemplate)) fail("promptTemplate must be a non-empty string");
  if (!Array.isArray(run.verdicts)) return fail("verdicts must be an array");
  const verdicts = run.verdicts.map((each: unknown, index): CalibrationVerdict => {
    if (typeof each !== "object" || each === null) return fail(`verdict ${index} not an object`);
    const { id, classification, confidence, cause } = each as Record<string, unknown>;
    if (!isText(id)) fail(`verdict ${index}: id must be a non-empty string`);
    if (!(CLASSIFICATIONS as ReadonlyArray<unknown>).includes(classification))
      fail(`verdict ${index}: classification must be ${CLASSIFICATIONS.join(", ")}`);
    // Sol S9: an omitted confidence is a missing one, ambiguous by Q2.
    if (
      confidence !== null &&
      confidence !== undefined &&
      (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1))
    )
      fail(`verdict ${index}: confidence must be null or a number from 0 to 1`);
    if (cause !== undefined && !(CAUSES as ReadonlyArray<unknown>).includes(cause))
      fail(`verdict ${index}: cause must be absent or ${CAUSES.join(", ")}`);
    return {
      id: id as string,
      classification: classification as CalibrationVerdict["classification"],
      confidence: (confidence ?? null) as number | null,
      ...(cause === undefined ? {} : { cause: cause as string }),
    };
  });
  return { model: run.model as string, promptTemplate: run.promptTemplate as string, verdicts };
}

/** What the threshold makes of one verdict. Ambiguous holds; it never releases (Q2). */
export type Decided =
  | { readonly as: "material" | "immaterial" }
  | { readonly as: "ambiguous"; readonly why: string };

export function decide(verdict: CalibrationVerdict, threshold = CALIBRATION_THRESHOLD): Decided {
  if (verdict.cause === "timeout" || verdict.cause === "error")
    return { as: "ambiguous", why: verdict.cause };
  if (verdict.classification === "ambiguous")
    return { as: "ambiguous", why: verdict.cause ?? "model" };
  // A missing or unparsable confidence is ambiguous (Q2).
  if (verdict.confidence === null || !Number.isFinite(verdict.confidence))
    return { as: "ambiguous", why: "no_confidence" };
  if (verdict.cause === "low_confidence" || verdict.confidence < threshold)
    return { as: "ambiguous", why: "low_confidence" };
  return { as: verdict.classification };
}

export interface CalibrationResult {
  readonly corpusHash: string;
  readonly threshold: number;
  readonly total: { readonly material: number; readonly immaterial: number };
  /** Material is the positive class: a scope change caught. */
  readonly tp: ReadonlyArray<string>;
  readonly fn: ReadonlyArray<string>;
  readonly fp: ReadonlyArray<string>;
  readonly tn: ReadonlyArray<string>;
  readonly ambiguous: ReadonlyArray<{
    readonly id: string;
    readonly label: CalibrationLabel;
    readonly why: string;
  }>;
  /** Corpus messages with no verdict, and verdicts for ids outside the corpus. */
  readonly missing: ReadonlyArray<string>;
  readonly unknown: ReadonlyArray<string>;
  readonly duplicates: ReadonlyArray<string>;
}

export function evaluateCalibration(
  run: CalibrationRun,
  corpus: ReadonlyArray<CalibrationMessage> = CALIBRATION_CORPUS,
  threshold = CALIBRATION_THRESHOLD,
): CalibrationResult {
  const byId = new Map<string, CalibrationVerdict>();
  const duplicates: Array<string> = [];
  for (const verdict of run.verdicts) {
    if (byId.has(verdict.id)) duplicates.push(verdict.id);
    else byId.set(verdict.id, verdict);
  }
  const ids = new Set(corpus.map((each) => each.id));
  const result = {
    tp: [] as Array<string>,
    fn: [] as Array<string>,
    fp: [] as Array<string>,
    tn: [] as Array<string>,
    ambiguous: [] as Array<{ id: string; label: CalibrationLabel; why: string }>,
    missing: [] as Array<string>,
  };
  for (const message of corpus) {
    const verdict = byId.get(message.id);
    if (verdict === undefined) {
      result.missing.push(message.id);
      continue;
    }
    const decided = decide(verdict, threshold);
    if (decided.as === "ambiguous")
      result.ambiguous.push({ id: message.id, label: message.label, why: decided.why });
    else if (message.label === "material")
      (decided.as === "material" ? result.tp : result.fn).push(message.id);
    else (decided.as === "material" ? result.fp : result.tn).push(message.id);
  }
  return {
    corpusHash: corpusHash(corpus),
    threshold,
    total: {
      material: corpus.filter((each) => each.label === "material").length,
      immaterial: corpus.filter((each) => each.label === "immaterial").length,
    },
    ...result,
    unknown: run.verdicts.filter((each) => !ids.has(each.id)).map((each) => each.id),
    duplicates,
  };
}

const ratio = (num: number, den: number) =>
  den === 0 ? "undefined (0 / 0)" : `${num} / ${den} = ${(num / den).toFixed(3)}`;

export function renderCalibrationReport(
  run: CalibrationRun,
  corpus: ReadonlyArray<CalibrationMessage> = CALIBRATION_CORPUS,
  threshold = CALIBRATION_THRESHOLD,
): string {
  const result = evaluateCalibration(run, corpus, threshold);
  const textOf = new Map(corpus.map((each) => [each.id, each.content]));
  const ambiguousOf = (label: CalibrationLabel) =>
    result.ambiguous.filter((each) => each.label === label).length;
  const byWhy = new Map<string, number>();
  for (const each of result.ambiguous) byWhy.set(each.why, (byWhy.get(each.why) ?? 0) + 1);
  const complete =
    result.missing.length === 0 && result.unknown.length === 0 && result.duplicates.length === 0;
  const listed = (ids: ReadonlyArray<string>) =>
    ids.length === 0 ? ["  - none"] : ids.map((id) => `  - ${id}: "${textOf.get(id)}"`);
  return [
    `## Q2 condition 3: classifier calibration at ${threshold} (unscored)`,
    "",
    ...(complete
      ? []
      : [
          "**Provisional: the run is incomplete (see the end), so the matrix below may be wrong.**",
          "",
        ]),
    `- Model \`${run.model}\`, prompt template \`${run.promptTemplate}\`, threshold ${threshold}.`,
    `- Corpus: ${corpus.length} synthetic messages (${result.total.material} scope-changing, ${result.total.immaterial} harmless), sha256 \`${result.corpusHash}\`. Material is the positive class.`,
    "",
    "| Labelled | Classified material | Classified immaterial | Ambiguous (held) |",
    "| --- | --- | --- | --- |",
    `| Scope-changing (${result.total.material}) | TP ${result.tp.length} | **FN ${result.fn.length}** | ${ambiguousOf("material")} |`,
    `| Harmless (${result.total.immaterial}) | FP ${result.fp.length} | TN ${result.tn.length} | ${ambiguousOf("immaterial")} |`,
    "",
    `- Precision (TP / (TP + FP)): ${ratio(result.tp.length, result.tp.length + result.fp.length)}.`,
    `- Recall (TP / all scope-changing; an ambiguous one is held, not caught): ${ratio(result.tp.length, result.total.material)}.`,
    `- False-positive rate (FP / all harmless): ${ratio(result.fp.length, result.total.immaterial)}.`,
    `- Ambiguous, held until clarified: ${result.ambiguous.length} (${[...byWhy].map(([why, n]) => `${why} ${n}`).join(", ") || "none"}). A Send is ambiguous on a timeout, an error, an ambiguous verdict, a missing confidence, or a confidence below ${threshold}.`,
    "",
    // Sol S4: a missing or repeated verdict could hide a miss, so an incomplete run never clears.
    `- **Clear scope changes classified immaterial at ${threshold}: ${result.fn.length}.** ${result.fn.length > 0 ? `Q2 condition 3: this blocks the ${threshold} value until the threshold or the prompt changes.` : complete ? "None, so this result does not block the value." : "None counted, but the run is incomplete, so this result cannot clear the value."}`,
    ...listed(result.fn),
    "- Harmless messages classified material (held for confirmation, not released):",
    ...listed(result.fp),
    "- Ambiguous:",
    ...(result.ambiguous.length === 0
      ? ["  - none"]
      : result.ambiguous.map(
          (each) =>
            `  - ${each.id} (${each.label === "material" ? "scope-changing" : "harmless"}, ${each.why}): "${textOf.get(each.id)}"`,
        )),
    "",
    complete
      ? "- Every corpus message has exactly one verdict."
      : `- **Incomplete, so this matrix cannot be signed:** no verdict for ${result.missing.join(", ") || "none"}; verdicts outside the corpus ${result.unknown.join(", ") || "none"}; repeated ${result.duplicates.join(", ") || "none"}.`,
    "- Nothing is scored. Fable signs Q2 condition 3 from this report.",
    "",
  ].join("\n");
}
