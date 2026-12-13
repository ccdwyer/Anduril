import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  buildSchemaRepairPrompt,
  extractJsonOutputBlock,
  lintContractShape,
  renderContractInstruction,
  renderRepairPrompt,
  validateOutputWithSingleRepair,
  validateStepOutput,
  validateStepOutputWithSchema,
} from "./StepOutputContract.ts";

const BuilderOutputSchema = Schema.Struct({
  summary: Schema.String,
  changedFiles: Schema.Array(Schema.String),
  testsPassed: Schema.Boolean,
});

describe("StepOutputContract", () => {
  it("extracts the last fenced JSON block within bounded scan window", () => {
    const padding = "x".repeat(50_000);
    const text = [
      padding,
      "First draft:",
      "```json",
      '{"summary":"old","changedFiles":[],"testsPassed":false}',
      "```",
      "Final answer:",
      "```json",
      '{"summary":"updated","changedFiles":["src/app.ts"],"testsPassed":true}',
      "```",
    ].join("\n");

    const diag = extractJsonOutputBlock(text, { maxScanChars: 2_000 });
    assert.isTrue(diag.scanTruncated);
    assert.isUndefined(diag.failure);
    assert.deepStrictEqual(diag.output, {
      summary: "updated",
      changedFiles: ["src/app.ts"],
      testsPassed: true,
    });
  });

  it("rejects an unfinished correction, a bare suffix and a truncated contract", () => {
    const draft = '```json\n{"approved":true}\n```';
    assert.strictEqual(
      extractJsonOutputBlock(draft + '\n```json\n{"approved":false').failure,
      "no_block",
    );
    assert.strictEqual(
      extractJsonOutputBlock("prefix" + " ".repeat(256) + '{"approved":true}', {
        allowBareJson: true,
        maxScanChars: 256,
      }).failure,
      "no_block",
    );
    assert.isNotEmpty(
      lintContractShape({ fields: { choice: { type: "enum", values: ["a".repeat(4100)] } } }),
    );
  });

  it("rejects missing blocks, invalid JSON, arrays, and excess/wrong-type fields with zero coercion", () => {
    assert.strictEqual(extractJsonOutputBlock("no fences here").failure, "no_block");
    assert.strictEqual(extractJsonOutputBlock("```json\n{bad json\n```").failure, "parse_error");
    assert.strictEqual(extractJsonOutputBlock("```json\n[1, 2, 3]\n```").failure, "not_object");

    // String "true" must NOT be coerced to boolean true
    const badType = validateStepOutputWithSchema(
      BuilderOutputSchema,
      '```json\n{"summary":"ok","changedFiles":[],"testsPassed":"true"}\n```',
    );
    assert.isFalse(badType.ok);
    if (!badType.ok) {
      assert.strictEqual(badType.failure, "schema_mismatch");
      assert.isTrue(badType.errors.length > 0);
    }

    // Excess properties rejected by default
    const excess = validateStepOutputWithSchema(
      BuilderOutputSchema,
      '```json\n{"summary":"ok","changedFiles":[],"testsPassed":true,"extra":123}\n```',
    );
    assert.isFalse(excess.ok);
  });

  it("reports nested enum types and the first invalid string array index", () => {
    const nested = "[".repeat(12_000) + "0" + "]".repeat(12_000);
    const diagnostic = extractJsonOutputBlock(
      '```json\n{"status":' + nested + ',"files":["a",null,3]}\n```',
    );
    assert.deepStrictEqual(
      validateStepOutput(
        { fields: { status: { type: "enum", values: ["ok"] }, files: { type: "string[]" } } },
        diagnostic,
      ),
      [
        'field "status": expected one of ["ok"], got array',
        'field "files"[1]: expected string, got null',
      ],
    );
  });

  it("renders bounded repair prompts and respects strict maxInputChars truncation order", () => {
    const contract = {
      fields: {
        summary: { type: "string" as const },
        status: { type: "enum" as const, values: ["ok", "blocked"] },
      },
      allowUnknown: false,
    };
    assert.deepStrictEqual(lintContractShape(contract), []);
    assert.include(renderContractInstruction(contract), 'status: "ok" | "blocked"');

    const diag = extractJsonOutputBlock(
      '```json\n{"summary":123,"status":"bad","extra":true}\n```',
    );
    const errors = validateStepOutput(contract, diag);
    assert.strictEqual(errors.length, 3);

    const fullPrompt = renderRepairPrompt(contract, diag, errors, 4_000);
    assert.isNotNull(fullPrompt);
    assert.include(fullPrompt!, "Invalid output was:");

    const tightPrompt = renderRepairPrompt(contract, diag, errors, 240);
    assert.isNotNull(tightPrompt);
    assert.isAtMost(tightPrompt!.length, 240);

    const impossiblePrompt = buildSchemaRepairPrompt({
      schemaDescription: "desc",
      diagnostic: diag,
      errors,
      maxInputChars: 10,
    });
    assert.isNull(impossiblePrompt);
  });

  it.effect("repairs once on schema mismatch and fails cleanly after 1 repair attempt", () =>
    Effect.gen(function* () {
      let repairCalls = 0;
      const repaired = yield* validateOutputWithSingleRepair({
        schema: BuilderOutputSchema,
        schemaDescription: "{ summary: string, changedFiles: string[], testsPassed: boolean }",
        initialText: '```json\n{"summary":"partial"}\n```',
        runRepairTurn: (prompt) =>
          Effect.sync(() => {
            repairCalls += 1;
            assert.include(prompt, "Your previous output did not match");
            return '```json\n{"summary":"fixed","changedFiles":["a.ts"],"testsPassed":true}\n```';
          }),
      });
      assert.strictEqual(repairCalls, 1);
      assert.isTrue(repaired.repaired);
      assert.strictEqual(repaired.attempts, 2);
      assert.strictEqual(repaired.value.summary, "fixed");

      // Exhausted after 1 failed repair attempt
      let failedRepairCalls = 0;
      const exhausted = yield* Effect.exit(
        validateOutputWithSingleRepair({
          schema: BuilderOutputSchema,
          schemaDescription: "{ summary: string, changedFiles: string[], testsPassed: boolean }",
          initialText: "no json here",
          runRepairTurn: () =>
            Effect.sync(() => {
              failedRepairCalls += 1;
              return '```json\n{"summary":42}\n```';
            }),
        }),
      );
      assert.strictEqual(failedRepairCalls, 1);
      assert.isTrue(Exit.isFailure(exhausted));
    }),
  );
});
