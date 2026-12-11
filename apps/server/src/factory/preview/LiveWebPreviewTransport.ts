// @effect-diagnostics nodeBuiltinImport:off -- Stages content-addressed web preview directories and durable readback indices on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { computeBuildDirectoryDigest } from "../plugins/verifiers/web/WebVerifierPlugin.ts";
import { OutboundSendError } from "../steering/OutboundEffectSender.ts";
import {
  DEFAULT_WEB_PREVIEW_TTL_MS,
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
});
type StoredPreviewIndexRecord = typeof StoredPreviewIndexRecord.Type;

const decodeStoredRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(StoredPreviewIndexRecord),
);
const encodeStoredRecord = Schema.encodeSync(Schema.fromJsonString(StoredPreviewIndexRecord));

export interface LiveWebPreviewDeployAdapterInput {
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
  /** Base URL for serving staged previews (must be `http:` or `https:`; credentials stripped). */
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
export const verifyStagedPreviewIntegrity = async (
  previewsDir: string,
  buildDigest: string,
): Promise<boolean> => {
  const normalized = normalizeDigest(buildDigest);
  if (!SAFE_KEY_RE.test(normalized)) return false;
  const stagedDir = NodePath.join(previewsDir, normalized);
  const computed = await computeBuildDirectoryDigest(stagedDir).catch(() => null);
  return computed !== null && computed.digest === normalized;
};

const writeFileAtomic = async (filePath: string, content: string): Promise<void> => {
  const dir = NodePath.dirname(filePath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmpPath = NodePath.join(dir, `.tmp-${NodeCrypto.randomUUID()}.json`);
  await NodeFSP.writeFile(tmpPath, content, "utf8");
  await NodeFSP.rename(tmpPath, filePath);
};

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

  const lookupByReadbackKey: LiveWebPreviewTransport["lookupByReadbackKey"] = Effect.fn(
    "LiveWebPreviewTransport.lookupByReadbackKey",
  )(function* ({ readbackKey }) {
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

    const stagedExists = yield* Effect.tryPromise({
      try: async () => {
        const stat = await NodeFSP.stat(parsed.stagedDir);
        return stat.isDirectory();
      },
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
    if (!stagedExists) {
      return { _tag: "Unknown" } as const;
    }

    const sanitizedUrl = yield* sanitizeWebPreviewUrl(parsed.previewUrl);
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

      const sourceBuildDir = payload.buildDir ?? options.resolveBuildDir?.(payload) ?? null;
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

      const expectedRaw = payload.buildDigest ?? options.resolveExpectedDigest?.(payload) ?? null;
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
          await NodeFSP.mkdir(options.previewsDir, { recursive: true });
          const alreadyIntact = await verifyStagedPreviewIntegrity(
            options.previewsDir,
            buildDigest,
          );
          if (!alreadyIntact) {
            const tempStageDir = NodePath.join(
              options.previewsDir,
              `.staging-${buildDigest.slice(0, 12)}-${NodeCrypto.randomUUID()}`,
            );
            try {
              await copyDirectoryContents(computed.realBuildDir, tempStageDir);
              const stagedDigest = await computeBuildDirectoryDigest(tempStageDir);
              if (stagedDigest === null || stagedDigest.digest !== buildDigest) {
                throw new Error(
                  `Staged preview directory digest verification failed for ${buildDigest}.`,
                );
              }
              try {
                await NodeFSP.rename(tempStageDir, stagedDir);
              } catch {
                // Another concurrent writer may have raced to stage the same content-addressed digest.
                const ok = await verifyStagedPreviewIntegrity(options.previewsDir, buildDigest);
                if (!ok) {
                  throw new Error(`Failed to finalize staged preview directory ${stagedDir}.`);
                }
              }
            } finally {
              await NodeFSP.rm(tempStageDir, { recursive: true, force: true }).catch(
                () => undefined,
              );
            }
          }
        },
        catch: (cause) =>
          new OutboundSendError({
            operation: "preview.web.stage_failed",
            cause,
          }),
      });

      const now = options.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis;
      const ttlMs = payload.ttlMs ?? defaultTtlMs;
      const expiresAtMs = now + ttlMs;
      const deploymentId = `web-${buildDigest.slice(0, 16)}`;

      const rawPreviewUrl =
        options.deployAdapter !== undefined
          ? (yield* options.deployAdapter({
              deploymentId,
              readbackKey,
              stagedDir,
              buildDigest,
              expiresAtMs,
              payload,
            })).previewUrl
          : `${sanitizedBaseUrl}/${encodeURIComponent(buildDigest)}/`;
      const previewUrl = yield* sanitizeWebPreviewUrl(rawPreviewUrl);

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
        });
        yield* Effect.tryPromise({
          try: () => writeFileAtomic(indexFile, serialized),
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
