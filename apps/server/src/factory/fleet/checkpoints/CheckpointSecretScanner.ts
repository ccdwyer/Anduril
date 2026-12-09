import type { CheckpointOpenWait } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CheckpointPortError } from "../../c1/ports/CheckpointPort.ts";

export type SecretScanSurface = "turn_summary" | "open_wait" | "source_commit" | "diff";

export interface SecretScanFinding {
  readonly rule: string;
  readonly surface: SecretScanSurface;
  /** Redacted diagnostic hint — never echoes raw secret values. */
  readonly detail: string;
}

export interface SecretScanResult {
  readonly passed: boolean;
  readonly findings: ReadonlyArray<SecretScanFinding>;
}

export interface ScanCheckpointPayloadInput {
  readonly sourceCommit: string;
  readonly turnSummary: string;
  readonly openWaits: ReadonlyArray<Pick<CheckpointOpenWait, "unblocker">>;
  readonly uncommittedDiffBytes: Uint8Array;
}

interface PatternRule {
  readonly name: string;
  readonly regex: RegExp;
  readonly detail: string;
}

const TOKEN_AND_SECRET_RULES: ReadonlyArray<PatternRule> = [
  {
    name: "private_key_pem",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    detail: "PEM private key header detected",
  },
  {
    name: "aws_access_key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    detail: "AWS access key ID detected",
  },
  {
    name: "github_token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    detail: "GitHub personal access or fine-grained token detected",
  },
  {
    name: "expo_token",
    regex: /\bexpo_[A-Za-z0-9_-]{16,}\b/i,
    detail: "Expo access token detected",
  },
  {
    name: "stripe_key",
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
    detail: "Stripe API key detected",
  },
  {
    name: "openai_or_anthropic_key",
    regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
    detail: "Provider secret API key detected",
  },
  {
    name: "slack_token",
    regex:
      /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,})\b/,
    detail: "Slack token or webhook secret detected",
  },
  {
    name: "authorization_header",
    regex: /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/i,
    detail: "HTTP Authorization credential header detected",
  },
  {
    name: "bearer_token",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/,
    detail: "Bearer token credential detected",
  },
  {
    name: "npm_auth_token",
    regex: /_authToken\s*=\s*[^\s"'$]{8,}/,
    detail: "npm registry _authToken detected",
  },
  {
    name: "credential_url",
    regex:
      /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^/\s:@]+:[^/\s@]{6,}@/i,
    detail: "Connection URL with embedded password detected",
  },
  {
    name: "secret_key_assignment",
    regex:
      /\b(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|SIGNING_SECRET|WEBHOOK_SECRET|PASSWORD|PASSWD|EXPO_TOKEN|GITHUB_TOKEN|GH_TOKEN|STRIPE_SECRET_KEY|SLACK_BOT_TOKEN|AWS_SECRET_ACCESS_KEY|NPM_TOKEN|SENTRY_AUTH_TOKEN|BUGSNAG_AUTH_TOKEN)\s*[:=]\s*['"]?(?!\$\{|\$[A-Z_]|process\.env\.|REDACTED|CHANGEME|YOUR_|EXAMPLE|PLACEHOLDER|<)[A-Za-z0-9._~+/=-]{8,}['"]?/i,
    detail: "Known secret environment or config key assignment detected",
  },
];

// Matches `.env` files (and `.env.local`, `.env.production`, etc.) in diff headers while permitting `.env.example`, `.env.sample`, `.env.template`, `.env.dist`.
const DOTENV_DIFF_PATH_RE =
  /^(?:\+\+\+|---|diff --git)\s+[^\n]*(?:^|\/)\.env(?:\.([A-Za-z0-9_.-]+))?(?:\s|$)/gm;
const SAFE_DOTENV_SUFFIXES = new Set(["example", "sample", "template", "dist", "defaults"]);

// Matches private key or credential artifact files in diff headers.
const SECRET_FILE_DIFF_PATH_RE =
  /^(?:\+\+\+|---|diff --git)\s+[^\n]*(?:\/(?:id_rsa|id_ed25519|id_dsa|\.netrc|\.pypirc)|\.[a-z0-9_-]*\.(?:pem|p12|pfx|p8|jks|keystore)|\/[^/\s]+\.(?:pem|p12|pfx|p8|jks|keystore))(?:\s|$)/gim;

// High-entropy token detector scoped to secret-like identifiers to avoid false positives on git SHAs / lockfile hashes.
const SECRET_ASSIGNMENT_ENTROPY_RE =
  /\b([A-Za-z0-9_.-]*(?:secret|token|apikey|api_key|passwd|password|credential|private_key|auth)[A-Za-z0-9_.-]*)\s*[:=]\s*['"]?([A-Za-z0-9._~+/=-]{20,})['"]?/gi;

const HEX_ONLY_RE = /^[a-f0-9]{40,64}$/i;
const PLACEHOLDER_RE =
  /^(?:placeholder|example|dummy|sample|test[_-]?only|redacted|changeme|xxxx)/i;

const shannonEntropy = (value: string): number => {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
};

const scanSurfaceText = (
  text: string,
  surface: SecretScanSurface,
  findings: Array<SecretScanFinding>,
): void => {
  if (text.length === 0) return;

  for (const rule of TOKEN_AND_SECRET_RULES) {
    if (rule.regex.test(text)) {
      findings.push({
        rule: rule.name,
        surface,
        detail: rule.detail,
      });
    }
  }

  if (surface === "diff") {
    DOTENV_DIFF_PATH_RE.lastIndex = 0;
    for (
      let match = DOTENV_DIFF_PATH_RE.exec(text);
      match !== null;
      match = DOTENV_DIFF_PATH_RE.exec(text)
    ) {
      const suffix = match[1]?.toLowerCase();
      if (suffix === undefined || !SAFE_DOTENV_SUFFIXES.has(suffix)) {
        findings.push({
          rule: "dotenv_file_path",
          surface: "diff",
          detail: `Diff touches sensitive dotenv file (.env${suffix ? `.${suffix}` : ""})`,
        });
        break;
      }
    }

    SECRET_FILE_DIFF_PATH_RE.lastIndex = 0;
    if (SECRET_FILE_DIFF_PATH_RE.test(text)) {
      findings.push({
        rule: "secret_key_file_path",
        surface: "diff",
        detail: "Diff touches a private key or credential file",
      });
    }
  }

  SECRET_ASSIGNMENT_ENTROPY_RE.lastIndex = 0;
  for (
    let match = SECRET_ASSIGNMENT_ENTROPY_RE.exec(text);
    match !== null;
    match = SECRET_ASSIGNMENT_ENTROPY_RE.exec(text)
  ) {
    const keyName = match[1] ?? "secret";
    const candidate = match[2] ?? "";
    if (PLACEHOLDER_RE.test(candidate)) continue;
    // Skip pure 40/64-char hex commit/sha256 hashes unless already caught by explicit secret assignment rules.
    if (HEX_ONLY_RE.test(candidate)) continue;
    if (shannonEntropy(candidate) >= 3.8) {
      findings.push({
        rule: "high_entropy_secret",
        surface,
        detail: `High-entropy secret value assigned to '${keyName}'`,
      });
      break;
    }
  }
};

/**
 * Pure mandatory secret scanner for C1-4 cross-host checkpoints.
 * Scans manifest fields (`sourceCommit`, `turnSummary`, `openWaits[].unblocker`) and raw diff bytes.
 */
export const scanCheckpointPayload = (input: ScanCheckpointPayloadInput): SecretScanResult => {
  const findings: Array<SecretScanFinding> = [];
  scanSurfaceText(input.sourceCommit, "source_commit", findings);
  scanSurfaceText(input.turnSummary, "turn_summary", findings);
  for (const wait of input.openWaits) {
    scanSurfaceText(wait.unblocker, "open_wait", findings);
  }
  const diffText = new TextDecoder().decode(input.uncommittedDiffBytes);
  scanSurfaceText(diffText, "diff", findings);

  return {
    passed: findings.length === 0,
    findings,
  };
};

/** Effect helper that fails with `CheckpointPortError(reason: "checkpoint_secret_detected")` on any finding. */
export const assertCheckpointSecretFree = (
  input: ScanCheckpointPayloadInput,
  checkpointId?: string,
): Effect.Effect<void, CheckpointPortError> =>
  Effect.suspend(() => {
    const result = scanCheckpointPayload(input);
    if (result.passed) return Effect.void;
    const summary = result.findings.map((f) => `${f.rule}@${f.surface}`).join(", ");
    return Effect.fail(
      new CheckpointPortError({
        reason: "checkpoint_secret_detected",
        ...(checkpointId === undefined ? {} : { checkpointId }),
        message: `Checkpoint rejected by mandatory secret scanner before persistence (${summary}).`,
      }),
    );
  });

/** Effect service wrapper around the mandatory C1-4 checkpoint secret scanner. */
export class CheckpointSecretScanner extends Context.Service<
  CheckpointSecretScanner,
  {
    readonly scan: (input: ScanCheckpointPayloadInput) => SecretScanResult;
    readonly assertSecretFree: (
      input: ScanCheckpointPayloadInput,
      checkpointId?: string,
    ) => Effect.Effect<void, CheckpointPortError>;
  }
>()("t3/factory/fleet/checkpoints/CheckpointSecretScanner") {}

export const layer = Layer.succeed(
  CheckpointSecretScanner,
  CheckpointSecretScanner.of({
    scan: scanCheckpointPayload,
    assertSecretFree: assertCheckpointSecretFree,
  }),
);
