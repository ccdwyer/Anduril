// oxlint-disable effecttsgo/node-builtin-import -- Stages content-addressed web preview directories and durable readback indices on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { decodeHtmlAttribute } from "../../project/ProjectFaviconResolver.ts";
import { VerifierLauncherError } from "../plugins/host/VerifierLauncher.ts";
import {
  type CandidateBuildDigestResult,
  type CandidateBuildFileEntry,
  computeBuildDirectoryDigest,
  serveCandidateBuildDir,
} from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import { OutboundSendError } from "../steering/OutboundEffectSender.ts";
import {
  DEFAULT_WEB_PREVIEW_TTL_MS,
  computeWebPreviewEffectKey,
  computeWebPreviewReadbackKey,
  sanitizeWebPreviewUrl,
  type WebPreviewDeployment,
  type WebPreviewEffectPayload,
  type WebPreviewTransport,
} from "./WebPreviewSender.ts";

const INDEX_DIR_NAME = ".preview-index";
const SAFE_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

const StoredPreviewIndexRecord = Schema.Struct({
  readbackKey: Schema.String,
  effectKey: Schema.String,
  deploymentId: Schema.String,
  buildDigest: Schema.String,
  previewUrl: Schema.String,
  expiresAtMs: Schema.Number,
  stagedDir: Schema.String,
  candidate: Schema.Struct({
    requestId: Schema.NonEmptyString,
    runId: Schema.NonEmptyString,
    stepId: Schema.optional(Schema.NonEmptyString),
    testedHead: Schema.NonEmptyString,
    buildId: Schema.NonEmptyString,
  }),
});
type StoredPreviewIndexRecord = typeof StoredPreviewIndexRecord.Type;

const decodeStoredRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredPreviewIndexRecord),
);
const encodeStoredRecord = Schema.encodeSync(Schema.fromJsonString(StoredPreviewIndexRecord));

const validDeployment = (entry: StoredPreviewIndexRecord, nowMs: number) =>
  computeWebPreviewReadbackKey(entry.effectKey) === entry.readbackKey &&
  entry.deploymentId === `web-${entry.buildDigest.slice(0, 16)}` &&
  Number.isSafeInteger(entry.expiresAtMs) &&
  entry.expiresAtMs > nowMs;

export interface LiveWebPreviewDeployAdapterInput {
  readonly route: string;
  readonly deploymentId: string;
  readonly readbackKey: string;
  readonly stagedDir: string;
  readonly buildDigest: string;
  readonly expiresAtMs: number;
  readonly payload: WebPreviewEffectPayload;
}

export interface LiveWebPreviewTransportOptions {
  /** Content-addressed preview staging root (`<previewsDir>/<buildDigest>` + `.preview-index/`). */
  readonly previewsDir: string;
  /** Production binds exclusively to the server-side, verifier-pinned snapshot. */
  readonly requireVerifiedBuild?: boolean;
  readonly restoreListener?: (entry: StoredPreviewIndexRecord) => Effect.Effect<void>;
  /** A persisted loopback URL is usable only if this runtime still owns the listener. */
  readonly isServing?: (
    url: string,
    digest: string,
    key: string,
    expiresAtMs: number,
  ) => boolean | Promise<boolean>;
  /** Base URL for serving staged previews (HTTPS or loopback HTTP, credentials stripped). */
  readonly baseUrl: string;
  /** Optional resolver mapping a payload to its candidate build directory when `payload.buildDir` is omitted. */
  readonly resolveBuildDir?: (payload: WebPreviewEffectPayload) => string | null;
  /** Optional resolver supplying the expected SHA-256 digest when `payload.buildDigest` is omitted. */
  readonly resolveExpectedDigest?: (payload: WebPreviewEffectPayload) => string | null;
  /** Optional custom deploy adapter (e.g., static host upload) returning a `previewUrl`. */
  readonly deployAdapter?: (
    input: LiveWebPreviewDeployAdapterInput,
  ) => Effect.Effect<{ readonly previewUrl: string }, OutboundSendError>;
  readonly defaultTtlMs?: number;
  readonly nowMs?: () => number;
}

export interface LiveWebPreviewTransport extends WebPreviewTransport {
  readonly lookupByReadbackKey: NonNullable<WebPreviewTransport["lookupByReadbackKey"]>;
}

const normalizeDigest = (raw: string): string => {
  const trimmed = raw.trim();
  return trimmed.startsWith("sha256:") ? trimmed.slice("sha256:".length) : trimmed;
};

const copyDirectoryContents = async (srcDir: string, destDir: string): Promise<void> => {
  await NodeFSP.mkdir(destDir, { recursive: true });
  const entries = (await NodeFSP.readdir(srcDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const srcPath = NodePath.join(srcDir, entry.name);
    const destPath = NodePath.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryContents(srcPath, destPath);
    } else if (entry.isFile()) {
      await NodeFSP.copyFile(srcPath, destPath);
    }
  }
};

/**
 * Verifies that `<previewsDir>/<buildDigest>` exists and its SHA-256 manifest digest still matches
 * `buildDigest`.
 */
const readStagedBuild = async (previewsDir: string, buildDigest: string) => {
  const normalized = normalizeDigest(buildDigest);
  if (!/^[a-f0-9]{64}$/.test(normalized)) return null;
  const stagedDir = NodePath.join(previewsDir, normalized);
  const computed = await computeBuildDirectoryDigest(stagedDir).catch(() => null);
  return computed?.digest === normalized ? computed : null;
};

export const verifyStagedPreviewIntegrity = async (previewsDir: string, buildDigest: string) =>
  (await readStagedBuild(previewsDir, buildDigest)) !== null;

const checkHostedFile = Effect.fn("LiveWebPreviewTransport.checkHostedFile")(function* (
  url: string,
  entry: CandidateBuildFileEntry,
  expectedDigest: string,
  markup?: Uint8Array[],
) {
  const response = yield* HttpClient.get(url);
  const digest = response.headers["x-candidate-digest"];
  const contentType = response.headers["content-type"];
  const mime = yield* Effect.try({
    try: () => (contentType ? new NodeUtil.MIMEType(contentType) : undefined),
    catch: () => "invalid_response" as const,
  });
  const type = mime?.essence;
  const charset = mime?.params.get("charset");
  if (
    response.status !== 200 ||
    (digest !== undefined && digest !== expectedDigest) ||
    (charset && /\.(?:html?|[cm]?js|css)$/i.test(entry.relPath) && !/^utf-?8$/i.test(charset)) ||
    (/\.html?$/i.test(entry.relPath) && type !== "text/html") ||
    (/\.[cm]?js$/i.test(entry.relPath) &&
      !/^(text|application)\/(java|ecma)script$/.test(type ?? "")) ||
    (/\.css$/i.test(entry.relPath) && type !== "text/css") ||
    (/\.svg$/i.test(entry.relPath) && type !== "image/svg+xml") ||
    /^attachment\b/i.test(response.headers["content-disposition"] ?? "")
  )
    return yield* Effect.fail("invalid_response");
  let bytes = 0;
  const hash = NodeCrypto.createHash("sha256");
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      bytes += chunk.byteLength;
      if (bytes > entry.bytes) return Effect.fail("oversized");
      hash.update(chunk);
      markup?.push(chunk);
      return Effect.void;
    }),
  );
  if (bytes !== entry.bytes || hash.digest("hex") !== entry.sha256)
    return yield* Effect.fail("wrong_bytes");
});

function pageReferences(page: string) {
  let baseHref: string | undefined;
  const references = new Set<string>();
  // Quoted attributes may contain spaces, ">" and text that looks like another attribute.
  const tags =
    /<!--[\s\S]*?(?:--!?>|$)|<(base|script|link|img|source|video|iframe)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  const attributes = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const [tag, name] of page.matchAll(tags)) {
    if (!name) continue;
    const kind = name.toLowerCase();
    const attribute = kind === "base" || kind === "link" ? "href" : "src";
    const wanted = new Set([attribute]);
    if (kind === "img" || kind === "source") wanted.add("srcset");
    if (kind === "video") wanted.add("poster");
    for (const [, key, double, single, unquoted] of tag.matchAll(attributes)) {
      const field = key?.toLowerCase();
      if (!field || !wanted.delete(field)) continue;
      const value = decodeHtmlAttribute(double ?? single ?? unquoted ?? "", true);
      if (kind === "base") baseHref ??= value;
      else if (field === "srcset") {
        // Commas inside a URL are part of the URL. Skip the width or density descriptor.
        const urls = /[\s,]*([^\s,]\S*)/gy;
        for (let match = urls.exec(value); match; match = urls.exec(value)) {
          const address = match[1]!;
          references.add(address.replace(/,+$/, ""));
          if (address.endsWith(",")) continue;
          const separator = value.indexOf(",", urls.lastIndex);
          if (separator < 0) break;
          urls.lastIndex = separator + 1;
        }
      } else if (value) references.add(value);
      if (!wanted.size) break;
    }
  }
  return { baseHref, references };
}

// Scripts and stylesheets can load more files after the page renders. Absolute paths reach the
// host's origin root rather than the digest folder, so each one must serve the tested bytes too.
const isScript = (relPath: string) => /\.[cm]?js$/i.test(relPath);
const isStylesheet = (relPath: string) => /\.css$/i.test(relPath);

function scriptReferences(source: string) {
  const references = new Set<string>();
  for (const [, , value] of source.matchAll(/(["'`])([^"'`\s\\<>]{1,2048})\1/g)) {
    if (value && !value.includes("${")) references.add(value);
  }
  return references;
}

function stylesheetReferences(source: string) {
  const references = new Set<string>();
  const urls =
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
  for (const [, ...values] of source.matchAll(urls)) {
    const value = values.find((item) => item !== undefined);
    if (value) references.add(value);
  }
  return references;
}

function inlineBlocks(page: string) {
  const scripts: string[] = [];
  const styles: string[] = [];
  const blocks = /<(script|style)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>/gi;
  for (const [, kind, attributes, body] of page.matchAll(blocks)) {
    if (!body) continue;
    if (kind!.toLowerCase() === "style") styles.push(body);
    else if (!/\ssrc\s*=/i.test(attributes ?? "")) scripts.push(body);
  }
  return { scripts, styles };
}

const hostedPageMatches = Effect.fn("LiveWebPreviewTransport.hostedPageMatches")(
  function* (url: string, route: string, build: CandidateBuildDigestResult) {
    const path = yield* Effect.try({
      try: () =>
        NodePath.posix
          .normalize(decodeURIComponent(new URL(route, url).pathname))
          .replace(/^\/+|\/+$/g, ""),
      catch: () => "invalid_route" as const,
    });
    const entry = build.files.get(path) ?? build.files.get(NodePath.posix.join(path, "index.html"));
    if (!entry || !url.endsWith(route)) return false;
    const markup: Uint8Array[] = [];
    yield* checkHostedFile(url, entry, build.digest, markup);
    const root = url.slice(0, -route.length);
    const assets = new Map<string, CandidateBuildFileEntry>();
    for (const file of build.files.values()) {
      if (file === entry) continue;
      const encoded = file.relPath.split("/").map(encodeURIComponent).join("/");
      assets.set(`${root}/${encoded}`, file);
    }
    // Resolve the same references under the tested route and under the hosted digest prefix.
    const page = Buffer.concat(markup).toString("utf8");
    const origin = new URL(url).origin;
    const { baseHref, references } = pageReferences(page);
    const tested = new URL(route, origin);
    const sourceBase = baseHref ? URL.parse(baseHref, tested.href) : tested;
    const hostedBase = baseHref ? URL.parse(baseHref, url) : new URL(url);
    if (!sourceBase || !hostedBase) return false;
    // Each hosted address maps to its tested address, so nested references resolve the same way.
    const testedAddress = new Map<string, string>();
    for (const address of assets.keys()) {
      testedAddress.set(address, new URL(address.slice(root.length + 1), `${origin}/`).href);
    }
    const discover = Effect.fnUntraced(function* (
      found: Iterable<string>,
      sourceFrom: string,
      targetFrom: string,
    ) {
      const added: Array<readonly [string, CandidateBuildFileEntry]> = [];
      for (const reference of found) {
        const target = URL.parse(reference, targetFrom);
        const source = URL.parse(reference, sourceFrom);
        if (target?.origin !== origin || source?.origin !== origin) continue;
        const assetPath = yield* Effect.try({
          try: () => decodeURIComponent(source.pathname.slice(1)),
          catch: () => "invalid_asset_path" as const,
        });
        const file = build.files.get(assetPath);
        if (!file || file === entry || assets.has(target.href)) continue;
        assets.set(target.href, file);
        testedAddress.set(target.href, source.href);
        added.push([target.href, file]);
      }
      return added;
    });
    yield* discover(references, sourceBase.href, hostedBase.href);
    const inline = inlineBlocks(page);
    yield* discover(
      [
        ...inline.scripts.flatMap((body) => [...scriptReferences(body)]),
        ...inline.styles.flatMap((body) => [...stylesheetReferences(body)]),
      ],
      sourceBase.href,
      hostedBase.href,
    );
    let pending: ReadonlyArray<readonly [string, CandidateBuildFileEntry]> = [...assets];
    while (pending.length > 0) {
      const next = yield* Effect.forEach(
        pending,
        Effect.fnUntraced(function* ([address, file]) {
          const text = isScript(file.relPath) || isStylesheet(file.relPath);
          const chunks: Uint8Array[] = [];
          yield* checkHostedFile(address, file, build.digest, text ? chunks : undefined);
          const from = testedAddress.get(address);
          if (!text || !from) return [];
          const body = Buffer.concat(chunks).toString("utf8");
          if (isStylesheet(file.relPath))
            return yield* discover(stylesheetReferences(body), from, address);
          const found = scriptReferences(body);
          // A module import resolves from the module. fetch() and element URLs use the page base.
          return [
            ...(yield* discover(found, from, address)),
            ...(yield* discover(found, sourceBase.href, hostedBase.href)),
          ];
        }),
        { concurrency: 4 },
      );
      pending = next.flat();
    }
    return true;
  },
  Effect.withTracerEnabled(false),
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, {
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
  }),
  Effect.timeout(5_000),
  Effect.orElseSucceed(() => false),
);

const writeFileAtomic = async (
  filePath: string,
  content: string,
  mode: "replace" | "create" = "replace",
): Promise<void> => {
  const dir = NodePath.dirname(filePath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmpPath = NodePath.join(dir, `.tmp-${NodeCrypto.randomUUID()}.json`);
  try {
    await NodeFSP.writeFile(tmpPath, content, { flag: "wx", mode: 0o600 });
    if (mode === "create") await NodeFSP.link(tmpPath, filePath);
    else await NodeFSP.rename(tmpPath, filePath);
  } finally {
    await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
  }
};

const stageSnapshot = async (previewsDir: string, sourceDir: string, buildDigest: string) => {
  if (!/^[a-f0-9]{64}$/.test(buildDigest)) throw new Error("Invalid web preview digest.");
  const stagedDir = NodePath.join(previewsDir, buildDigest);
  await NodeFSP.mkdir(previewsDir, { recursive: true });
  const alreadyIntact = await verifyStagedPreviewIntegrity(previewsDir, buildDigest);
  if (!alreadyIntact) {
    const tempStageDir = NodePath.join(
      previewsDir,
      `.staging-${buildDigest.slice(0, 12)}-${NodeCrypto.randomUUID()}`,
    );
    try {
      await copyDirectoryContents(sourceDir, tempStageDir);
      const stagedDigest = await computeBuildDirectoryDigest(tempStageDir);
      if (stagedDigest === null || stagedDigest.digest !== buildDigest) {
        throw new Error(`Staged preview directory digest verification failed for ${buildDigest}.`);
      }
      try {
        await NodeFSP.rename(tempStageDir, stagedDir);
      } catch {
        // Another concurrent writer may have raced to stage the same content-addressed digest.
        const ok = await verifyStagedPreviewIntegrity(previewsDir, buildDigest);
        if (!ok) {
          throw new Error(`Failed to finalize staged preview directory ${stagedDir}.`);
        }
      }
    } finally {
      await NodeFSP.rm(tempStageDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
};

export interface VerifiedWebBuild {
  readonly route?: string;
  readonly requestId: string;
  readonly runId: string;
  readonly headRevision: string;
  readonly buildId: string;
  readonly buildDir: string;
  readonly buildDigest: string;
}

const receiptPath = (root: string, request: string, run: string, head: string, build: string) => {
  const key = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([request, run, head, build]))
    .digest("hex");
  return NodePath.join(root, ".verified", key);
};

const decodeReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ digest: Schema.String, route: Schema.String })),
);

// Existing digest-only receipts represent the root page.
const encodeReceipt = (digest: string, route: string) =>
  route === "/" ? digest : JSON.stringify({ digest, route });

/** Freeze exactly the bytes that the browser inspected, before another build can replace dist. */
export const stageVerifiedWebBuild = (previewsDir: string, input: VerifiedWebBuild) =>
  Effect.tryPromise({
    try: async () => {
      await stageSnapshot(previewsDir, input.buildDir, input.buildDigest);
      const receipt = receiptPath(
        previewsDir,
        input.requestId,
        input.runId,
        input.headRevision,
        input.buildId,
      );
      const pinned = encodeReceipt(input.buildDigest, input.route ?? "/");
      // Never silently redirect an already-approved build ID to different bytes.
      try {
        await writeFileAtomic(receipt, pinned, "create");
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          (await NodeFSP.readFile(receipt, "utf8")) !== pinned
        )
          throw error;
      }
    },
    catch: (cause) =>
      new VerifierLauncherError({
        reason: "runner_failed",
        message: `Cannot freeze verified web preview: ${String(cause)}`,
      }),
  });

export const readVerifiedBuild = (
  previewsDir: string,
  payload: Record<"requestId" | "runId" | "testedHead" | "buildId", string>,
) =>
  Effect.tryPromise({
    try: async () => {
      const raw = await NodeFSP.readFile(
        receiptPath(
          previewsDir,
          payload.requestId,
          payload.runId,
          payload.testedHead,
          payload.buildId,
        ),
        "utf8",
      );
      if (/^[a-f0-9]{64}$/.test(raw)) return { digest: raw, route: "/" };
      const { digest, route } = decodeReceipt(raw);
      const url = new URL(route, "http://127.0.0.1");
      if (!/^[a-f0-9]{64}$/.test(digest) || url.pathname + url.search + url.hash !== route)
        throw new Error("Invalid verifier receipt");
      return { digest, route };
    },
    catch: (cause) =>
      new OutboundSendError({ operation: "preview.web.missing_verified_build", cause }),
  });

/**
 * Content-addressed live web preview transport (`deploy`, `lookup`, `lookupByReadbackKey`).
 * Stages digest-verified builds into `<previewsDir>/<buildDigest>`, persists atomic readback
 * indices for idempotent restart recovery, enforces http(s) URLs without credentials, and sets TTLs.
 */
export function makeLiveWebPreviewTransport(
  options: LiveWebPreviewTransportOptions,
): LiveWebPreviewTransport {
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_WEB_PREVIEW_TTL_MS;
  const indexDir = NodePath.join(options.previewsDir, INDEX_DIR_NAME);

  const indexPathFor = (readbackKey: string): string | null => {
    if (!SAFE_KEY_RE.test(readbackKey)) return null;
    return NodePath.join(indexDir, `${readbackKey}.json`);
  };

  const receiptMatches = (payload: WebPreviewEffectPayload, digest: string, route: string) =>
    readVerifiedBuild(options.previewsDir, payload).pipe(
      Effect.map((current) => current.digest === digest && current.route === route),
      Effect.orElseSucceed(() => false),
    );

  const lookupByReadbackKey: LiveWebPreviewTransport["lookupByReadbackKey"] = Effect.fn(
    "LiveWebPreviewTransport.lookupByReadbackKey",
  )(function* ({ readbackKey, effectKey, payload }) {
    const filePath = indexPathFor(readbackKey);
    if (filePath === null) {
      return { _tag: "NotFound" } as const;
    }

    const rawExit = yield* Effect.tryPromise({
      try: () => NodeFSP.readFile(filePath, "utf8"),
      catch: (cause) => (cause as NodeJS.ErrnoException | undefined)?.code ?? "IO_ERROR",
    }).pipe(Effect.result);

    if (rawExit._tag === "Failure") {
      if (rawExit.failure === "ENOENT") {
        return { _tag: "NotFound" } as const;
      }
      return { _tag: "Unknown" } as const;
    }

    const parsedExit = yield* Effect.try({
      try: () => decodeStoredRecord(rawExit.success),
      catch: () => "DECODE_ERROR" as const,
    }).pipe(Effect.result);
    if (parsedExit._tag === "Failure") {
      return { _tag: "Unknown" } as const;
    }
    const parsed = parsedExit.success;

    if (
      (payload &&
        (parsed.candidate.requestId !== payload.requestId ||
          parsed.candidate.runId !== payload.runId ||
          // Older receipts bind the step only through the original publisher key.
          (parsed.candidate.stepId === undefined
            ? parsed.effectKey.split(":renew:", 1)[0] !== computeWebPreviewEffectKey(payload)
            : parsed.candidate.stepId !== payload.stepId) ||
          parsed.candidate.testedHead !== payload.testedHead ||
          parsed.candidate.buildId !== payload.buildId)) ||
      parsed.readbackKey !== readbackKey ||
      !validDeployment(parsed, options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis) ||
      (payload?.buildDigest !== undefined &&
        ![parsed.buildDigest, `web-build:${parsed.buildDigest.slice(0, 24)}`].includes(
          normalizeDigest(payload.buildDigest),
        )) ||
      (effectKey !== undefined && parsed.effectKey !== effectKey)
    ) {
      return { _tag: "Unknown" } as const;
    }
    let route = "/";
    if (options.requireVerifiedBuild) {
      if (!payload) return { _tag: "Unknown" } as const;
      const verified = yield* readVerifiedBuild(options.previewsDir, payload);
      route = verified.route;
      const url = URL.parse(parsed.previewUrl);
      if (
        !url ||
        verified.digest !== parsed.buildDigest ||
        (options.isServing && route !== url.pathname + url.search + url.hash)
      )
        return { _tag: "Unknown" } as const;
    }
    if (!options.deployAdapter) {
      const base = (yield* sanitizeWebPreviewUrl(options.baseUrl)).replace(/\/+$/, "");
      if (parsed.previewUrl !== `${base}/${parsed.buildDigest}${route}`)
        return { _tag: "Unknown" } as const;
    }
    const staged = yield* Effect.promise(() =>
      readStagedBuild(options.previewsDir, parsed.buildDigest),
    );
    if (!staged) return { _tag: "Unknown" } as const;

    const sanitizedUrl = yield* sanitizeWebPreviewUrl(parsed.previewUrl);
    if (options.restoreListener) yield* options.restoreListener(parsed);
    const { isServing } = options;
    if (
      (options.requireVerifiedBuild &&
        !options.deployAdapter &&
        (!payload ||
          !(yield* hostedPageMatches(sanitizedUrl, route, staged)) ||
          !(yield* receiptMatches(payload, staged.digest, route)) ||
          (yield* Effect.promise(() => NodeFSP.readFile(filePath, "utf8").catch(() => null))) !==
            rawExit.success)) ||
      (isServing &&
        !(yield* Effect.promise(async () =>
          isServing(sanitizedUrl, parsed.buildDigest, readbackKey, parsed.expiresAtMs),
        ))) ||
      parsed.expiresAtMs <= (options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis)
    )
      return { _tag: "Unknown" } as const;
    return {
      _tag: "Found",
      deployment: {
        deploymentId: parsed.deploymentId,
        previewUrl: sanitizedUrl,
        expiresAtMs: parsed.expiresAtMs,
      },
    } as const;
  });

  const deploy: LiveWebPreviewTransport["deploy"] = Effect.fn("LiveWebPreviewTransport.deploy")(
    function* ({ effectKey, payload }) {
      const sanitizedBaseUrl = (yield* sanitizeWebPreviewUrl(options.baseUrl)).replace(/\/+$/, "");
      if (!options.deployAdapter && /[?#]/.test(sanitizedBaseUrl)) {
        return yield* new OutboundSendError({
          operation: "preview.web.invalid_url",
          cause: new Error("Preview base URL must be a directory without a query or fragment."),
        });
      }
      const readbackKey = computeWebPreviewReadbackKey(effectKey);

      // Idempotent pre-check: reuse existing durable deployment across restarts/retries.
      const existing = yield* lookupByReadbackKey({ readbackKey, effectKey, payload });
      if (existing._tag === "Found") {
        return { _tag: "Confirmed", deployment: existing.deployment } as const;
      }
      if (existing._tag === "Unknown") {
        return yield* new OutboundSendError({
          operation: "preview.web.readback_inconclusive",
          cause: new Error(
            `Existing preview index for readbackKey "${readbackKey}" is unreadable or incomplete.`,
          ),
        });
      }

      const verified = options.requireVerifiedBuild
        ? yield* readVerifiedBuild(options.previewsDir, payload)
        : null;
      const verifiedDigest = verified?.digest ?? null;
      if (
        verifiedDigest &&
        payload.buildDigest &&
        ![verifiedDigest, `web-build:${verifiedDigest.slice(0, 24)}`].includes(
          normalizeDigest(payload.buildDigest),
        )
      ) {
        return yield* new OutboundSendError({
          operation: "preview.web.digest_mismatch",
          cause: new Error("Build digest does not match verifier receipt."),
        });
      }
      const sourceBuildDir =
        verifiedDigest !== null
          ? NodePath.join(options.previewsDir, verifiedDigest)
          : (payload.buildDir ?? options.resolveBuildDir?.(payload) ?? null);
      if (sourceBuildDir === null || sourceBuildDir.trim().length === 0) {
        return yield* new OutboundSendError({
          operation: "preview.web.missing_build_dir",
          cause: new Error("Web preview deployment requires a verified candidate buildDir."),
        });
      }

      const computed = yield* Effect.tryPromise({
        try: () => computeBuildDirectoryDigest(sourceBuildDir),
        catch: (cause) =>
          new OutboundSendError({
            operation: "preview.web.digest_failed",
            cause,
          }),
      });
      if (computed === null) {
        return yield* new OutboundSendError({
          operation: "preview.web.missing_build_dir",
          cause: new Error(
            `Candidate build directory "${sourceBuildDir}" does not exist or is empty.`,
          ),
        });
      }

      const expectedRaw =
        verifiedDigest ?? payload.buildDigest ?? options.resolveExpectedDigest?.(payload) ?? null;
      if (expectedRaw !== null) {
        const expected = normalizeDigest(expectedRaw);
        const matches = expected === computed.digest || expected === computed.buildId;
        if (!matches) {
          return yield* new OutboundSendError({
            operation: "preview.web.digest_mismatch",
            cause: new Error(
              `Candidate build digest mismatch for "${sourceBuildDir}": expected "${expectedRaw}", observed "${computed.digest}" (${computed.buildId}).`,
            ),
          });
        }
      }

      const buildDigest = computed.digest;
      const stagedDir = NodePath.join(options.previewsDir, buildDigest);

      yield* Effect.tryPromise({
        try: async () => {
          await stageSnapshot(options.previewsDir, computed.realBuildDir, buildDigest);
        },
        catch: (cause) =>
          new OutboundSendError({
            operation: "preview.web.stage_failed",
            cause,
          }),
      });

      const now = options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis;
      const ttlMs = payload.ttlMs ?? defaultTtlMs;
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 2_147_483_647) {
        return yield* new OutboundSendError({
          operation: "preview.web.invalid_ttl",
          cause: new Error("Invalid preview lifetime"),
        });
      }
      const expiresAtMs = now + ttlMs;
      const deploymentId = `web-${buildDigest.slice(0, 16)}`;

      const rawPreviewUrl =
        options.deployAdapter !== undefined
          ? (yield* options.deployAdapter({
              route: verified?.route ?? "/",
              deploymentId,
              readbackKey,
              stagedDir,
              buildDigest,
              expiresAtMs,
              payload,
            })).previewUrl
          : `${sanitizedBaseUrl}/${encodeURIComponent(buildDigest)}${verified?.route ?? "/"}`;
      const previewUrl = yield* sanitizeWebPreviewUrl(rawPreviewUrl);
      if (
        verified &&
        !options.deployAdapter &&
        (!(yield* hostedPageMatches(previewUrl, verified.route, computed)) ||
          !(yield* receiptMatches(payload, computed.digest, verified.route)) ||
          expiresAtMs <= (options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis))
      ) {
        return { _tag: "Rejected" } as const;
      }

      const deployment: WebPreviewDeployment = {
        deploymentId,
        previewUrl,
        expiresAtMs,
      };

      const indexFile = indexPathFor(readbackKey);
      if (indexFile !== null) {
        const serialized = encodeStoredRecord({
          readbackKey,
          effectKey,
          deploymentId,
          buildDigest,
          previewUrl,
          expiresAtMs,
          stagedDir,
          candidate: {
            requestId: payload.requestId,
            runId: payload.runId,
            stepId: payload.stepId,
            testedHead: payload.testedHead,
            buildId: payload.buildId,
          },
        });
        yield* Effect.tryPromise({
          try: () => writeFileAtomic(indexFile, serialized, "create"),
          catch: (cause) =>
            new OutboundSendError({
              operation: "preview.web.index_write_failed",
              cause,
            }),
        });
      }

      return { _tag: "Confirmed", deployment } as const;
    },
  );

  const lookup: LiveWebPreviewTransport["lookup"] = ({ effectKey, payload }) =>
    lookupByReadbackKey({
      readbackKey: computeWebPreviewReadbackKey(effectKey),
      effectKey,
      payload,
    });

  return {
    deploy,
    lookup,
    lookupByReadbackKey,
  };
}

/** A separate loopback origin per preview keeps candidate scripts away from the host app.
 * The process scope owns every listener and the TTL closes shorter-lived deployments. */
export const makeConfiguredWebPreviewTransport = Effect.fn("LiveWebPreviewTransport.configured")(
  function* (
    previewsDir: string,
    baseUrl?: string,
    isCurrent?: (candidate: StoredPreviewIndexRecord["candidate"]) => Effect.Effect<boolean>,
  ) {
    if (baseUrl?.trim()) {
      return makeLiveWebPreviewTransport({ previewsDir, baseUrl, requireVerifiedBuild: true });
    }
    const runtimeScope = yield* Effect.scope;
    const clock = yield* Clock.Clock;
    const services = yield* Effect.context<never>();
    const listeners = new Map<
      string,
      {
        readbackKey: string;
        expiresAtMs: number;
        digest: string;
        requestId: string;
        pendingActivation: boolean;
        stillPublished: () => Promise<boolean>;
        close: Effect.Effect<void>;
      }
    >();
    const index = NodePath.join(previewsDir, INDEX_DIR_NAME);
    const activePath = (requestId: string) =>
      NodePath.join(
        index,
        "active-" + NodeCrypto.createHash("sha256").update(requestId).digest("hex"),
      );
    // An overlapping runtime can replace the deployment without closing this process's port.
    const isActive = async (requestId: string, key: string, expiresAtMs: number) =>
      (await NodeFSP.readFile(activePath(requestId), "utf8").catch(() => null)) === key &&
      clock.currentTimeMillisUnsafe() < expiresAtMs;
    const lock = yield* Semaphore.make(1);
    const serve = Effect.fn("LiveWebPreviewTransport.serve")(function* (
      candidate: StoredPreviewIndexRecord["candidate"],
      readbackKey: string,
      digest: string,
      expiresAtMs: number,
      route: string,
      port = 0,
    ) {
      const { requestId, runId, testedHead, buildId } = candidate;
      const receipt = receiptPath(previewsDir, requestId, runId, testedHead, buildId);
      const pinned = encodeReceipt(digest, route);
      const remaining = expiresAtMs - (yield* Clock.currentTimeMillis);
      if (remaining <= 0 || !/^[0-9a-f]{64}$/.test(digest)) {
        return yield* new OutboundSendError({
          operation: "preview.web.invalid_snapshot",
          cause: new Error("Invalid or expired snapshot"),
        });
      }
      const scope = yield* Scope.fork(runtimeScope);
      const close = Scope.close(scope, Exit.void);
      // An already-open URL must lose access if its durable deployment is withdrawn.
      const stillPublished = async (): Promise<boolean> => {
        if (!(await stillStaged())) return false;
        // A superseded candidate must lose its open URL, not only its card.
        if (
          !isCurrent ||
          (await Effect.runPromiseWith(services)(
            isCurrent(candidate).pipe(Effect.orElseSucceed(() => false)),
          ))
        )
          return true;
        Effect.runForkWith(services)(close);
        return false;
      };
      const stillStaged = async (): Promise<boolean> => {
        const entry = await NodeFSP.readFile(NodePath.join(index, readbackKey + ".json"), "utf8")
          .then(decodeStoredRecord)
          .catch(() => null);
        return (
          entry !== null &&
          validDeployment(entry, clock.currentTimeMillisUnsafe()) &&
          entry.readbackKey === readbackKey &&
          entry.previewUrl === previewUrl &&
          entry.buildDigest === digest &&
          entry.expiresAtMs === expiresAtMs &&
          entry.candidate.requestId === requestId &&
          entry.candidate.runId === runId &&
          entry.candidate.stepId === candidate.stepId &&
          entry.candidate.testedHead === testedHead &&
          entry.candidate.buildId === buildId &&
          (await NodeFSP.readFile(receipt, "utf8").catch(() => null)) === pinned &&
          isActive(requestId, readbackKey, expiresAtMs)
        );
      };
      const served = yield* serveCandidateBuildDir(
        NodePath.join(previewsDir, digest),
        digest,
        port,
        stillPublished,
      ).pipe(
        Scope.provide(scope),
        Effect.onError(() => close),
        Effect.mapError(
          (cause) => new OutboundSendError({ operation: "preview.web.serve_failed", cause }),
        ),
      );
      const previewUrl = new URL(served.url).origin + route;
      listeners.set(previewUrl, {
        readbackKey,
        expiresAtMs,
        digest,
        requestId,
        pendingActivation: port === 0,
        stillPublished,
        close,
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          listeners.delete(previewUrl);
        }),
      );
      yield* Effect.sleep(Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis))).pipe(
        Effect.andThen(close),
        Effect.forkIn(runtimeScope),
      );
      return { previewUrl };
    });
    const restoreListener = Effect.fn("LiveWebPreviewTransport.restoreListener")(function* (
      entry: StoredPreviewIndexRecord,
    ) {
      if (listeners.has(entry.previewUrl)) return;
      const { requestId, runId, testedHead, buildId } = entry.candidate;
      const url = URL.parse(entry.previewUrl);
      if (!url) return;
      const port = Number(url.port);
      const route = url.pathname + url.search + url.hash;
      if (port < 1024 || entry.previewUrl !== `http://127.0.0.1:${port}${route}`) return;
      const active = yield* Effect.tryPromise({
        try: async () =>
          (await NodeFSP.readFile(activePath(requestId), "utf8")) === entry.readbackKey &&
          (await NodeFSP.readFile(
            receiptPath(previewsDir, requestId, runId, testedHead, buildId),
            "utf8",
          )) === encodeReceipt(entry.buildDigest, route),
        catch: () => "unavailable" as const,
      }).pipe(Effect.orElseSucceed(() => false));
      if (!active) return;
      yield* serve(
        entry.candidate,
        entry.readbackKey,
        entry.buildDigest,
        entry.expiresAtMs,
        route,
        port,
      ).pipe(
        Effect.catch(() =>
          Effect.logWarning("Factory local preview unavailable after restart", {
            readbackKey: entry.readbackKey,
          }),
        ),
      );
    });
    const files = yield* Effect.tryPromise({
      try: () => NodeFSP.readdir(index),
      catch: () => "unreadable" as const,
    }).pipe(Effect.orElseSucceed(() => []));
    for (const file of files) {
      if (!/^web-preview-[a-f0-9]{24}\.json$/.test(file)) continue;
      const entry = yield* Effect.tryPromise({
        try: async () =>
          decodeStoredRecord(await NodeFSP.readFile(NodePath.join(index, file), "utf8")),
        catch: () => "unreadable" as const,
      }).pipe(Effect.orElseSucceed(() => null));
      if (
        !entry ||
        file !== entry.readbackKey + ".json" ||
        !validDeployment(entry, yield* Clock.currentTimeMillis)
      )
        continue;
      yield* restoreListener(entry);
    }
    const transport = makeLiveWebPreviewTransport({
      previewsDir,
      baseUrl: "http://127.0.0.1",
      requireVerifiedBuild: true,
      restoreListener,
      isServing: (url, digest, key, expiresAtMs) => {
        const listener = listeners.get(url);
        return (
          listener?.digest === digest &&
          listener.readbackKey === key &&
          listener.expiresAtMs === expiresAtMs &&
          listener.stillPublished()
        );
      },
      deployAdapter: ({ payload, readbackKey, buildDigest, expiresAtMs, route }) =>
        serve(payload, readbackKey, buildDigest, expiresAtMs, route),
    });
    // Only the durable active key may reopen a port after restart. Keep the old listener
    // until both the replacement index and the active key are committed.
    const deploy = Effect.fn("LiveWebPreviewTransport.replace")(function* (
      input: Parameters<typeof transport.deploy>[0],
    ) {
      const { requestId } = input.payload;
      const key = computeWebPreviewReadbackKey(input.effectKey);
      const result = yield* transport.deploy(input).pipe(
        // A refresh can restore another listener while this publication is in progress.
        Effect.onError(() =>
          Effect.forEach(
            [...listeners.values()].filter(
              (listener) => listener.pendingActivation && listener.readbackKey === key,
            ),
            (listener) => listener.close,
            { discard: true },
          ),
        ),
      );
      if (result._tag !== "Confirmed") return result;
      const url = result.deployment.previewUrl;
      const pending = listeners.get(url);
      if (!pending?.pendingActivation) return result;
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: async () => {
              try {
                await writeFileAtomic(activePath(requestId), key);
              } catch (cause) {
                // This attempt exclusively created the index, but its URL was never active.
                await NodeFSP.unlink(NodePath.join(index, `${key}.json`));
                throw cause;
              }
            },
            catch: (cause) =>
              new OutboundSendError({ operation: "preview.web.activation_failed", cause }),
          }).pipe(Effect.onError(() => pending.close));
          pending.pendingActivation = false;
          for (const [other, listener] of listeners) {
            if (other !== url && listener.requestId === requestId) yield* listener.close;
          }
        }),
      );
      return result;
    });
    return {
      ...transport,
      deploy: (input: Parameters<typeof deploy>[0]) => lock.withPermits(1)(deploy(input)),
    };
  },
);
