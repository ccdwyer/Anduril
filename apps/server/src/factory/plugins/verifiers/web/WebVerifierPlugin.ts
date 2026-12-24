// oxlint-disable effecttsgo/node-builtin-import -- Reads git HEAD, computes SHA-256 digests, and serves immutable candidate build directories on loopback.
import { resolveGit, gitEnvironment } from "../../../verification/TrustedTools.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  ArtifactBinding,
  ArtifactId,
  BlockedCause,
  CriterionSpec,
} from "@t3tools/contracts/factoryEvidence";
import {
  parsePersonLook,
  parseWebExpectation,
  webStepSentence,
  briefNamesAction,
  briefSuggestsRemoval,
} from "@t3tools/contracts/factoryIdeation";
import type {
  PluginManifest,
  VerifierCriterionObservation,
  VerifierRunInput,
  VerifierRunOutput,
  WebVerifierPresetConfig,
} from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  ArtifactStorePort,
  type ArtifactStoreError,
} from "../../../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort, type VerdictPortError } from "../../../evidence/verdicts/VerdictPort.ts";
import { completePng } from "../../../evidence/artifacts/ReadableProof.ts";
import { B2_TEMPLATE_REFS } from "../../../verification/templates/b2Templates.ts";
import {
  checkVisibleText,
  evaluateReviewNote,
  missingScreenshot,
  noCheck,
  parseButtonAction,
  parseVisibleAssertion,
  RecordedScreenText,
  recordedScreenText,
  reviewFailure,
  validReviewTargets,
  validAssertionCount,
  type ScreenText,
} from "../VerifierAssertions.ts";
import {
  WEB_VERIFIER_MANIFEST,
  WEB_VERIFIER_PLUGIN_NAME,
  WEB_VERIFIER_PLUGIN_VERSION,
} from "./manifest.ts";
import {
  httpRedactionPolicy,
  type HttpRedactionPolicy,
  redactUrl,
  redactUrlsInText,
} from "../../../evidence/HttpDiagnostics.ts";
import { isBlank } from "./InkCheck.ts";
import { WebAccountProvider, type WebAccountProviderError } from "./WebAccountProvider.ts";
import { WebBrowserDriver, type WebBrowserPageObservation } from "./WebBrowserDriver.ts";

export class WebVerifierError extends Schema.TaggedError<WebVerifierError>()("WebVerifierError", {
  reason: Schema.Literals([
    "invalid_preset",
    "target_inspection_failed",
    "build_digest_mismatch",
    "port_error",
  ]),
  message: Schema.String,
}) {}

export interface WebTargetIdentity {
  readonly headRevision: string;
  readonly buildId: string;
}

/**
 * Inspects the built web target repository to confirm the live git `headRevision` and `buildId`
 * match the requested build before running any verification checks.
 */
export class WebTargetInspector extends Context.Service<
  WebTargetInspector,
  {
    readonly inspectTarget: (input: {
      readonly repoPath: string;
      readonly originalRepo?: string | undefined;
      readonly preset: WebVerifierPresetConfig;
      readonly buildDir?: string;
    }) => Effect.Effect<WebTargetIdentity, WebVerifierError>;
  }
>()("t3/factory/plugins/verifiers/web/WebVerifierPlugin/WebTargetInspector") {}

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sha256Text = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

export interface WebAnnotationRegion {
  readonly x: number;
  readonly y: number;
  readonly width?: number;
  readonly height?: number;
}

export interface WebAnnotationMark {
  readonly markId: string;
  readonly note: string;
  /** Fractions of the annotated screenshot. */
  readonly region?: WebAnnotationRegion;
  /** Page text of the screenshot the reviewer marked, or why it could not be read. */
  readonly annotatedScreen?: ScreenText | string;
  readonly criterionId?: string;
  readonly reviewId?: string;
}

export type WebMarkDispositionStatus = "changed" | "unchanged" | "unchecked";

export interface WebMarkDisposition {
  readonly markId: string;
  readonly reviewId?: string;
  readonly criterionId?: string;
  readonly status: WebMarkDispositionStatus;
  readonly reason: string;
}

export type WebMarkEvaluator = (
  marks: ReadonlyArray<WebAnnotationMark>,
  observation: WebBrowserPageObservation,
  criterion: CriterionSpec,
) => ReadonlyArray<WebMarkDisposition>;

// Every driver's page URL and error lines pass through redaction before they become evidence.
const redactObservedHttp = (
  observation: WebBrowserPageObservation,
  redaction: HttpRedactionPolicy,
): WebBrowserPageObservation => ({
  ...observation,
  url: redactUrl(observation.url, redaction) ?? "",
  consoleErrors: observation.consoleErrors.map((line) => redactUrlsInText(line, redaction)),
  networkErrors: observation.networkErrors.map((line) => redactUrlsInText(line, redaction)),
});

const ConsoleArtifactPayload = Schema.Struct({
  url: Schema.String,
  httpStatus: Schema.Number,
  buildDigest: Schema.optional(Schema.String),
  assertionsExecuted: Schema.optional(Schema.Number),
  sequence: Schema.optional(
    Schema.Struct({
      expectation: Schema.String,
      completed: Schema.Array(Schema.String),
      controlMs: Schema.Number,
      matched: Schema.Boolean,
      failure: Schema.optional(Schema.String),
      anchor: Schema.optional(Schema.String),
      afterReload: Schema.optional(Schema.Boolean),
      screenshotIds: Schema.Array(Schema.String),
    }),
  ),
  buttonAction: Schema.optional(
    Schema.Struct({
      button: Schema.String,
      present: Schema.String,
      alreadyVisible: Schema.Boolean,
      shownWithoutAction: Schema.optional(Schema.Boolean),
      resultWaitMs: Schema.optional(Schema.Number),
      buttonVisible: Schema.optional(Schema.Boolean),
      buttonDisabled: Schema.optional(Schema.Boolean),
      resultVisible: Schema.Boolean,
      visibleAfterReload: Schema.optional(Schema.Boolean),
      screenshotIds: Schema.Array(Schema.String),
    }),
  ),
  consoleErrors: Schema.Array(Schema.String),
  networkErrors: Schema.Array(Schema.String),
  layoutIssues: Schema.Array(Schema.String),
  /** Page text of the final screenshot, so a later revision can compare a review mark with it. */
  screenText: Schema.optional(RecordedScreenText),
  markDispositions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        markId: Schema.String,
        reviewId: Schema.optional(Schema.String),
        criterionId: Schema.optional(Schema.String),
        status: Schema.Literals(["changed", "unchanged", "unchecked"]),
        reason: Schema.String,
      }),
    ),
  ),
});
const encodeConsoleArtifactJson = Schema.encodeSync(Schema.fromJsonString(ConsoleArtifactPayload));
export { recordedScreenText };

export const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".apng": "image/apng",
  ".bmp": "image/bmp",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".vtt": "text/vtt; charset=utf-8",
  ".pdf": "application/pdf",
  ".xml": "application/xml",
  ".webmanifest": "application/manifest+json",
};

export interface CandidateBuildFileEntry {
  readonly relPath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface CandidateBuildDigestResult {
  readonly realBuildDir: string;
  readonly digest: string;
  readonly buildId: string;
  readonly fileCount: number;
  readonly files: ReadonlyMap<string, CandidateBuildFileEntry>;
}

/**
 * Computes a deterministic SHA-256 manifest digest for every regular file inside `buildDir`
 * (rejecting links and special files). Returns `null` if `buildDir` is missing or empty.
 */
export const computeBuildDirectoryDigest = async (
  buildDir: string,
): Promise<CandidateBuildDigestResult | null> => {
  let realBuildDir: string;
  try {
    realBuildDir = await NodeFSP.realpath(buildDir);
    const stat = await NodeFSP.lstat(buildDir);
    if (!stat.isDirectory()) return null;
  } catch {
    return null;
  }

  const files = new Map<string, CandidateBuildFileEntry>();
  const walk = async (dir: string): Promise<void> => {
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const realEntry = NodePath.join(dir, entry.name);
      const stat = await NodeFSP.lstat(realEntry);
      if (stat.isDirectory()) {
        await walk(realEntry);
      } else {
        if (!stat.isFile() || stat.nlink !== 1)
          throw new Error("Build output requires independent regular files.");
        const relPath = NodePath.relative(realBuildDir, realEntry).split(NodePath.sep).join("/");
        const content = await NodeFSP.readFile(realEntry);
        files.set(relPath, {
          relPath,
          sha256: sha256Hex(content),
          bytes: content.byteLength,
        });
      }
    }
  };

  await walk(realBuildDir);
  if (files.size === 0) return null;

  const sortedPaths = Array.from(files.keys()).sort();
  const manifestHash = NodeCrypto.createHash("sha256");
  for (const relPath of sortedPaths) {
    const entry = files.get(relPath)!;
    manifestHash.update(relPath);
    manifestHash.update("\0");
    manifestHash.update(entry.sha256);
    manifestHash.update("\0");
    manifestHash.update(String(entry.bytes));
    manifestHash.update("\n");
  }
  const digest = manifestHash.digest("hex");
  return {
    realBuildDir,
    digest,
    buildId: `web-build:${digest.slice(0, 24)}`,
    fileCount: files.size,
    files,
  };
};

export interface ServedCandidateBuild {
  readonly url: string;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly buildDir: string;
  readonly digest: string;
  readonly fileCount: number;
  readonly close: () => Effect.Effect<void>;
}

const normalizeExpectedDigest = (raw: string): string => {
  const trimmed = raw.trim();
  return trimmed.startsWith("sha256:") ? trimmed.slice("sha256:".length) : trimmed;
};

/**
 * Verifies the candidate static build directory's SHA-256 manifest matches `expectedDigest`
 * BEFORE serving it on an ephemeral `127.0.0.1:0` loopback HTTP server strictly scoped inside
 * `buildDir` and automatically closed via `Effect.acquireRelease`. Re-checks every served file's
 * SHA-256 against the initial verified manifest so mid-run tampering is refused.
 */
export const serveCandidateBuildDir: (
  buildDir: string,
  expectedDigest: string,
  port?: number,
  isActive?: () => Promise<boolean>,
) => Effect.Effect<ServedCandidateBuild, WebVerifierError, Scope.Scope> = Effect.fn(
  "WebVerifierPlugin.serveCandidateBuildDir",
)(function* (
  buildDir: string,
  expectedDigest: string,
  port = 0,
  isActive?: () => Promise<boolean>,
) {
  const normalizedExpected = normalizeExpectedDigest(expectedDigest);
  if (normalizedExpected.length === 0) {
    return yield* new WebVerifierError({
      reason: "build_digest_mismatch",
      message: "Expected candidate build digest must be a non-empty SHA-256 or web-build ID.",
    });
  }

  const computed = yield* Effect.tryPromise({
    try: () => computeBuildDirectoryDigest(buildDir),
    catch: (cause) =>
      new WebVerifierError({
        reason: "build_digest_mismatch",
        message: `Failed to compute digest for candidate build directory "${buildDir}": ${String(cause)}`,
      }),
  });
  if (computed === null) {
    return yield* new WebVerifierError({
      reason: "build_digest_mismatch",
      message: `Candidate build directory "${buildDir}" does not exist or contains no files.`,
    });
  }

  const digestMatches =
    computed.digest === normalizedExpected || computed.buildId === normalizedExpected;
  if (!digestMatches) {
    return yield* new WebVerifierError({
      reason: "build_digest_mismatch",
      message: `Candidate build directory digest mismatch for "${buildDir}": expected "${expectedDigest}", observed "${computed.digest}" (${computed.buildId}).`,
    });
  }

  const acquired = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
          (resolve, reject) => {
            const server = NodeHttp.createServer((req, res) => {
              void (async () => {
                const address = server.address();
                if (
                  !address ||
                  typeof address === "string" ||
                  req.headers.host !== `127.0.0.1:${address.port}`
                ) {
                  res.writeHead(403);
                  res.end("Forbidden");
                  return;
                }
                const method = req.method ?? "GET";
                if (method !== "GET" && method !== "HEAD") {
                  res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Method Not Allowed");
                  return;
                }
                const rawUrl = req.url ?? "/";
                let pathname: string;
                let search: string;
                try {
                  const requested = new URL(rawUrl, "http://127.0.0.1");
                  pathname = decodeURIComponent(requested.pathname);
                  search = requested.search;
                } catch {
                  res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Bad Request");
                  return;
                }
                if (pathname.includes("\0")) {
                  res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Forbidden");
                  return;
                }

                const trimmedRel = pathname.replace(/^\/+/, "");
                const normalizedRel = NodePath.posix
                  .normalize(`/${trimmedRel}`)
                  .replace(/^\/+/, "");
                const candidatePath = NodePath.resolve(computed.realBuildDir, normalizedRel);
                if (
                  candidatePath !== computed.realBuildDir &&
                  !candidatePath.startsWith(`${computed.realBuildDir}${NodePath.sep}`)
                ) {
                  res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Forbidden");
                  return;
                }

                let targetFile = candidatePath;
                try {
                  const stat = await NodeFSP.stat(targetFile);
                  if (stat.isDirectory()) {
                    targetFile = NodePath.join(targetFile, "index.html");
                  }
                } catch {
                  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Not Found");
                  return;
                }

                let realTarget: string;
                try {
                  realTarget = await NodeFSP.realpath(targetFile);
                } catch {
                  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Not Found");
                  return;
                }

                if (
                  realTarget !== computed.realBuildDir &&
                  !realTarget.startsWith(`${computed.realBuildDir}${NodePath.sep}`)
                ) {
                  res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Forbidden");
                  return;
                }

                const relPosix = NodePath.relative(computed.realBuildDir, realTarget)
                  .split(NodePath.sep)
                  .join("/");
                const manifestEntry = computed.files.get(relPosix);
                if (manifestEntry === undefined || realTarget !== targetFile) {
                  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Not Found");
                  return;
                }

                const bytes = await NodeFSP.readFile(realTarget);
                if (isActive && !(await isActive())) {
                  res.writeHead(410, { "Cache-Control": "no-store" });
                  res.end();
                  return;
                }
                if (targetFile !== candidatePath && !pathname.endsWith("/")) {
                  // A page in a folder finds its files only below the folder's own address. Built
                  // from the cleaned path, so it cannot start with "//" and leave this site.
                  const folder = normalizedRel.split("/").map(encodeURIComponent).join("/");
                  res.writeHead(302, {
                    Location: `/${folder}/${search}`,
                    "Cache-Control": "no-store",
                  });
                  res.end();
                  return;
                }
                if (sha256Hex(bytes) !== manifestEntry.sha256) {
                  res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
                  res.end("Candidate build integrity violation");
                  return;
                }

                const ext = NodePath.extname(realTarget).toLowerCase();
                const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
                res.writeHead(200, {
                  "Content-Type": contentType,
                  "Content-Length": String(bytes.byteLength),
                  "Cache-Control": "no-store",
                  "X-Content-Type-Options": "nosniff",
                  "X-Candidate-Digest": computed.digest,
                });
                if (method === "HEAD") {
                  res.end();
                } else {
                  res.end(bytes);
                }
              })().catch(() => {
                if (!res.headersSent) {
                  res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
                }
                res.end("Internal Server Error");
              });
            });

            server.once("error", reject);
            server.listen(port, "127.0.0.1", () => {
              const address = server.address();
              if (address !== null && typeof address === "object") {
                resolve({ server, port: address.port });
              } else {
                server.close();
                reject(new Error("Failed to bind ephemeral 127.0.0.1 port for candidate build."));
              }
            });
          },
        ),
      catch: (cause) =>
        new WebVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to start immutable candidate build server for "${buildDir}": ${String(cause)}`,
        }),
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ).pipe(Effect.ignore),
  );

  const close = () =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          acquired.server.close(() => resolve());
        }),
    ).pipe(Effect.ignore);

  return {
    url: `http://127.0.0.1:${acquired.port}/`,
    host: "127.0.0.1" as const,
    port: acquired.port,
    buildDir: computed.realBuildDir,
    digest: computed.digest,
    fileCount: computed.fileCount,
    close,
  };
});

const execGitRevParseHead = (repoPath: string, original = repoPath): Promise<string> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      resolveGit([repoPath, original]),
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "rev-parse", "HEAD"],
      {
        cwd: repoPath,
        timeout: 10_000,
        env: gitEnvironment,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`${error.message}${stderr ? ` (${stderr.trim()})` : ""}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });

export const computeDirectoryBuildId = async (repoPath: string): Promise<string | null> =>
  (await computeBuildDirectoryDigest(NodePath.join(repoPath, "dist")))?.buildId ?? null;

export const layerLiveWebTargetInspector = Layer.succeed(WebTargetInspector, {
  inspectTarget: Effect.fn("WebTargetInspector.live.inspectTarget")(function* ({
    repoPath,
    originalRepo,
    buildDir,
  }) {
    const headRevision = yield* Effect.tryPromise({
      try: () => execGitRevParseHead(repoPath, originalRepo),
      catch: (cause) =>
        new WebVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to read git HEAD in ${repoPath}: ${String(cause)}`,
        }),
    });
    const buildId = yield* Effect.tryPromise({
      try: async () =>
        (await computeBuildDirectoryDigest(buildDir ?? NodePath.join(repoPath, "dist")))?.buildId ??
        null,
      catch: (cause) =>
        new WebVerifierError({
          reason: "target_inspection_failed",
          message: `Failed to compute web buildId in ${repoPath}: ${String(cause)}`,
        }),
    });
    if (buildId === null) {
      // S1-14: Missing dist/ must never fall back to package.json; return empty buildId so verify blocks with build_mismatch.
      return { headRevision, buildId: "" };
    }
    return { headRevision, buildId };
  }),
});

export const layerFakeWebTargetInspector = (
  inspect: (input: {
    readonly repoPath: string;
    readonly preset: WebVerifierPresetConfig;
  }) => WebTargetIdentity | Effect.Effect<WebTargetIdentity, WebVerifierError>,
) =>
  Layer.succeed(WebTargetInspector, {
    inspectTarget: Effect.fn("WebTargetInspector.fake.inspectTarget")(function* (input) {
      const result = inspect(input);
      if (Effect.isEffect(result)) {
        return yield* result;
      }
      return result;
    }),
  });

export interface WebCriterionEvaluationResult {
  readonly verdict: "pass" | "fail" | "blocked";
  readonly executed: boolean;
  readonly assertionsExecuted?: number | undefined;
  readonly expectedSummary: string;
  readonly observedSummary: string;
  readonly blockedCause: BlockedCause | null;
}

export type WebCriterionEvaluator = (
  criterion: CriterionSpec,
  observation: WebBrowserPageObservation,
) => WebCriterionEvaluationResult;

/**
 * Default deterministic evaluator for a web criterion against a rendered page observation.
 * Checks zero-assertion guard, HTTP errors, console/network/layout errors, and quoted text
 * expectations directly from the frozen criterion (never builder notes).
 */
/** What a passing text check does not cover, stated with every pass so it is not read as covering it. */
const WEB_TEXT_CHECK_LIMITS =
  "Not covered: words inside images, canvases inside closed shadow roots or drawn with OffscreenCanvas, and layers that @layer rules keep out of hit testing.";

export const evaluateWebCriterionObservation: WebCriterionEvaluator = (criterion, observation) => {
  if (
    !Number.isInteger(observation.httpStatus) ||
    (observation.httpStatus !== 0 &&
      (observation.httpStatus < 100 || observation.httpStatus > 599)) ||
    (observation.assertionsExecuted !== undefined &&
      !validAssertionCount(observation.assertionsExecuted))
  ) {
    return noCheck(criterion, "No check completed. Review the verifier setup and retry.");
  }

  const failures: Array<string> = [];
  // S1-05: Treat 0 (null response), 3xx, 4xx, and 5xx HTTP responses as failures.
  if (observation.httpStatus < 200 || observation.httpStatus >= 300) {
    failures.push(`HTTP status ${observation.httpStatus}`);
  }
  if (observation.consoleErrors.length > 0) {
    failures.push(`console errors: ${observation.consoleErrors.join("; ")}`);
  }
  if (observation.networkErrors.length > 0) {
    failures.push(`network errors: ${observation.networkErrors.join("; ")}`);
  }
  if (observation.layoutIssues.length > 0) {
    failures.push(`layout issues: ${observation.layoutIssues.join("; ")}`);
  }

  // The page check is all a computer can do here. The build still waits for a person's judgment.
  const look = parsePersonLook(criterion.expectationText);
  if (look !== null) {
    if (!observation.screenshotPng?.byteLength) return missingScreenshot(criterion);
    if (!observation.visibleText.trim()) {
      const blank = isBlank(observation.screenshotPng);
      if (blank) failures.push("the page is empty");
      if (blank === undefined && !failures.length)
        return noCheck(
          criterion,
          "No check completed. The page shows no text and its screenshot could not be read. Retry.",
        );
    }
    return {
      verdict: failures.length ? "fail" : "pass",
      executed: true,
      assertionsExecuted: 1,
      expectedSummary: criterion.expectationText,
      observedSummary: failures.length
        ? `Observed failure at ${observation.url}: ${failures.join(" | ")}.`
        : `The page opened without errors at ${observation.url} (HTTP ${observation.httpStatus}, 0 console/network/layout errors, title="${observation.title}"). The computer did not check the change itself. A person has to look for: ${look}`,
      blockedCause: null,
    };
  }

  const check = parseWebExpectation(criterion.expectationText);
  if (check) {
    const {
      text,
      sequence: { steps, gone, reload },
    } = check;
    const receipt = observation.sequence;
    if (receipt?.failure && receipt.expectation === criterion.expectationText)
      failures.push(receipt.failure);
    if (receipt && failures.length) {
      if (!observation.screenshotPng?.byteLength) return missingScreenshot(criterion);
      return {
        verdict: "fail",
        executed: true,
        assertionsExecuted: observation.assertionsExecuted,
        expectedSummary: criterion.expectationText,
        observedSummary: [...receipt.completed, ...failures].join(" "),
        blockedCause: null,
      };
    }
    const count = steps.length + Number(reload && receipt?.matched);
    if (
      !receipt ||
      receipt.expectation !== criterion.expectationText ||
      !Number.isSafeInteger(receipt.controlMs) ||
      receipt.controlMs <= 0 ||
      receipt.completed.length !== steps.length ||
      steps.some((step, i) => receipt.completed[i] !== webStepSentence(step, true)) ||
      typeof receipt.matched !== "boolean" ||
      (reload && receipt.matched && typeof receipt.afterReload !== "boolean") ||
      observation.assertionsExecuted !== count + 1
    )
      return noCheck(criterion, "The recorded steps or control do not match this check.");
    if (
      observation.actionScreenshots?.length !== count ||
      observation.actionScreenshots.some((shot) => !shot.byteLength) ||
      !observation.screenshotPng?.byteLength
    )
      return missingScreenshot(criterion);
    if (
      !observation.visibleText.trim() ||
      (gone && (!receipt.anchor?.trim() || !observation.visibleText.includes(receipt.anchor)))
    )
      return noCheck(criterion, "The original page could not be confirmed after the steps.");
    const undecided = checkVisibleText(
      gone ? { present: receipt.anchor!, absent: text } : { present: text },
      observation.visibleText,
      failures,
      observation.generatedLabels,
      { unjudged: observation.unjudgedText, drawnCanvas: observation.drawnCanvas ?? false },
    );
    if (undecided.length) return noCheck(criterion, undecided.join(" "));
    const passed =
      receipt.matched && (!reload || receipt.afterReload === true) && failures.length === 0;
    const seen = passed
      ? gone
        ? "was gone"
        : "was shown"
      : gone
        ? "was still shown"
        : "was not shown";
    return {
      verdict: passed ? "pass" : "fail",
      executed: true,
      assertionsExecuted: count + 1,
      expectedSummary: criterion.expectationText,
      observedSummary: `${receipt.completed.join(" ")} "${text}" ${seen}${reload && receipt.matched ? " after reload" : ""}.${gone ? ` "${receipt.anchor}" stayed visible.` : ""}`,
      blockedCause: null,
    };
  }
  const action = parseButtonAction(criterion.expectationText);
  const assertion = action ?? parseVisibleAssertion(criterion.expectationText);
  if (!assertion || ("health" in assertion && assertion.health === "crashes")) {
    return noCheck(
      criterion,
      "Unsupported web assertion. Use Page displays a quoted label, optionally followed by an exclusion, or a named button action.",
    );
  }
  if (action) {
    const receipt = observation.buttonAction;
    if (
      receipt?.button === action.button &&
      receipt.present === action.present &&
      (receipt.alreadyVisible || receipt.shownWithoutAction)
    )
      return {
        ...noCheck(
          criterion,
          `"${action.present}" appeared without clicking "${action.button}", so the click cannot be credited with it.`,
        ),
        blockedCause: "result_without_click",
      };
    if (
      !receipt ||
      receipt.button !== action.button ||
      receipt.present !== action.present ||
      receipt.buttonVisible === undefined ||
      receipt.alreadyVisible !== false
    ) {
      return noCheck(criterion, "No matching button transition from an initially absent result.");
    }
    if (action.reload && receipt.resultVisible && receipt.visibleAfterReload === undefined) {
      return noCheck(criterion, "No reload observation was recorded for the requested transition.");
    }
    const observations = action.reload && receipt.resultVisible ? 3 : 2;
    if (
      !Number.isSafeInteger(observation.assertionsExecuted) ||
      (observation.assertionsExecuted ?? 0) < observations
    ) {
      return noCheck(criterion, "The recorded checks do not cover the requested transition.");
    }
    if (
      observation.actionScreenshots?.length !== observations - 1 ||
      observation.actionScreenshots.some((shot) => shot.byteLength === 0) ||
      !observation.screenshotPng?.byteLength
    ) {
      return missingScreenshot(criterion);
    }
    if (action.reload && receipt.visibleAfterReload === false) {
      failures.push(`expected label "${action.present}" was lost after reload`);
    }
    if (receipt.buttonVisible === false) {
      failures.push(`Expected button "${action.button}" was not visible.`);
    } else if (receipt.buttonDisabled) {
      failures.push(`"${action.button}": Disabled`);
    } else if (!receipt.resultVisible) {
      failures.push(
        receipt.resultWaitMs === undefined
          ? `expected label "${action.present}" did not appear after clicking "${action.button}"`
          : `expected label "${action.present}" did not appear within ${receipt.resultWaitMs / 1000} seconds of clicking "${action.button}"`,
      );
    }
  }
  const undecided = checkVisibleText(
    assertion,
    observation.visibleText,
    failures,
    observation.generatedLabels,
    { unjudged: observation.unjudgedText, drawnCanvas: observation.drawnCanvas ?? false },
  );
  if (undecided.length > 0 && failures.length === 0) return noCheck(criterion, undecided.join(" "));
  failures.push(...undecided.map((reason) => `not checked: ${reason}`));
  const assertionsExecuted =
    "button" in assertion
      ? observation.assertionsExecuted
      : 1 + Number(!!assertion.absent) + Number(!!assertion.health);

  const scope =
    !action && (briefNamesAction(criterion.title) || briefSuggestsRemoval(criterion.title))
      ? "This check only looked for text. No button was pressed. "
      : "";
  if (failures.length > 0) {
    return {
      verdict: "fail",
      executed: true,
      assertionsExecuted,
      expectedSummary: criterion.expectationText,
      observedSummary: `${scope}Observed failure at ${observation.url}: ${failures.join(" | ")}.`,
      blockedCause: null,
    };
  }

  return {
    verdict: "pass",
    executed: true,
    assertionsExecuted,
    expectedSummary: criterion.expectationText,
    observedSummary: `${scope}${action ? `Pressed "${action.button}". ` : ""}"${assertion.present}" was shown${action?.reload ? " after reload" : ""}. Verified at ${observation.url} (${action ? "button transition" : "visible text"}, HTTP ${observation.httpStatus}, 0 console/network/layout errors, title="${observation.title}"). ${WEB_TEXT_CHECK_LIMITS}`,
    blockedCause: null,
  };
};

/**
 * Deterministic per-mark re-verification evaluator for PM screenshot annotation marks
 * (`changed | unchanged | unchecked`), following DC `_verifier_marks.md` with an explicit finding for each mark.
 */
const evaluateWebMarkDispositions: WebMarkEvaluator = (marks, observation, criterion) => {
  const combinedObserved = observation.visibleText.trim();
  const hasObservedContent = combinedObserved.length > 0;

  return marks.map((mark): WebMarkDisposition => {
    const base = {
      markId: mark.markId,
      ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
      criterionId: mark.criterionId ?? criterion.criterionId,
    };
    if (!hasObservedContent || observation.httpStatus < 200 || observation.httpStatus >= 300) {
      return {
        ...base,
        status: "unchecked",
        reason: `Page at ${observation.url} (HTTP ${observation.httpStatus}) had no observable content to evaluate mark ${mark.markId}.`,
      };
    }

    const annotated = mark.annotatedScreen ?? "The reviewed screenshot's page text was not loaded.";
    const place =
      typeof annotated === "string"
        ? annotated
        : !mark.region
          ? "The mark has no place on the reviewed screenshot."
          : !observation.screenText
            ? "This revision's page text positions were not captured."
            : { region: mark.region, annotated, current: observation.screenText };
    return {
      ...base,
      ...evaluateReviewNote(
        mark.note,
        combinedObserved,
        observation.buttonLabels,
        observation.generatedLabels,
        place,
        marks.filter((other) => other !== mark && other.reviewId === mark.reviewId),
      ),
    };
  });
};

export interface VerifyWebRunInput extends VerifierRunInput {
  readonly originalRepo?: string;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly evaluator?: WebCriterionEvaluator;
  /** Optional immutable candidate build directory to verify digest & serve on an ephemeral loopback port. */
  readonly candidateBuildDir?: string;
  /** Expected SHA-256 (or `web-build:...`) digest for `candidateBuildDir`. */
  readonly candidateBuildDigest?: string;
  /** Optional PM screenshot annotation marks to re-verify on this revision. */
  readonly marks?: ReadonlyArray<WebAnnotationMark>;
  readonly markEvaluator?: WebMarkEvaluator;
}

export interface VerifyWebRunOutput extends VerifierRunOutput {
  /** Per-mark re-verification dispositions when PM annotation `marks` were supplied. */
  readonly markDispositions?: ReadonlyArray<WebMarkDisposition>;
}

/**
 * B2-5 Independent Web Verifier Plugin (`factory.verifier.web`).
 * Verifies head/build identity, optionally serves an immutable digest-checked candidate build
 * directory on `127.0.0.1:0`, records 8-field artifacts, and submits verdicts without touching OutboundDispatcher.
 */
export class WebVerifierPlugin extends Context.Service<
  WebVerifierPlugin,
  {
    readonly manifest: PluginManifest;
    readonly verify: (
      input: VerifyWebRunInput,
    ) => Effect.Effect<VerifyWebRunOutput, WebVerifierError>;
  }
>()("t3/factory/plugins/verifiers/web/WebVerifierPlugin") {}

const mapPortError = (err: ArtifactStoreError | VerdictPortError | WebAccountProviderError) =>
  new WebVerifierError({
    reason: "port_error",
    message: err.message,
  });

const make = Effect.gen(function* () {
  const artifactStore = yield* ArtifactStorePort;
  const verdictPort = yield* VerdictPort;
  const browserDriver = yield* WebBrowserDriver;
  const accountProvider = yield* WebAccountProvider;
  const targetInspector = yield* WebTargetInspector;

  const uncheckedDispositionsForMarks = (
    marks: ReadonlyArray<WebAnnotationMark> | undefined,
    reason: string,
  ): ReadonlyArray<WebMarkDisposition> | undefined => {
    if (marks === undefined || marks.length === 0) return undefined;
    return marks.map((mark) => ({
      markId: mark.markId,
      ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
      ...(mark.criterionId !== undefined ? { criterionId: mark.criterionId } : {}),
      status: "unchecked" as const,
      reason,
    }));
  };

  const submitBlockedForAll = Effect.fn("WebVerifierPlugin.submitBlockedForAll")(function* (
    input: VerifyWebRunInput,
    criteria: ReadonlyArray<CriterionSpec>,
    cause: BlockedCause,
    observedSummary: string,
    recordedAtMs: number,
  ) {
    const observations: Array<VerifierCriterionObservation> = [];
    for (const criterion of criteria) {
      yield* verdictPort
        .submit({
          criterionId: criterion.criterionId,
          requestId: input.requestId,
          runId: input.runId,
          attemptId: input.attemptId,
          intentRevision: input.intentRevision,
          headRevision: input.headRevision,
          buildId: input.buildId,
          pluginName: WEB_VERIFIER_PLUGIN_NAME,
          pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
          verdict: "blocked",
          executed: false,
          expectedSummary: criterion.expectationText,
          observedSummary,
          blockedCause: cause,
          artifactIds: [],
          recordedAtMs,
        })
        .pipe(Effect.mapError(mapPortError));
      observations.push({
        criterionId: criterion.criterionId,
        expected: criterion.expectationText,
        observed: observedSummary,
        verdict: "blocked",
        executed: false,
        blockedCause: cause,
        artifactIds: [],
      });
    }
    const markDispositions = uncheckedDispositionsForMarks(input.marks, observedSummary);
    return {
      pluginName: WEB_VERIFIER_PLUGIN_NAME,
      pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
      platform: "web" as const,
      headRevision: input.headRevision,
      buildId: input.buildId,
      templateRef: TrimmedNonEmptyString.make(B2_TEMPLATE_REFS.verifier),
      observations,
      recordedAtMs,
      ...(markDispositions !== undefined ? { markDispositions } : {}),
    } satisfies VerifyWebRunOutput;
  });

  const verify = Effect.fn("WebVerifierPlugin.verify")(function* (input: VerifyWebRunInput) {
    if (input.preset.platform !== "web") {
      return yield* new WebVerifierError({
        reason: "invalid_preset",
        message: `WebVerifierPlugin requires a web preset, received platform "${input.preset.platform}".`,
      });
    }
    const preset = input.preset;
    const redaction = httpRedactionPolicy(preset.httpDiagnostics);
    const webCriteria = input.criteria.filter((criterion) => criterion.platform === "web");
    const recordedAtMs = yield* Clock.currentTimeMillis;
    if (!validReviewTargets(input.marks, webCriteria)) {
      return yield* submitBlockedForAll(
        input,
        webCriteria,
        "no_check_executed",
        "Review marks must each identify a single matching criterion and have unique ids.",
        recordedAtMs,
      );
    }

    // 1. Verify target git headRevision & buildId match requested head before running any check.
    const actualTarget = yield* targetInspector.inspectTarget({
      repoPath: input.repoPath,
      originalRepo: input.originalRepo,
      preset,
      ...(input.candidateBuildDir ? { buildDir: input.candidateBuildDir } : {}),
    });
    if (actualTarget.headRevision !== input.headRevision) {
      return yield* submitBlockedForAll(
        input,
        webCriteria,
        "head_mismatch",
        `Target git head mismatch: expected ${input.headRevision}, observed ${actualTarget.headRevision}.`,
        recordedAtMs,
      );
    }
    if (actualTarget.buildId.length === 0 || actualTarget.buildId !== input.buildId) {
      return yield* submitBlockedForAll(
        input,
        webCriteria,
        "build_mismatch",
        actualTarget.buildId.length === 0
          ? `Target web build output dist/ is missing in ${input.repoPath}; refusing to verify unbuilt target.`
          : `Target web buildId mismatch: expected ${input.buildId}, observed ${actualTarget.buildId}.`,
        recordedAtMs,
      );
    }

    // 2. Prepare pluggable account provider (defaults to no-op for public apps).
    const accountExit = yield* Effect.result(
      accountProvider.prepare({
        config: preset.accountProvider,
        login: preset.login,
        repoPath: input.repoPath,
        originalRepo: input.originalRepo,
        ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
      }),
    );
    if (accountExit._tag === "Failure") {
      return yield* submitBlockedForAll(
        input,
        webCriteria,
        "driver_unavailable",
        redactUrlsInText(
          `Account provider preparation failed: ${accountExit.failure.message}`,
          redaction,
        ),
        recordedAtMs,
      );
    }
    const accountContext = accountExit.success;

    return yield* Effect.scoped(
      Effect.gen(function* () {
        // 2b. When an immutable candidateBuildDir + digest are provided, verify digest & serve on 127.0.0.1:0.
        let effectiveTargetUrl: string = preset.targetUrl;
        let servedDigest: string | undefined;
        if (input.candidateBuildDir !== undefined) {
          const expectedDigest = input.candidateBuildDigest ?? input.buildId;
          const servedExit = yield* Effect.result(
            serveCandidateBuildDir(input.candidateBuildDir, expectedDigest),
          );
          if (servedExit._tag === "Failure") {
            return yield* submitBlockedForAll(
              input,
              webCriteria,
              "build_mismatch",
              servedExit.failure.message,
              recordedAtMs,
            );
          }
          const route = URL.parse(preset.targetUrl);
          if (!route || (route.protocol !== "http:" && route.protocol !== "https:")) {
            return yield* new WebVerifierError({
              reason: "invalid_preset",
              message: "Web verification requires an HTTP or HTTPS target URL.",
            });
          }
          const localTarget = new URL(servedExit.success.url);
          localTarget.pathname = route.pathname;
          localTarget.search = route.search;
          localTarget.hash = route.hash;
          effectiveTargetUrl = localTarget.href;
          servedDigest = servedExit.success.digest;
        }

        // 3. Open browser session (supports http:// and https://; launch failure -> blocked).
        const sessionExit = yield* Effect.result(
          browserDriver.openSession({
            projectRoots: [input.repoPath, input.originalRepo ?? input.repoPath],
            driver: preset.browserDriver ?? "chromium",
            headless: preset.headless ?? true,
            targetUrl: effectiveTargetUrl,
            timeoutMs: preset.timeoutMs ?? 30_000,
            httpRedaction: redaction,
            ...(preset.actionResultTimeoutMs !== undefined
              ? { resultTimeoutMs: preset.actionResultTimeoutMs }
              : {}),
          }),
        );
        if (sessionExit._tag === "Failure") {
          return yield* submitBlockedForAll(
            input,
            webCriteria,
            "driver_unavailable",
            redactUrlsInText(
              `Browser driver failed to open ${effectiveTargetUrl}: ${sessionExit.failure.message}`,
              redaction,
            ),
            recordedAtMs,
          );
        }
        const session = sessionExit.success;

        return yield* Effect.gen(function* () {
          const viewport = preset.viewport ?? { width: 1280, height: 800 };
          const evaluator = input.evaluator ?? evaluateWebCriterionObservation;
          const markEvaluator = input.markEvaluator ?? evaluateWebMarkDispositions;
          const observations: Array<VerifierCriterionObservation> = [];
          const resolvedMarksById = new Map<string, WebMarkDisposition>();
          let callIndex = 0;

          for (const criterion of webCriteria) {
            const applicableMarks = (input.marks ?? []).filter(
              (mark) =>
                mark.criterionId === undefined || mark.criterionId === criterion.criterionId,
            );
            const inspectExit = yield* Effect.result(
              session.inspect({
                url: effectiveTargetUrl,
                criterion,
                hasReviewMarks: applicableMarks.length > 0,
                viewport,
                headers: accountContext.headers,
                cookies: accountContext.cookies,
                login: preset.login,
                ...(accountContext.credentials !== undefined
                  ? { credentials: accountContext.credentials }
                  : {}),
              }),
            );

            if (inspectExit._tag === "Failure") {
              const blockedCause =
                inspectExit.failure.reason === "evaluation_failed"
                  ? "no_check_executed"
                  : "driver_unavailable";
              const observed =
                inspectExit.failure.reason === "evaluation_failed"
                  ? redactUrlsInText(inspectExit.failure.message, redaction)
                  : redactUrlsInText(
                      `Browser inspection failed for ${effectiveTargetUrl}: ${inspectExit.failure.message}`,
                      redaction,
                    );
              for (const mark of applicableMarks) {
                if (!resolvedMarksById.has(mark.markId)) {
                  resolvedMarksById.set(mark.markId, {
                    markId: mark.markId,
                    ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
                    criterionId: mark.criterionId ?? criterion.criterionId,
                    status: "unchecked",
                    reason: observed,
                  });
                }
              }
              yield* verdictPort
                .submit({
                  criterionId: criterion.criterionId,
                  requestId: input.requestId,
                  runId: input.runId,
                  attemptId: input.attemptId,
                  intentRevision: input.intentRevision,
                  headRevision: input.headRevision,
                  buildId: input.buildId,
                  pluginName: WEB_VERIFIER_PLUGIN_NAME,
                  pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
                  verdict: "blocked",
                  executed: false,
                  expectedSummary: criterion.expectationText,
                  observedSummary: observed,
                  blockedCause,
                  artifactIds: [],
                  recordedAtMs,
                })
                .pipe(Effect.mapError(mapPortError));
              observations.push({
                criterionId: criterion.criterionId,
                expected: criterion.expectationText,
                observed,
                verdict: "blocked",
                executed: false,
                blockedCause,
                artifactIds: [],
              });
              continue;
            }

            const pageObs = redactObservedHttp(inspectExit.success, redaction);
            const observedUrl = URL.parse(pageObs.url);
            let evaluation: WebCriterionEvaluationResult;
            if (
              !observedUrl ||
              (observedUrl.protocol !== "http:" && observedUrl.protocol !== "https:") ||
              observedUrl.origin !== URL.parse(effectiveTargetUrl)?.origin
            ) {
              evaluation = {
                ...noCheck(criterion, "The browser left the candidate origin during verification."),
                blockedCause: "build_mismatch",
              };
            } else if (
              (pageObs.screenshotPng === null
                ? applicableMarks.some((mark) => mark.reviewId !== undefined)
                : !(yield* completePng(pageObs.screenshotPng))) ||
              (yield* Effect.forEach(pageObs.actionScreenshots ?? [], completePng)).includes(false)
            ) {
              evaluation = missingScreenshot(criterion);
            } else {
              evaluation = evaluator(criterion, pageObs);
            }
            const criterionMarkDispositions =
              applicableMarks.length > 0
                ? evaluation.executed
                  ? markEvaluator(applicableMarks, pageObs, criterion).map((disp) =>
                      // A broken page loses text it was asked to change; that is not the change.
                      disp.status !== "unchanged" &&
                      (pageObs.consoleErrors.length > 0 ||
                        pageObs.networkErrors.length > 0 ||
                        pageObs.httpStatus < 200 ||
                        pageObs.httpStatus >= 300)
                        ? {
                            ...disp,
                            status: "unchecked" as const,
                            reason: `The page failed its check with errors, so no change on it is credited: ${evaluation.observedSummary}`,
                          }
                        : disp,
                    )
                  : applicableMarks.map((mark): WebMarkDisposition => ({
                      markId: mark.markId,
                      ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
                      criterionId: mark.criterionId ?? criterion.criterionId,
                      status: "unchecked",
                      reason: `Criterion ${criterion.criterionId} was not executed (${evaluation.blockedCause ?? "no_check_executed"}).`,
                    }))
                : [];
            for (const disp of criterionMarkDispositions) {
              resolvedMarksById.set(disp.markId, disp);
            }

            const artifactIds: Array<ArtifactId> = [];

            const recordProof = Effect.fn("WebVerifierPlugin.recordProof")(function* (
              kind: "screenshot" | "dom_snapshot" | "console_log",
              mimeType: string,
              bytes: Uint8Array,
            ) {
              callIndex += 1;
              const toolCallId = TrimmedNonEmptyString.make(
                `web-verifier:${sha256Text(`${input.runId}:${input.attemptId}:${criterion.criterionId}:${kind}:${callIndex}`).slice(0, 16)}`,
              );
              const binding: ArtifactBinding = {
                buildId: input.buildId,
                headRevision: input.headRevision,
                attemptId: input.attemptId,
                criterionId: criterion.criterionId,
                toolCallId,
                contentSha256: sha256Hex(bytes),
                intentRevision: input.intentRevision,
                viewers: input.viewers,
              };
              const artifact = yield* artifactStore
                .record({
                  requestId: input.requestId,
                  runId: input.runId,
                  stepId: input.stepId,
                  kind,
                  mimeType,
                  binding,
                  bytes,
                  recordedAtMs,
                })
                .pipe(Effect.mapError(mapPortError));
              artifactIds.push(artifact.artifactId);
            });

            if (evaluation.executed) {
              for (const screenshot of pageObs.actionScreenshots ?? []) {
                yield* recordProof("screenshot", "image/png", screenshot);
              }
              // S1-05: Only record a screenshot proof when a real screenshot was captured (never fake 1x1 PNG).
              let finalScreenshotId: ArtifactId | undefined;
              if (pageObs.screenshotPng !== null && pageObs.screenshotPng.byteLength > 0) {
                yield* recordProof("screenshot", "image/png", pageObs.screenshotPng);
                finalScreenshotId = artifactIds.at(-1);
              }
              const screenshotIds = [...artifactIds];
              yield* recordProof("dom_snapshot", "text/html", textBytes(pageObs.domHtml));
              const assertionsExecuted =
                evaluation.assertionsExecuted ?? pageObs.assertionsExecuted;
              const consolePayload = encodeConsoleArtifactJson({
                url: pageObs.url,
                httpStatus: pageObs.httpStatus,
                ...(servedDigest ? { buildDigest: servedDigest } : {}),
                ...(assertionsExecuted !== undefined ? { assertionsExecuted } : {}),
                ...(pageObs.sequence ? { sequence: { ...pageObs.sequence, screenshotIds } } : {}),
                ...(pageObs.buttonAction
                  ? { buttonAction: { ...pageObs.buttonAction, screenshotIds } }
                  : {}),
                consoleErrors: [...pageObs.consoleErrors],
                networkErrors: [...pageObs.networkErrors],
                layoutIssues: [...pageObs.layoutIssues],
                ...(finalScreenshotId && pageObs.screenText
                  ? { screenText: { ...pageObs.screenText, screenshotId: finalScreenshotId } }
                  : {}),
                ...(criterionMarkDispositions.length > 0
                  ? {
                      markDispositions: criterionMarkDispositions.map((disp) => ({
                        markId: disp.markId,
                        ...(disp.reviewId !== undefined ? { reviewId: disp.reviewId } : {}),
                        ...(disp.criterionId !== undefined
                          ? { criterionId: disp.criterionId }
                          : {}),
                        status: disp.status,
                        reason: disp.reason,
                      })),
                    }
                  : {}),
              });
              yield* recordProof("console_log", "application/json", textBytes(consolePayload));
            }

            const unresolved = reviewFailure(applicableMarks, criterionMarkDispositions);
            const observedSummary = unresolved
              ? `${evaluation.observedSummary} ${unresolved.message}`
              : evaluation.observedSummary;
            const finalVerdict = !evaluation.executed
              ? ("blocked" as const)
              : evaluation.verdict === "pass" && unresolved
                ? unresolved.verdict
                : evaluation.verdict === "pass" && artifactIds.length === 0
                  ? ("blocked" as const)
                  : evaluation.verdict;
            const finalBlockedCause: BlockedCause | null =
              finalVerdict === "blocked"
                ? (evaluation.blockedCause ??
                  (!evaluation.executed || unresolved ? "no_check_executed" : "missing_artifact"))
                : null;

            yield* verdictPort
              .submit({
                criterionId: criterion.criterionId,
                requestId: input.requestId,
                runId: input.runId,
                attemptId: input.attemptId,
                intentRevision: input.intentRevision,
                headRevision: input.headRevision,
                buildId: input.buildId,
                pluginName: WEB_VERIFIER_PLUGIN_NAME,
                pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
                verdict: finalVerdict,
                executed: evaluation.executed,
                expectedSummary: evaluation.expectedSummary,
                observedSummary,
                blockedCause: finalBlockedCause,
                artifactIds,
                recordedAtMs,
              })
              .pipe(Effect.mapError(mapPortError));

            observations.push({
              criterionId: criterion.criterionId,
              expected: evaluation.expectedSummary,
              observed: observedSummary,
              verdict: finalVerdict,
              executed: evaluation.executed,
              blockedCause: finalBlockedCause,
              artifactIds,
            });
          }

          const allMarkDispositions: ReadonlyArray<WebMarkDisposition> | undefined =
            input.marks !== undefined && input.marks.length > 0
              ? input.marks.map(
                  (mark): WebMarkDisposition =>
                    resolvedMarksById.get(mark.markId) ?? {
                      markId: mark.markId,
                      ...(mark.reviewId !== undefined ? { reviewId: mark.reviewId } : {}),
                      ...(mark.criterionId !== undefined ? { criterionId: mark.criterionId } : {}),
                      status: "unchecked",
                      reason: "No executed web criterion matched this mark.",
                    },
                )
              : undefined;

          return {
            pluginName: WEB_VERIFIER_PLUGIN_NAME,
            pluginVersion: WEB_VERIFIER_PLUGIN_VERSION,
            platform: "web" as const,
            headRevision: input.headRevision,
            buildId: input.buildId,
            templateRef: TrimmedNonEmptyString.make(B2_TEMPLATE_REFS.verifier),
            observations,
            recordedAtMs,
            ...(allMarkDispositions !== undefined ? { markDispositions: allMarkDispositions } : {}),
          } satisfies VerifyWebRunOutput;
        }).pipe(Effect.ensuring(session.close()));
      }),
    ).pipe(Effect.ensuring(accountContext.cleanup()));
  });

  return WebVerifierPlugin.of({
    manifest: WEB_VERIFIER_MANIFEST,
    verify,
  });
});

export const layer = Layer.effect(WebVerifierPlugin, make);
