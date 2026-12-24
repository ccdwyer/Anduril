import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryImprovementError } from "@t3tools/contracts/factoryImprovement";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  scanProposalForSanitizationFindings,
  verifyProposalSanitization,
} from "./ProposalSanitizer.ts";

const isImprovementError = Schema.is(FactoryImprovementError);

const PROJECT_ID = ProjectId.make("proj-synthetic-alpha");

const extractFailureError = <A, E>(exit: Exit.Exit<A, E>): E | undefined => {
  if (!Exit.isFailure(exit)) return undefined;
  return exit.cause.reasons
    .filter((reason) => reason._tag === "Fail")
    .map((reason) => reason.error)[0];
};

describe("ProposalSanitizer", () => {
  it.effect(
    "accepts clean single-project and cross-project proposals with deterministic SHA-256 digest",
    () =>
      Effect.gen(function* () {
        const input = {
          projectId: PROJECT_ID,
          requestedScope: "cross_project_sanitized" as const,
          targetRef: "prompts/web-a11y-snackbar.v2",
          title: "Require accessible aria-label on snackbar notifications",
          rationale: "Eliminates recurring web accessibility verification failure.",
          candidatePatchJson: {
            templateSection: "ui-accessibility",
            directive: "Every snackbar notification MUST include an explicit aria-label attribute.",
            checklistVersion: 2,
          },
        };

        const first = yield* verifyProposalSanitization(input);
        const second = yield* verifyProposalSanitization(input);

        assert.strictEqual(first.sanitized, true);
        assert.strictEqual(first.digestSha256.length, 64);
        assert.strictEqual(first.digestSha256, second.digestSha256);
      }),
  );

  it.effect(
    "rejects PII, API tokens, local paths, private hosts/IPs, and raw project IDs without echoing secrets",
    () =>
      Effect.gen(function* () {
        const macosUserPath = ["", "Users", "engineer", "workspace", "app.ts"].join("/");
        const linuxUserPath = ["", "home", "engineer", "workspace", "app.ts"].join("/");
        const windowsUserPath = ["C:", "Users", "engineer", "repo", "app.ts"].join("\\");
        const fakeApiKey = "sk-liveSecretToken987654321";
        const fakeGithubToken = "ghp_secretTokenValue1234567890";
        const fakeBearer = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload";
        const fakeEmail = "engineer@example-corp.test";

        const unsafeCases = [
          {
            expectedCode: "pii_email",
            secretSnippet: fakeEmail,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              rationale: `Contact ${fakeEmail} for details`,
              candidatePatchJson: { ok: true },
            },
          },
          {
            expectedCode: "secret_api_key",
            secretSnippet: fakeApiKey,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { env: { OPENAI_API_KEY: fakeApiKey } },
            },
          },
          {
            expectedCode: "secret_github_token",
            secretSnippet: fakeGithubToken,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { token: fakeGithubToken },
            },
          },
          {
            expectedCode: "secret_bearer_token",
            secretSnippet: fakeBearer,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { header: fakeBearer },
            },
          },
          {
            expectedCode: "local_path_macos",
            secretSnippet: macosUserPath,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { path: macosUserPath },
            },
          },
          {
            expectedCode: "local_path_linux",
            secretSnippet: linuxUserPath,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { path: linuxUserPath },
            },
          },
          {
            expectedCode: "local_path_windows",
            secretSnippet: windowsUserPath,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { path: windowsUserPath },
            },
          },
          {
            expectedCode: "private_ip_address",
            secretSnippet: "10.42.19.8",
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { endpoint: "http://10.42.19.8:8080/api" },
            },
          },
          {
            expectedCode: "private_host_identifier",
            secretSnippet: "staging-db.corp",
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { host: "staging-db.corp" },
            },
          },
          {
            expectedCode: "cross_project_raw_project_id",
            secretSnippet: PROJECT_ID,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "cross_project_sanitized" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { note: `Specific to ${PROJECT_ID}` },
            },
          },
          {
            expectedCode: "cross_project_raw_project_id",
            secretSnippet: PROJECT_ID,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { note: `Single-scope leak of ${PROJECT_ID}` },
            },
          },
          {
            expectedCode: "local_path_macos",
            secretSnippet: `file://${macosUserPath}`,
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: { uri: `file://${macosUserPath}` },
            },
          },
          {
            expectedCode: "secret_jwt_token",
            secretSnippet:
              "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
            input: {
              projectId: PROJECT_ID,
              requestedScope: "single_project" as const,
              targetRef: "prompts/a11y.v2",
              candidatePatchJson: {
                token:
                  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
              },
            },
          },
        ] as const;

        for (const testCase of unsafeCases) {
          const findings = scanProposalForSanitizationFindings(testCase.input);
          assert.isTrue(
            findings.some((finding) => finding.code === testCase.expectedCode),
            `Expected finding code ${testCase.expectedCode}`,
          );

          const exit = yield* Effect.exit(verifyProposalSanitization(testCase.input));
          const err = extractFailureError(exit);
          assert.isTrue(isImprovementError(err) && err.reason === "sanitization_failed");
          if (isImprovementError(err)) {
            assert.isTrue(err.message.includes(testCase.expectedCode));
            // Must NEVER echo raw secret values in error messages.
            assert.isFalse(
              err.message.includes(testCase.secretSnippet),
              `Error message leaked raw sensitive value for ${testCase.expectedCode}: ${err.message}`,
            );
          }
        }

        // R2-S4-20: Secret placed in a JSON object key must NOT be echoed in error locations.
        const secretKey = "sk-keyLeakSecretToken12345678";
        const keyLeakExit = yield* Effect.exit(
          verifyProposalSanitization({
            projectId: PROJECT_ID,
            requestedScope: "single_project",
            targetRef: "prompts/a11y.v2",
            candidatePatchJson: { [secretKey]: "benign-value" },
          }),
        );
        const keyLeakErr = extractFailureError(keyLeakExit);
        assert.isTrue(
          isImprovementError(keyLeakErr) && keyLeakErr.reason === "sanitization_failed",
        );
        if (isImprovementError(keyLeakErr)) {
          assert.isFalse(keyLeakErr.message.includes(secretKey));
          assert.match(keyLeakErr.message, /keyHash:[a-f0-9]{8}/);
        }
      }),
  );
});
