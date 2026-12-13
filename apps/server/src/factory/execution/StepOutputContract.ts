import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

/** Pure step-output extraction, strict Effect Schema validation, and 1-shot bounded repair. */

const MAX_OUTPUT_SCAN_CHARS = 262_144;
const MAX_BLOCK_CHARS = 131_072;
const CONTRACT_INSTRUCTION_MAX_CHARS = 4_000;
export const DEFAULT_REPAIR_PROMPT_MAX_CHARS = 8_000;
const MAX_VALIDATION_ERRORS = 20;
const MAX_ERROR_CHARS = 500;
const MAX_CONTRACT_FIELDS = 24;
const MAX_ENUM_VALUES = 24;

const BANNED_FIELD_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export type OutputExtractionFailure = "no_block" | "parse_error" | "not_object" | "block_too_large";

export interface OutputDiagnostic {
  readonly output?: Record<string, unknown>;
  readonly rawBlock?: string;
  readonly failure?: OutputExtractionFailure;
  readonly scanTruncated?: boolean;
}

export interface StepOutputFieldSpec {
  readonly type: "string" | "number" | "boolean" | "enum" | "string[]";
  readonly required?: boolean;
  readonly values?: ReadonlyArray<string>;
}

export interface StepOutputContractSpec {
  readonly fields: Readonly<Record<string, StepOutputFieldSpec>>;
  readonly allowUnknown?: boolean;
}

export interface ExtractJsonBlockOptions {
  readonly maxScanChars?: number;
  readonly maxBlockChars?: number;
  readonly allowBareJson?: boolean;
}

export class StepOutputContractError extends Schema.TaggedError<StepOutputContractError>()(
  "StepOutputContractError",
  {
    reason: Schema.Literals([
      "no_block",
      "parse_error",
      "not_object",
      "block_too_large",
      "schema_mismatch",
      "repair_prompt_unfit",
      "repair_exhausted",
    ]),
    message: Schema.String,
    errors: Schema.Array(Schema.String),
    attempts: Schema.Number,
  },
) {}

export type SchemaValidationResult<A> =
  | {
      readonly ok: true;
      readonly value: A;
      readonly rawBlock: string;
      readonly diagnostic: OutputDiagnostic;
    }
  | {
      readonly ok: false;
      readonly failure: OutputExtractionFailure | "schema_mismatch";
      readonly errors: ReadonlyArray<string>;
      readonly diagnostic: OutputDiagnostic;
    };

const truncate = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;

const typeLabel = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Linear-time bounded extraction of the LAST fenced ```json block from agent text.
 * Avoids regex backtracking and caps the scanned suffix at `maxScanChars`.
 */
export const extractJsonOutputBlock = (
  text: string,
  options: ExtractJsonBlockOptions = {},
): OutputDiagnostic => {
  const maxScanChars = Math.max(256, options.maxScanChars ?? MAX_OUTPUT_SCAN_CHARS);
  const maxBlockChars = Math.max(256, options.maxBlockChars ?? MAX_BLOCK_CHARS);
  const scanTruncated = text.length > maxScanChars;
  const windowText = scanTruncated ? text.slice(text.length - maxScanChars) : text;
  const normalized = windowText.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  let lastBlock: string | undefined;
  let inFence = false;
  let isJsonFence = false;
  let fenceTicks = 0;
  let currentLines: Array<string> = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inFence) {
      if (trimmed.startsWith("```")) {
        let ticks = 0;
        while (ticks < trimmed.length && trimmed[ticks] === "`") {
          ticks += 1;
        }
        const info = trimmed.slice(ticks).trim().toLowerCase();
        inFence = true;
        fenceTicks = ticks;
        isJsonFence = info === "json" || info === "jsonc";
        // An incomplete final answer must not silently authorize an earlier draft.
        if (isJsonFence) lastBlock = undefined;
        currentLines = [];
      }
    } else {
      let closingTicks = 0;
      while (closingTicks < trimmed.length && trimmed[closingTicks] === "`") {
        closingTicks += 1;
      }
      if (closingTicks >= fenceTicks && trimmed.slice(closingTicks).trim().length === 0) {
        if (isJsonFence) {
          lastBlock = currentLines.join("\n").trim();
        }
        inFence = false;
        isJsonFence = false;
        fenceTicks = 0;
        currentLines = [];
      } else if (isJsonFence) {
        currentLines.push(line);
      }
    }
  }

  let candidateRaw = lastBlock;
  if (candidateRaw === undefined && !scanTruncated && options.allowBareJson === true) {
    const trimmedAll = normalized.trim();
    if (trimmedAll.startsWith("{") && trimmedAll.endsWith("}")) {
      candidateRaw = trimmedAll;
    }
  }

  if (candidateRaw === undefined || candidateRaw.length === 0) {
    return { failure: "no_block", scanTruncated };
  }
  if (candidateRaw.length > maxBlockChars) {
    return {
      rawBlock: truncate(candidateRaw, 1024),
      failure: "block_too_large",
      scanTruncated,
    };
  }

  try {
    const parsed: unknown = JSON.parse(candidateRaw);
    if (!isPlainObject(parsed)) {
      return {
        rawBlock: candidateRaw,
        failure: "not_object",
        scanTruncated,
      };
    }
    return {
      output: parsed,
      rawBlock: candidateRaw,
      scanTruncated,
    };
  } catch {
    return {
      rawBlock: candidateRaw,
      failure: "parse_error",
      scanTruncated,
    };
  }
};

export const validateStepOutput = (
  contract: StepOutputContractSpec,
  diagnostic: OutputDiagnostic,
): ReadonlyArray<string> => {
  const errors: Array<string> = [];
  const push = (msg: string) => {
    if (errors.length < MAX_VALIDATION_ERRORS) {
      errors.push(truncate(msg, MAX_ERROR_CHARS));
    }
  };

  const fieldEntries = Object.entries(contract.fields);
  if (fieldEntries.length === 0) {
    push("contract declares no fields");
    return errors;
  }

  if (diagnostic.failure !== undefined || diagnostic.output === undefined) {
    if (diagnostic.failure === "parse_error") {
      push("fenced json block failed to parse");
    } else if (diagnostic.failure === "not_object") {
      push("fenced json block is not a plain object");
    } else if (diagnostic.failure === "block_too_large") {
      push("fenced json block exceeded maximum allowed size");
    } else {
      push("no fenced json block found");
    }
    return errors;
  }

  const output = diagnostic.output;
  if (!isPlainObject(output)) {
    push("fenced json block is not a plain object");
    return errors;
  }

  for (const [name, field] of fieldEntries) {
    if (BANNED_FIELD_NAMES.has(name)) {
      push(`field "${name}": banned field name`);
      continue;
    }
    const required = field.required !== false;
    const has = Object.hasOwn(output, name);
    if (!has) {
      if (required) {
        push(`field "${name}": required but missing`);
      }
      continue;
    }
    const value = output[name];
    if (value === null) {
      push(`field "${name}": expected ${field.type}, got null`);
      continue;
    }
    switch (field.type) {
      case "string":
        if (typeof value !== "string") {
          push(`field "${name}": expected string, got ${typeLabel(value)}`);
        }
        break;
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          push(
            `field "${name}": expected finite number, got ${
              typeof value === "number" ? String(value) : typeLabel(value)
            }`,
          );
        }
        break;
      case "boolean":
        if (typeof value !== "boolean") {
          push(`field "${name}": expected boolean, got ${typeLabel(value)}`);
        }
        break;
      case "enum": {
        const values = field.values ?? [];
        if (values.length === 0) {
          push(`field "${name}": enum has no allowed values`);
        } else if (typeof value !== "string" || !values.includes(value)) {
          const actual = typeof value === "string" ? JSON.stringify(value) : typeLabel(value);
          push(`field "${name}": expected one of ${JSON.stringify(values)}, got ${actual}`);
        }
        break;
      }
      case "string[]": {
        if (!Array.isArray(value)) {
          push(`field "${name}": expected string[], got ${typeLabel(value)}`);
          break;
        }
        const index = value.findIndex((item) => typeof item !== "string");
        if (index !== -1) {
          push(`field "${name}"[${index}]: expected string, got ${typeLabel(value[index])}`);
        }
        break;
      }
    }
  }

  if (contract.allowUnknown === false) {
    for (const key of Object.keys(output)) {
      if (!Object.hasOwn(contract.fields, key)) {
        push(`unexpected field "${key}"`);
      }
    }
  }

  return errors;
};

/**
 * Strictly validates extracted JSON output against an Effect Schema with zero silent coercion.
 */
export const validateStepOutputWithSchema = <A, I>(
  schema: Schema.Codec<A, I, never, never>,
  text: string,
  options: ExtractJsonBlockOptions & {
    readonly onExcessProperty?: "ignore" | "error";
  } = {},
): SchemaValidationResult<A> => {
  const diagnostic = extractJsonOutputBlock(text, options);
  if (diagnostic.failure !== undefined || diagnostic.output === undefined) {
    const failure = diagnostic.failure ?? "no_block";
    const msg =
      failure === "parse_error"
        ? "fenced json block failed to parse"
        : failure === "not_object"
          ? "fenced json block is not a plain object"
          : failure === "block_too_large"
            ? "fenced json block exceeded maximum allowed size"
            : "no fenced json block found";
    return {
      ok: false,
      failure,
      errors: [msg],
      diagnostic,
    };
  }

  const exit = Schema.decodeUnknownExit(schema, {
    errors: "all",
    onExcessProperty: options.onExcessProperty ?? "error",
  })(diagnostic.output);

  if (Exit.isSuccess(exit)) {
    return {
      ok: true,
      value: exit.value,
      rawBlock: diagnostic.rawBlock ?? JSON.stringify(diagnostic.output),
      diagnostic,
    };
  }

  const rawMessage = String(exit.cause);
  const splitLines = rawMessage
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, MAX_VALIDATION_ERRORS)
    .map((line) => truncate(line, MAX_ERROR_CHARS));

  return {
    ok: false,
    failure: "schema_mismatch",
    errors: splitLines.length > 0 ? splitLines : [truncate(rawMessage, MAX_ERROR_CHARS)],
    diagnostic,
  };
};

const fullContractInstruction = (contract: StepOutputContractSpec): string => {
  const parts: Array<string> = [];
  for (const [name, field] of Object.entries(contract.fields)) {
    const optional = field.required === false ? "?" : "";
    let typeStr: string;
    if (field.type === "enum") {
      const vals = (field.values ?? []).map((v) => JSON.stringify(v)).join(" | ");
      typeStr = vals.length > 0 ? vals : "enum";
    } else {
      typeStr = field.type;
    }
    parts.push(`${name}${optional}: ${typeStr}`);
  }
  return `The json object must match: { ${parts.join(", ")} }`;
};

export const renderContractInstruction = (contract: StepOutputContractSpec): string => {
  const full = fullContractInstruction(contract);
  if (full.length <= CONTRACT_INSTRUCTION_MAX_CHARS) {
    return full;
  }
  return `${full.slice(0, CONTRACT_INSTRUCTION_MAX_CHARS - 20)}…[truncated]`;
};

const renderBoundedRepairPromptInternal = (
  contractNoteInitial: string,
  diagnostic: OutputDiagnostic,
  errors: ReadonlyArray<string>,
  maxInputChars: number,
): string | null => {
  const capture =
    "End your final message with a single fenced ```json block containing your result object.";
  const header =
    "Your previous output did not match the required contract. Fix the errors and emit only a valid fenced json object.";

  let contractNote = contractNoteInitial;
  let errorList = errors.map((e, i) => `${i + 1}. ${e}`).join("\n");
  let raw =
    diagnostic.rawBlock !== undefined
      ? `Invalid output was:\n\`\`\`json\n${diagnostic.rawBlock}\n\`\`\``
      : "No fenced json block was found.";

  const assemble = () => [header, contractNote, "Errors:", errorList, raw, capture].join("\n\n");

  let prompt = assemble();
  if (prompt.length <= maxInputChars) return prompt;

  raw = "Invalid output omitted (budget).";
  prompt = assemble();
  if (prompt.length <= maxInputChars) return prompt;

  errorList = errors
    .slice(0, 3)
    .map((e, i) => `${i + 1}. ${truncate(e, 80)}`)
    .join("\n");
  prompt = assemble();
  if (prompt.length <= maxInputChars) return prompt;

  contractNote = "Contract details omitted (budget).";
  prompt = assemble();
  if (prompt.length <= maxInputChars) return prompt;

  const minimal = `${header}\n\n${capture}`;
  return minimal.length <= maxInputChars ? minimal : null;
};

export const renderRepairPrompt = (
  contract: StepOutputContractSpec,
  diagnostic: OutputDiagnostic,
  errors: ReadonlyArray<string>,
  maxInputChars: number = DEFAULT_REPAIR_PROMPT_MAX_CHARS,
): string | null =>
  renderBoundedRepairPromptInternal(
    renderContractInstruction(contract),
    diagnostic,
    errors,
    maxInputChars,
  );

export const buildSchemaRepairPrompt = (input: {
  readonly schemaDescription: string;
  readonly diagnostic: OutputDiagnostic;
  readonly errors: ReadonlyArray<string>;
  readonly maxInputChars?: number;
}): string | null =>
  renderBoundedRepairPromptInternal(
    truncate(input.schemaDescription, CONTRACT_INSTRUCTION_MAX_CHARS),
    input.diagnostic,
    input.errors,
    input.maxInputChars ?? DEFAULT_REPAIR_PROMPT_MAX_CHARS,
  );

export const lintContractShape = (contract: StepOutputContractSpec): ReadonlyArray<string> => {
  const errors: Array<string> = [];
  const entries = Object.entries(contract.fields);
  if (entries.length === 0) {
    errors.push("contract must declare at least one field");
  }
  if (entries.length > MAX_CONTRACT_FIELDS) {
    errors.push(`contract exceeds ${MAX_CONTRACT_FIELDS} fields`);
  }
  for (const [name, field] of entries) {
    if (BANNED_FIELD_NAMES.has(name)) {
      errors.push(`field "${name}" is banned`);
    }
    if (field.type === "enum") {
      const values = field.values ?? [];
      if (values.length === 0) {
        errors.push(`field "${name}": enum requires values`);
      }
      if (values.length > MAX_ENUM_VALUES) {
        errors.push(`field "${name}": exceeds ${MAX_ENUM_VALUES} enum values`);
      }
      const seen = new Set<string>();
      for (const v of values) {
        const t = v.trim();
        if (seen.has(t)) {
          errors.push(`field "${name}": duplicate enum value ${JSON.stringify(t)}`);
        }
        seen.add(t);
      }
    } else if (field.values !== undefined) {
      errors.push(`field "${name}": values only allowed on enum`);
    }
  }
  if (fullContractInstruction(contract).length > CONTRACT_INSTRUCTION_MAX_CHARS) {
    errors.push(`rendered contract instruction exceeds ${CONTRACT_INSTRUCTION_MAX_CHARS} chars`);
  }
  return errors;
};

/**
 * Validates an initial agent response against `schema` and runs at most ONE bounded repair turn.
 * Fails cleanly with `StepOutputContractError` if the single repair attempt still does not match.
 */
export const validateOutputWithSingleRepair = Effect.fn(
  "StepOutputContract.validateOutputWithSingleRepair",
)(function* <A, I, E, R>(input: {
  readonly schema: Schema.Codec<A, I, never, never>;
  readonly schemaDescription: string;
  readonly initialText: string;
  readonly runRepairTurn: (repairPrompt: string) => Effect.Effect<string, E, R>;
  readonly extractOptions?: ExtractJsonBlockOptions & {
    readonly onExcessProperty?: "ignore" | "error";
  };
  readonly maxRepairPromptChars?: number;
}): Effect.fn.Return<
  { readonly value: A; readonly repaired: boolean; readonly attempts: number },
  StepOutputContractError | E,
  R
> {
  const first = validateStepOutputWithSchema(input.schema, input.initialText, input.extractOptions);
  if (first.ok) {
    return { value: first.value, repaired: false, attempts: 1 };
  }

  const repairPrompt = buildSchemaRepairPrompt({
    schemaDescription: input.schemaDescription,
    diagnostic: first.diagnostic,
    errors: first.errors,
    maxInputChars: input.maxRepairPromptChars ?? DEFAULT_REPAIR_PROMPT_MAX_CHARS,
  });
  if (repairPrompt === null) {
    return yield* new StepOutputContractError({
      reason: "repair_prompt_unfit",
      message: "Repair prompt exceeded maximum allowed prompt budget.",
      errors: [...first.errors],
      attempts: 1,
    });
  }

  const repairedText = yield* input.runRepairTurn(repairPrompt);
  const second = validateStepOutputWithSchema(input.schema, repairedText, input.extractOptions);
  if (second.ok) {
    return { value: second.value, repaired: true, attempts: 2 };
  }

  return yield* new StepOutputContractError({
    reason: "repair_exhausted",
    message: `Output still failed schema validation after 1 repair attempt: ${second.errors.join("; ")}`,
    errors: [...second.errors],
    attempts: 2,
  });
});
