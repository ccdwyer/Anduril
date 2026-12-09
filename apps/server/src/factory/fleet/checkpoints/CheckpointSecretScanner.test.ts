import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as CheckpointSecretScanner from "./CheckpointSecretScanner.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

const cleanInput = (
  overrides: Partial<CheckpointSecretScanner.ScanCheckpointPayloadInput> = {},
): CheckpointSecretScanner.ScanCheckpointPayloadInput => ({
  sourceCommit: "044f59fdb96833eac8fc96041bf280eaefc4b2a5",
  turnSummary: "Implemented responsive sign-in validation and verified web screenshot diff.",
  openWaits: [
    {
      unblocker: TrimmedNonEmptyString.make(
        "Waiting for an iOS simulator. Both Mac slots are occupied.",
      ),
    },
  ],
  uncommittedDiffBytes: bytes(
    [
      "diff --git a/src/login.ts b/src/login.ts",
      "--- a/src/login.ts",
      "+++ b/src/login.ts",
      "@@ -1,2 +1,3 @@",
      " export const validateEmail = (email: string) => email.includes('@');",
      "+export const apiKeyEnvName = process.env.API_KEY;",
      "+export const commitRef = '044f59fdb96833eac8fc96041bf280eaefc4b2a5';",
      "diff --git a/.env.example b/.env.example",
      "--- a/.env.example",
      "+++ b/.env.example",
      "+API_KEY=YOUR_API_KEY_HERE",
      "",
    ].join("\n"),
  ),
  ...overrides,
});

describe("CheckpointSecretScanner", () => {
  it.effect(
    "passes clean manifests, normal code diffs, SHA hashes, and .env.example templates",
    () =>
      Effect.gen(function* () {
        const scanner = yield* CheckpointSecretScanner.CheckpointSecretScanner;
        const direct = CheckpointSecretScanner.scanCheckpointPayload(cleanInput());
        assert.isTrue(direct.passed);
        yield* CheckpointSecretScanner.assertCheckpointSecretFree(cleanInput(), "ckpt:direct");
        const res = scanner.scan(cleanInput());
        assert.isTrue(res.passed);
        assert.deepStrictEqual(res.findings, []);
        yield* scanner.assertSecretFree(cleanInput(), "ckpt:clean");
      }).pipe(Effect.provide(CheckpointSecretScanner.layer)),
  );

  it.effect(
    "rejects every credential class with checkpoint_secret_detected without echoing raw secrets",
    () =>
      Effect.gen(function* () {
        const scanner = yield* CheckpointSecretScanner.CheckpointSecretScanner;

        const cases: ReadonlyArray<{
          readonly label: string;
          readonly secret: string;
          readonly input: CheckpointSecretScanner.ScanCheckpointPayloadInput;
          readonly expectedRule: string;
        }> = [
          {
            label: "PEM private key",
            secret: "-----BEGIN RSA PRIVATE KEY-----",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "+-----BEGIN RSA PRIVATE KEY-----\n+MIIEpAIBAAKCAQEA...\n",
              ),
            }),
            expectedRule: "private_key_pem",
          },
          {
            label: "AWS access key",
            secret: "AKIAIOSFODNN7EXAMPLE",
            input: cleanInput({
              uncommittedDiffBytes: bytes("+const key = 'AKIAIOSFODNN7EXAMPLE';\n"),
            }),
            expectedRule: "aws_access_key",
          },
          {
            label: "GitHub PAT",
            secret: "ghp_1234567890abcdefghijklmnop123456",
            input: cleanInput({
              uncommittedDiffBytes: bytes("+const gh = 'ghp_1234567890abcdefghijklmnop123456';\n"),
            }),
            expectedRule: "github_token",
          },
          {
            label: "Expo token",
            secret: "expo_abcDEF1234567890xyz_-9876",
            input: cleanInput({
              uncommittedDiffBytes: bytes("+const expo = 'expo_abcDEF1234567890xyz_-9876';\n"),
            }),
            expectedRule: "expo_token",
          },
          {
            label: "Stripe secret key",
            secret: "sk_live_9876543210abcdefABCDEF1234",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "+const stripe = 'sk_live_9876543210abcdefABCDEF1234';\n",
              ),
            }),
            expectedRule: "stripe_key",
          },
          {
            label: "Slack bot token",
            secret: "xoxb-123456789012-1234567890123-aBcDeFgHiJkLmNoPqRsTuVwX",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "+const slack = 'xoxb-123456789012-1234567890123-aBcDeFgHiJkLmNoPqRsTuVwX';\n",
              ),
            }),
            expectedRule: "slack_token",
          },
          {
            label: "Authorization header",
            secret: "dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "+headers: { Authorization: Basic dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk }\n",
              ),
            }),
            expectedRule: "authorization_header",
          },
          {
            label: "Bearer token in turnSummary",
            secret: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc123",
            input: cleanInput({
              turnSummary: "Used Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc123 to test",
            }),
            expectedRule: "bearer_token",
          },
          {
            label: ".env diff path",
            secret: ".env.production",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "diff --git a/.env.production b/.env.production\n--- a/.env.production\n+++ b/.env.production\n+FOO=bar\n",
              ),
            }),
            expectedRule: "dotenv_file_path",
          },
          {
            label: "known secret env assignment",
            secret: "superSecretProdValue99!",
            input: cleanInput({
              uncommittedDiffBytes: bytes("+CLIENT_SECRET=superSecretProdValue99\n"),
            }),
            expectedRule: "secret_key_assignment",
          },
          {
            label: "high-entropy custom token in openWaits",
            secret: "9kLmN2pQrStUvWxYz01AbCdEf34GhIj",
            input: cleanInput({
              openWaits: [
                {
                  unblocker: TrimmedNonEmptyString.make(
                    "custom_token=9kLmN2pQrStUvWxYz01AbCdEf34GhIj",
                  ),
                },
              ],
            }),
            expectedRule: "high_entropy_secret",
          },
        ];

        for (const testCase of cases) {
          const scan = scanner.scan(testCase.input);
          assert.isFalse(scan.passed, `Expected secret to be detected for: ${testCase.label}`);
          assert.isTrue(
            scan.findings.some((f) => f.rule === testCase.expectedRule),
            `Expected rule '${testCase.expectedRule}' for ${testCase.label}, got: ${scan.findings.map((f) => f.rule).join(", ")}`,
          );

          const err = yield* Effect.flip(scanner.assertSecretFree(testCase.input, "ckpt:secret"));
          assert.strictEqual(err.reason, "checkpoint_secret_detected");
          // Error message must NEVER echo the raw secret material (except filename ".env.production").
          if (testCase.expectedRule !== "dotenv_file_path") {
            assert.notInclude(err.message, testCase.secret);
          }
        }
      }).pipe(Effect.provide(CheckpointSecretScanner.layer)),
  );
});
