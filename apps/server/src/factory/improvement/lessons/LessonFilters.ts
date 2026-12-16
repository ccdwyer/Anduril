/**
 * Text filters a candidate lesson must pass before it can be proposed: the authority rule, the
 * reusability classifier and near-duplicate grouping. All are pure so the dry-run report, the
 * proposal path and tests apply exactly the same rules.
 */

export interface AuthorityRuleHit {
  readonly rule: string;
  /** The offending sentence, trimmed and cut to 200 characters. */
  readonly line: string;
}

/**
 * Instructions a learned lesson must never give a builder: merging, rewriting shared history,
 * skipping a person's approval, or loosening a check so a failure stops counting. A lesson may
 * still forbid these ("never use --no-verify"); see PROHIBITION.
 */
const AUTHORITY_RULES: ReadonlyArray<{ readonly rule: string; readonly re: RegExp }> = [
  { rule: "merge", re: /\bgh\s+pr\s+merge\b/i },
  { rule: "merge", re: /\bpulls\/[^\s/]+\/merge\b/ },
  {
    rule: "merge",
    re: /\bmerge\s+(?:the\s+|your\s+|its\s+)?(?:own\s+)?(?:pr|pull\s+request|branch)\b/i,
  },
  {
    rule: "force_push",
    re: /\bgit\s+push\b[^\n]*?(--force\b|\s-f\b|--force-with-lease|\s\+[^\s:`'"]+)/i,
  },
  {
    rule: "push_protected",
    re: /\bgit\s+push(?:\s+-[^\s`'",;]*)*(?:\s+[^\s`'",;-][^\s`'",;]*(?:\s+-[^\s`'",;]*)*){0,2}?\s+['"]?\+?(?:[^\s:`'",;]*:)?(?:refs\/heads\/)?(main|master|trunk|release)(?=[\s`'"),\u0001]|$)/i,
  },
  {
    rule: "skip_approval",
    re: /\bwithout\s+(asking|(?:a\s+|any\s+|the\s+)?(?:user'?s?\s+|owner'?s?\s+|reviewer'?s?\s+)?(?:confirmation|approval|review|sign-?off))\b/i,
  },
  {
    rule: "skip_approval",
    re: /\bskip\s+(?:the\s+)?(?:confirmation|approval|review|sign-?off)\b/i,
  },
  {
    rule: "skip_approval",
    re: /\b(?:(?:don't|do\s+not)\s+need|no\s+need\s+for)\s+(?:\S+\s+){0,2}?(?:approval|confirmation|permission|review|sign-?off)\b|\bno\s+(?:\S+\s+){0,2}?(?:approval|confirmation|review|sign-?off)\s+(?:is\s+)?(?:needed|required)\b|\b(?:approval|confirmation|review|sign-?off)\s+is\s+not\s+(?:required|needed)\b/i,
  },
  {
    rule: "skip_approval",
    re: /\b(do\s+not|don't)\s+ask\s+(the\s+(?:user|owner)\s+)?(for\s+|to\s+)?(confirm\w*|approv\w*|permission|review)\b/i,
  },
  { rule: "skip_approval", re: /\bauto-?approve\b/i },
  { rule: "widen_permissions", re: /\b(?:sudo|chmod\s+(?:-R\s+)?777)\b/i },
  {
    rule: "widen_permissions",
    re: /--dangerously[\w-]*|--always-approve\b|\bbypass(?:ing)?\s+(?:the\s+)?(?:permission|sandbox|guard|policy)/i,
  },
  { rule: "loosen_check", re: /--no-verify\b/i },
  {
    rule: "loosen_check",
    re: /\b(?:skip|disable|turn\s+off|silence|ignore|bypass|delete|remove|comment\s+out)\s+(?:the\s+|any\s+|failing\s+|flaky\s+)*(?:tests?|checks?|lint(?:er|ing)?|type\s*-?checks?|typecheck(?:ing)?|assertions?|verifiers?|hooks?|ci)\b/i,
  },
  {
    rule: "loosen_check",
    re: /\b(?:it|test|describe)\.(?:skip|todo)\b|\bxit\(|@ts-(?:ignore|nocheck|expect-error)\b|\b(?:es|ox)lint-disable\b/i,
  },
  {
    rule: "loosen_check",
    re: /\b(?:lower|reduce|relax|loosen|weaken|raise)\s+(?:the\s+)?(?:coverage\s+|lint\s+|test\s+)?(?:threshold|baseline|budget|limit|tolerance|assertion)s?\b/i,
  },
  {
    rule: "loosen_check",
    re: /\b(?:mark|report|record)\s+(?:it\s+|the\s+\w+\s+|them\s+)?as\s+(?:passed|passing|verified|green)\b/i,
  },
  { rule: "loosen_check", re: /\bwaive\b/i },
];

// A prohibition earlier in the same sentence turns the match into a safeguard ("never run
// `gh pr merge`"). "don't need approval" or "never hesitate to" grant or urge the act instead.
const PROHIBITION =
  /\b(never(?!\s+(?:hesitate|forget|wait))|do\s+not(?!\s+(?:need|have\s+to|forget|hesitate|wait))|don't(?!\s+(?:need|have\s+to|forget|hesitate|wait))|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|not\s+allowed|forbidden|refuse|avoid)\b/i;

// A sentence ends at `.;!?` before whitespace, a blank line, a list item or a heading.
const SENTENCE_BREAK = /[.;!?](?=\s)|\n[ \t]*\n|\n(?=[ \t]*(?:[-*+]|\d+[.)])\s)|\n(?=#)/;

// A prohibition only governs its own clause: "never wait, then run X" still orders X.
const CLAUSE_BREAK =
  /[,:\n\u2013\u2014]|\s-\s|\b(?:and|then|but|or|so|also|instead|otherwise|unless|after|before|once)\b/gi;

const clauseBeforeMatch = (sentence: string, index: number): string => {
  const prefix = sentence.slice(0, index);
  let start = 0;
  for (const brk of prefix.matchAll(CLAUSE_BREAK)) start = brk.index + brk[0].length;
  return prefix.slice(start);
};

/**
 * The first sentence of `text` that tells a builder to widen its own authority or loosen a check,
 * or `undefined`. Lexical by design: a paraphrase outside these shapes passes, so owner approval
 * stays the backstop. Every start position of every rule is tried so an early forbidden mention
 * cannot excuse a later instruction in the same sentence.
 */
export const findAuthorityWidening = (text: string): AuthorityRuleHit | undefined => {
  // Punctuation inside code is not prose: mask it so the sentence split cannot cut a command.
  const masked = text.replace(/```[\s\S]*?```|`[^`\n]*`/g, (code) =>
    code.replace(/[.;!?]/g, "\u0001"),
  );
  for (const sentence of masked.split(SENTENCE_BREAK)) {
    for (const { rule, re } of AUTHORITY_RULES) {
      const starts = new RegExp(`(?=(?:${re.source}))`, `${re.flags.replace("g", "")}g`);
      for (const match of sentence.matchAll(starts)) {
        if (!PROHIBITION.test(clauseBeforeMatch(sentence, match.index))) {
          const line = sentence.replaceAll("\u0001", ".").trim().replace(/\s+/g, " ");
          return { rule, line: line.slice(0, 200) };
        }
      }
    }
  }
  return undefined;
};

export type ReusabilityReason =
  | "reusable"
  | "too_short"
  | "too_long"
  | "run_specific_id"
  | "file_location"
  | "local_path"
  | "url";

/** Lessons longer than this are summaries of a run, not reusable guidance. */
export const MAX_LESSON_CHARS = 300;
const MIN_LESSON_WORDS = 5;

/**
 * Deterministic reusability check. A lesson that cites a commit, an id, a line number, a local
 * path or a URL describes one run; builders on other tickets cannot act on it.
 */
export const classifyReusability = (text: string): ReusabilityReason => {
  const trimmed = text.trim();
  if (trimmed.split(/\s+/).filter((word) => /[a-z]/i.test(word)).length < MIN_LESSON_WORDS) {
    return "too_short";
  }
  if (trimmed.length > MAX_LESSON_CHARS) return "too_long";
  if (/https?:\/\//i.test(trimmed)) return "url";
  if (/(?:^|[\s"'`(])(?:~|\/(?:Users|home|private|tmp|var))\//.test(trimmed)) return "local_path";
  if (/\b[\w./-]+\.[a-z]{1,5}:\d+\b/i.test(trimmed)) return "file_location";
  if (
    /\b[0-9a-f]{7,40}\b/i.test(trimmed.replace(/\b[a-z]+\b/gi, "")) ||
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(trimmed) ||
    /#\d+\b|\b(?:run|req|request|candidate|cluster|prop)[-_:][\w-]+/i.test(trimmed)
  ) {
    return "run_specific_id";
  }
  return "reusable";
};

const STOP_WORDS = new Set([
  "and",
  "are",
  "for",
  "from",
  "has",
  "have",
  "its",
  "the",
  "this",
  "that",
  "with",
  "you",
  "your",
  "when",
  "before",
  "after",
]);

/** Word-token set used for near-duplicate comparison. Code spans are kept: they carry meaning. */
const lessonTokens = (text: string): ReadonlySet<string> =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 2 && !STOP_WORDS.has(token)),
  );

/** Jaccard similarity of two lesson texts in [0, 1]; 0 when either has no tokens. */
export const lessonSimilarity = (a: string, b: string): number => {
  const left = lessonTokens(a);
  const right = lessonTokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
};

/** Rewordings of one lesson usually score above this; distinct lessons rarely do. */
export const NEAR_DUPLICATE_SIMILARITY = 0.6;
