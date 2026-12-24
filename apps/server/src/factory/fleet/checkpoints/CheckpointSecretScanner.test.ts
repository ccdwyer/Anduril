import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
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
          // S2-06 regression table: every bypass sample identified in Slice 2 review.
          {
            label: "S2-06 suffix-matched DB_PASSWORD",
            secret: "Tr0ub4dorAnd3Long!",
            input: cleanInput({
              uncommittedDiffBytes: bytes("+DB_PASSWORD=Tr0ub4dorAnd3Long!\n"),
            }),
            expectedRule: "secret_key_assignment",
          },
          {
            label: "S2-06 suffix-matched STRIPE_WEBHOOK_SECRET",
            secret: "wsec_live_9876543210abcdef",
            input: cleanInput({
              uncommittedDiffBytes: bytes("+STRIPE_WEBHOOK_SECRET=wsec_live_9876543210abcdef\n"),
            }),
            expectedRule: "secret_key_assignment",
          },
          {
            label: "S2-06 PGPASSWORD",
            secret: "p0stgr3s_pr0d_pw@99!",
            input: cleanInput({
              uncommittedDiffBytes: bytes("+PGPASSWORD=p0stgr3s_pr0d_pw@99!\n"),
            }),
            expectedRule: "secret_key_assignment",
          },
          {
            label: "S2-06 JSON password property",
            secret: "s3cr3tJsonP@ssw0rd!",
            input: cleanInput({
              uncommittedDiffBytes: bytes('+{ "password": "s3cr3tJsonP@ssw0rd!" }\n'),
            }),
            expectedRule: "json_secret_field",
          },
          {
            label: "S2-06 40-char hex secret under secret-named key (no hex exemption)",
            secret: "0123456789abcdef0123456789abcdef01234567",
            input: cleanInput({
              uncommittedDiffBytes: bytes("+MY_SECRET=0123456789abcdef0123456789abcdef01234567\n"),
            }),
            expectedRule: "secret_key_assignment",
          },
          {
            label: "S2-06 bare JWT token",
            secret:
              "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "+const tok = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';\n",
              ),
            }),
            expectedRule: "jwt_token",
          },
          {
            label: "S2-06 generic credential URL (https://user:pass@host)",
            secret: "s3cretPass",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "+const endpoint = 'https://admin:s3cretPass@internal.example.test/api';\n",
              ),
            }),
            expectedRule: "credential_url",
          },
          {
            label: "S2-06 .envrc diff path",
            secret: ".envrc",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "diff --git a/.envrc b/.envrc\n+++ b/.envrc\n+export FOO=bar\n",
              ),
            }),
            expectedRule: "dotenv_file_path",
          },
          {
            label: "S2-06 config/prod.env diff path",
            secret: "prod.env",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "diff --git a/config/prod.env b/config/prod.env\n+++ b/config/prod.env\n+FOO=bar\n",
              ),
            }),
            expectedRule: "dotenv_file_path",
          },
          {
            label: 'S2-06 quoted "b/.env" diff path',
            secret: ".env",
            input: cleanInput({
              uncommittedDiffBytes: bytes('diff --git "a/.env" "b/.env"\n+++ "b/.env"\n+FOO=bar\n'),
            }),
            expectedRule: "dotenv_file_path",
          },
          {
            label: "S2-06 secret smuggled in extraManifestFields",
            secret: "ghp_1234567890abcdefghij1234567890abcd",
            input: cleanInput({
              extraManifestFields: ["waitId:ghp_1234567890abcdefghij1234567890abcd"],
            }),
            expectedRule: "github_token",
          },
          {
            label: "S2-06 untracked binary hunk refused",
            secret: "GIT binary patch",
            input: cleanInput({
              uncommittedDiffBytes: bytes(
                "diff --git a/creds.bin b/creds.bin\nnew file mode 100644\n--- /dev/null\n+++ b/creds.bin\nBinary files /dev/null and b/creds.bin differ\n",
              ),
            }),
            expectedRule: "untracked_binary_hunk",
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

  it.effect(
    "R3: passes ordinary TypeScript code containing secret-like identifiers without false positives while still catching every S2-06 secret sample",
    () =>
      Effect.gen(function* () {
        const scanner = yield* CheckpointSecretScanner.CheckpointSecretScanner;

        const cleanCodeSamples: ReadonlyArray<{
          readonly label: string;
          readonly line: string;
        }> = [
          { label: "TS interface property type", line: "+  readonly accessToken: string;" },
          { label: "Effect Schema field", line: "+  password: Schema.String," },
          { label: "Function call assignment", line: "+  const secret = generateSecret();" },
          { label: "Config property reference", line: "+  apiKey: config.apiKey," },
          { label: "Response pagination token", line: "+  nextPageToken: response.next," },
          { label: "Optional-chained token reference", line: "+  token: opts?.token," },
          { label: "Indexed password param", line: '+  password: params["password"],' },
          { label: "Non-null asserted token", line: "+  authToken: session.token!," },
          { label: "Array-indexed secret", line: "+  secret: tokens[0]," },
          { label: "Yielded resolver call", line: "+  token: yield* resolveIt()," },
          { label: "Non-secret tokenKind metadata", line: '+  tokenKind: "enrollment",' },
          { label: "Non-secret tokenType constant", line: '+  const tokenType = "Bearer";' },
        ];

        for (const sample of cleanCodeSamples) {
          const diff = [
            "diff --git a/src/auth.ts b/src/auth.ts",
            "--- a/src/auth.ts",
            "+++ b/src/auth.ts",
            "@@ -1,1 +1,2 @@",
            sample.line,
            "",
          ].join("\n");
          const result = scanner.scan(cleanInput({ uncommittedDiffBytes: bytes(diff) }));
          assert.isTrue(
            result.passed,
            `Expected ordinary TS code to pass (${sample.label}), got findings: ${result.findings.map((f) => `${f.rule}@${f.surface}`).join(", ")}`,
          );
        }

        const realSecretSamples: ReadonlyArray<{
          readonly label: string;
          readonly diff: string;
        }> = [
          { label: "DB_PASSWORD literal", diff: "+DB_PASSWORD=s3cr3tP@ssw0rd!9\n" },
          {
            label: "STRIPE_WEBHOOK_SECRET literal",
            diff: "+STRIPE_WEBHOOK_SECRET=whsec_abcdef1234567890\n",
          },
          { label: "PGPASSWORD literal", diff: "+PGPASSWORD=mySuperSecret123\n" },
          {
            label: "JSON password literal",
            diff: '+{"password": "mySuperSecretPassword123!"}\n',
          },
          {
            label: "40-char hex MY_SECRET",
            diff: "+MY_SECRET=0123456789abcdef0123456789abcdef01234567\n",
          },
          {
            label: "Dotted API_TOKEN env value",
            diff: "+API_TOKEN=abcdefgh.ijklmnop.qrstuvwx\n",
          },
          {
            label: "Three-segment SESSION_SECRET env value",
            diff: "+SESSION_SECRET=aBcDeFgH12.iJkLmNoP34.qRsTuVwX56\n",
          },
          {
            label: "Letters-only YAML passphrase",
            diff: "+password: correcthorsebatterystaple\n",
          },
          {
            label: "Env secret containing parenthesis",
            diff: "+SECRET_KEY=abcdefgh(ijkl\n",
          },
          {
            label: "Env secret containing angle bracket",
            diff: "+API_KEY=Ab3Cd5Ef7Gh9Ij1Kl3Mn5Op<\n",
          },
          {
            label: "Private class field unquoted secret",
            diff: "+private TOKEN=a8K2mN9pQ4rS7tU1vW3xY5z\n",
          },
          {
            label: "Bare JWT",
            diff: "+eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U\n",
          },
          {
            label: "Credential URL",
            diff: "+https://admin:SuperSecret@internal.example.com/api\n",
          },
          { label: ".envrc path", diff: "diff --git a/.envrc b/.envrc\n+++ b/.envrc\n" },
          {
            label: "config/prod.env path",
            diff: "diff --git a/config/prod.env b/config/prod.env\n+++ b/config/prod.env\n",
          },
          { label: 'quoted "b/.env" path', diff: 'diff --git "a/.env" "b/.env"\n+++ "b/.env"\n' },
        ];

        for (const sample of realSecretSamples) {
          const result = scanner.scan(cleanInput({ uncommittedDiffBytes: bytes(sample.diff) }));
          assert.isFalse(result.passed, `Expected secret sample to be rejected (${sample.label})`);
        }
      }).pipe(Effect.provide(CheckpointSecretScanner.layer)),
  );

  it.effect(
    "R2-S2-07, R2-S2-08, R2-S2-09: closes all measured misses, eliminates false positives, and runs in linear time (< 50 ms on 40 KB adversarial line)",
    () =>
      Effect.gen(function* () {
        const scanner = yield* CheckpointSecretScanner.CheckpointSecretScanner;

        // R2-S2-07: Every measured miss must now be flagged.
        const mustFlagSamples: ReadonlyArray<{ readonly label: string; readonly diff: string }> = [
          {
            label: "backtick template literal const dbPassword",
            diff: "+const dbPassword = `s3cr3tTemplatePass!9`;\n",
          },
          {
            label: "backtick template literal secretAccessKey",
            diff: "+  secretAccessKey: `wJalrXUtnFEMI/K7MDENG/bPxRfiCY`,\n",
          },
          {
            label: "YAML unquoted 12-letter password scalar",
            diff: "diff --git a/application.yml b/application.yml\n+++ b/application.yml\n+  password: supersecretv\n",
          },
          {
            label: "YAML unquoted mixed password scalar",
            diff: "+  password: mySecretVal123!#\n",
          },
          {
            label: "DB_PASS env assignment",
            diff: "+DB_PASS=p0stgr3s_secret_99\n",
          },
          {
            label: "ENCRYPTION_KEY 32-hex",
            diff: "+ENCRYPTION_KEY=0123456789abcdef0123456789abcdef\n",
          },
          {
            label: "passphrase quoted words",
            diff: '+passphrase: "correct horse battery staple"\n',
          },
          {
            label: "pwd quoted value",
            diff: '+pwd: "mySecretPwd99"\n',
          },
          {
            label: "DB_PASSWORD starting with $T (not a placeholder!)",
            diff: "+DB_PASSWORD=$T9xK2mP7qL4vW1\n",
          },
          {
            label: "API_KEY starting with example + 32 hex (not a placeholder!)",
            diff: "+API_KEY=example0123456789abcdef0123456789abcdef\n",
          },
          {
            label: "multi-line SIGNING_SECRET continuation",
            diff: '+SIGNING_SECRET =\n+  "whsec_multiline_secret_value_999"\n',
          },
          {
            label: 'HTTP "Authorization", "Basic <base64>"',
            diff: '+headers.set("Authorization", "Basic dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk");\n',
          },
          {
            label: "bare 64-hex secret constant",
            diff: '+const masterVal = "f4a8c1e7920b5d3a6814e9c2b70d5f1a8c3e6b9042d7f1a5e8c3b60914d2a7e5";\n',
          },
          {
            label: "GIT binary patch for existing tracked file",
            diff: "diff --git a/assets/blob.dat b/assets/blob.dat\nindex 1111111..2222222 100644\nGIT binary patch\nliteral 12\nTcmZQzU|<0R00000\n",
          },
        ];

        for (const sample of mustFlagSamples) {
          const result = scanner.scan(cleanInput({ uncommittedDiffBytes: bytes(sample.diff) }));
          assert.isFalse(
            result.passed,
            `R2-S2-07 miss: expected '${sample.label}' to be flagged, but scan passed.`,
          );
        }

        // R2-S2-08: Every measured benign false-positive line must pass cleanly.
        const mustPassSamples: ReadonlyArray<{ readonly label: string; readonly line: string }> = [
          {
            label: "package.json author field",
            line: '+  "author": "Jane Doe <jane@example.com> (https://example.com)",',
          },
          {
            label: "OAuth authorizationUrl",
            line: '+  authorizationUrl: "https://accounts.example.com/oauth2/v2/auth",',
          },
          {
            label: "OAuth tokenEndpoint",
            line: '+  const tokenEndpoint = "https://accounts.example.com/oauth/token";',
          },
          {
            label: "UI passwordPlaceholder",
            line: '+  passwordPlaceholder: "Enter your password",',
          },
          {
            label: "i18n forgotPassword",
            line: '+  "forgotPassword": "Forgot your password?",',
          },
          {
            label: "HTTP TOKEN_HEADER constant",
            line: '+export const TOKEN_HEADER = "x-factory-lease-token";',
          },
          {
            label: "storage key AUTH_TOKEN_STORAGE_KEY",
            line: '+const AUTH_TOKEN_STORAGE_KEY = "factory.auth.session-token";',
          },
          {
            label: "ALL_CAPS env-var reference name",
            line: '+  BUGSNAG_WEBHOOK_SECRET: "FACTORY_INTAKE_BUGSNAG_SECRET",',
          },
          {
            label: "synthetic test placeholder token",
            line: '+  const token = "test-token-1234567890";',
          },
        ];

        for (const sample of mustPassSamples) {
          const diff = [
            "diff --git a/src/ui.ts b/src/ui.ts",
            "--- a/src/ui.ts",
            "+++ b/src/ui.ts",
            "@@ -1,1 +1,2 @@",
            sample.line,
            "",
          ].join("\n");
          const result = scanner.scan(cleanInput({ uncommittedDiffBytes: bytes(diff) }));
          assert.isTrue(
            result.passed,
            `R2-S2-08 false positive on '${sample.label}': ${result.findings.map((f) => `${f.rule}@${f.surface}`).join(", ")}`,
          );
        }

        // R2-S2-09: 40 KB adversarial repeated-keyword line must complete well under 50 ms.
        const adversarialLine = `+${"password".repeat(5_000)}\n`;
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- R2-S2-09 ReDoS regression timing bound (< 50 ms on 40 KB line)
        const t0 = performance.now();
        const advResult = scanner.scan(
          cleanInput({ uncommittedDiffBytes: bytes(adversarialLine) }),
        );
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- R2-S2-09 ReDoS regression timing bound (< 50 ms on 40 KB line)
        const elapsedMs = performance.now() - t0;
        assert.isTrue(advResult.passed);
        assert.isBelow(
          elapsedMs,
          50,
          `Expected 40 KB adversarial scanner input to complete in < 50 ms (took ${elapsedMs.toFixed(1)} ms)`,
        );

        // N-7 & JWT linear scan regressions:
        const n7MustFlag = [
          "+RESET_PASSWORD_SECRET=0123456789abcdef0123456789abcdef",
          '+const resetToken = "Ab3xK9mPq2wZ7vN4rT8yL5cJ6hF1dS0gQ3eU9iO2";',
          '+  confirmPassword: "Ab3xK9mPq2wZ7v",',
          '+  adminPasswordText: "Ab3xK9mPq2wZ7v",',
        ];
        for (const line of n7MustFlag) {
          const res = scanner.scan(
            cleanInput({
              uncommittedDiffBytes: bytes(
                `diff --git a/src/seed.ts b/src/seed.ts\n--- a/src/seed.ts\n+++ b/src/seed.ts\n@@ -1 +1,2 @@\n${line}\n`,
              ),
            }),
          );
          assert.isFalse(res.passed, `Expected N-7 secret line to be flagged: ${line}`);
        }

        const n7MustPass: ReadonlyArray<{
          readonly file: string;
          readonly lines: ReadonlyArray<string>;
        }> = [
          { file: "docker-compose.yml", lines: ["+      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}"] },
          {
            file: ".github/workflows/ci.yml",
            lines: ["+          GITHUB_TOKEN: ${{secrets.GITHUB_TOKEN}}"],
          },
          {
            file: "k8s/deploy.yaml",
            lines: [
              "+            password:",
              "+              valueFrom:",
              "+                secretKeyRef:",
            ],
          },
          { file: "src/a.ts", lines: ["+const sessionKey = `session:${userId}`;"] },
          {
            file: "src/a.test.ts",
            lines: [
              '+const blobId = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";',
            ],
          },
        ];
        for (const sample of n7MustPass) {
          const diff = [
            `diff --git a/${sample.file} b/${sample.file}`,
            `--- a/${sample.file}`,
            `+++ b/${sample.file}`,
            "@@ -1 +1,2 @@",
            ...sample.lines,
            "",
          ].join("\n");
          const res = scanner.scan(cleanInput({ uncommittedDiffBytes: bytes(diff) }));
          assert.isTrue(
            res.passed,
            `Expected N-7 benign sample in ${sample.file} to pass, got: ${res.findings.map((f) => f.rule).join(",")}`,
          );
        }

        // Linear JWT scan: 160 KB of repeated `eyJ-` must complete in < 50 ms.
        const jwtAdversarial = `+${"eyJ-".repeat(40_000)}\n`;
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- R2-S2-09 linear JWT scan timing bound
        const tJwt0 = performance.now();
        const jwtAdvRes = scanner.scan(cleanInput({ uncommittedDiffBytes: bytes(jwtAdversarial) }));
        // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- R2-S2-09 linear JWT scan timing bound
        const jwtElapsedMs = performance.now() - tJwt0;
        assert.isTrue(jwtAdvRes.passed);
        assert.isBelow(jwtElapsedMs, 50);
      }).pipe(Effect.provide(CheckpointSecretScanner.layer)),
  );
});
