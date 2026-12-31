import * as NodeZlib from "node:zlib";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Mime from "effect/http/Mime";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  MCP_APP_MAX_HTML_BYTES,
} from "@t3tools/shared/mcpApp";
import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  HTML_RENDER_FULLSCREEN_PARAM,
  HTML_RENDER_SELECTION_PARAM,
  HTML_RENDER_SELECTION_SCRIPT,
} from "@t3tools/shared/htmlRender";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import {
  DESKTOP_READINESS_CHALLENGE_MAX_LENGTH,
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  desktopReadinessProof,
} from "@t3tools/shared/desktopReadinessProof";
import { decodeOtlpTraceRecords } from "@t3tools/shared/observability";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Function from "effect/Function";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";

import * as ServerConfig from "./config.ts";
import { ASSET_ROUTE_PREFIX, readMcpAppHtml, resolveAsset } from "./assets/AssetAccess.ts";
import { sourceControlMediaResponse } from "./assets/sourceControlMediaResponse.ts";
import { statMediaFile, streamMediaFile, type OpenMediaFile } from "./assets/MediaFile.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./assets/AttachmentUpload.ts";
import * as BrowserTraceCollector from "./observability/BrowserTraceCollector.ts";
import * as B2Gateways from "./factory/verification/VerificationGateways.ts";
import { factoryMediaResponseHeaders } from "./factory/evidence/snapshots/SnapshotHttpHandler.ts";
import * as C1Gateways from "./factory/fleet/FleetGateways.ts";
import { WorkerRegistryPort } from "./factory/fleet/registry/WorkerRegistryPort.ts";
import * as C2Gateways from "./factory/intake/IntakeGateways.ts";
import * as DGateways from "./factory/authoring/AuthoringGateways.ts";
import * as EGateways from "./factory/ops/OpsGateways.ts";
import { makeBackupHandler } from "./factory/ops/backup/BackupHttp.ts";
import { handleComputerSetup, makeComputerSetup } from "./project/ComputerSetupHttp.ts";
import { handleTeamRequests, TeamRequests } from "./factory/features/TeamRequests.ts";
import { handleProjectInvitations } from "./factory/roles/ProjectInvitations.ts";
import { handleMemberSettings } from "./factory/execution/MemberSettings.ts";
import { handleWorkerJob, type WorkerJobOperation } from "./factory/distributed/WorkerHttp.ts";
import {
  handleWorkerInstallFile,
  isWorkerInstallFile,
} from "./factory/distributed/WorkerInstall.ts";
import { presenceLayer } from "./factory/collaboration/Presence.ts";
import { handleRemoteChecks } from "./factory/distributed/OperatorHttp.ts";
import { handleMemberIdentity } from "./factory/identity/IdentityHttp.ts";
import { handleTeam } from "./factory/collaboration/Team.ts";
import { handleCollaboration } from "./factory/collaboration/Collaboration.ts";
import * as LiveViewingGateways from "./factory/liveViewing/ports/LiveViewingGateways.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { SessionStore, isSessionCredentialInvalidError } from "./auth/SessionStore.ts";
import { previewRecovery, recoverOwner } from "./factory/roles/OwnerRecovery.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ManagedLimits from "./policy/managedLimits.ts";
import {
  deriveAuthClientMetadata,
  isDirectRouteRequest,
  isLocalSocketRequest,
} from "./auth/utils.ts";
import { traceRelayRequest } from "./cloud/traceRelayRequest.ts";
import {
  appendSessionCookie,
  annotateEnvironmentRequest,
  failEnvironmentScopeRequired,
  failEnvironmentCredential,
  failEnvironmentInternal,
} from "./auth/http.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
  DESKTOP_RENDERER_ORIGINS,
  MCP_HTTP_PATH,
} from "./httpCors.ts";
import { matchesConditionalHeaders, matchesIfNoneMatch, weakFileEtag } from "./httpConditional.ts";
import { allowLongUpload } from "./httpResponseErrorGuard.ts";
import { requestUrl } from "./requestUrl.ts";
import { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import { AuditEventCategory, type AuditExportFormat } from "@t3tools/contracts/factoryCompliance";
import { FACTORY_LIVE_VIEWING_HTTP_PREFIX } from "@t3tools/contracts/factoryLiveViewing";
import { FactoryCheckpointId } from "@t3tools/contracts/factoryCheckpoints";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SnapshotId } from "@t3tools/contracts/factorySnapshots";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import { WorkflowDefId, type WorkflowExportFormat } from "@t3tools/contracts/factoryAuthoring";

const OTLP_TRACES_PROXY_PATH = "/api/observability/v1/traces";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
// Opaque origin blocks cookies, storage and API access while allowing scripts.
// Agent HTML can open without a click, so disallow blocking modals.
const HTML_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-downloads";

const XML_DOCUMENT_MIME_TYPE_PATTERN = /(?:\/xml(?:$|-)|\+xml$)/i;
// Proxies may strip disposition; force document-capable downloads to octet-stream.
const DOWNLOAD_MIME_TYPE_PATTERN = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;
const isSafeDownloadMimeType = (mimeType: string): boolean =>
  DOWNLOAD_MIME_TYPE_PATTERN.test(mimeType) &&
  !/^text\/html$/i.test(mimeType.trim()) &&
  !XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType.trim());

// The served type and its sandbox policy come from this one answer, so they cannot disagree.
const inlineAssetMimeType = (filePath: string, claimed: string | undefined): string => {
  const claimedType = claimed?.split(";", 1)[0]?.trim().toLowerCase();
  if (claimedType !== undefined && DOWNLOAD_MIME_TYPE_PATTERN.test(claimedType)) return claimedType;
  return (
    hostPreviewMimeTypeFromExtension(/\.[^./\\]+$/.exec(filePath)?.[0] ?? "") ??
    Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream")
  );
};

export function downloadContentDisposition(fileName?: string): string {
  if (fileName === undefined) {
    return "attachment";
  }
  // toWellFormed: encodeURIComponent throws URIError on unpaired surrogates.
  const sanitized = fileName.toWellFormed().replace(/[\p{Cc}"\\]/gu, "_");
  // Some clients decode percent escapes in the legacy filename. Keep the literal name in filename*.
  const asciiFallback = sanitized.replace(/[^\u0020-\u007e]|%(?=[0-9a-f]{2})/gi, "_");
  const needsExtended = asciiFallback !== sanitized;
  const extendedName = encodeURIComponent(sanitized).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"${
    needsExtended ? `; filename*=UTF-8''${extendedName}` : ""
  }`;
}

export function assetResponseHeaders(
  filePath: string,
  options?: {
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
  },
): Record<string, string> {
  const base = { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" };
  if (options?.download) {
    return {
      ...base,
      "Content-Disposition": downloadContentDisposition(options.fileName),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type":
        options.mimeType !== undefined && isSafeDownloadMimeType(options.mimeType)
          ? options.mimeType
          : "application/octet-stream",
    };
  }
  const mimeType = inlineAssetMimeType(filePath, options?.mimeType);
  if (mimeType === "text/html") {
    return {
      ...base,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": HTML_CONTENT_SECURITY_POLICY,
    };
  }
  return {
    ...base,
    "Content-Type": mimeType,
    // XML types render as documents, so they get the same policy as SVG.
    ...(XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType)
      ? { "Content-Security-Policy": SVG_CONTENT_SECURITY_POLICY }
      : {}),
  };
}

function assetByteRange(header: string, size: bigint) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  if (first !== null && last !== null && last < first) return null;
  if (size === 0n || (first !== null && first >= size) || (first === null && last === 0n)) {
    return { _tag: "Unsatisfiable" as const };
  }
  const start = first ?? (last! >= size ? 0n : size - last!);
  const end = first === null || last === null || last >= size ? size - 1n : last;
  if (!Number.isSafeInteger(Number(start)) || !Number.isSafeInteger(Number(end))) {
    return { _tag: "Unsatisfiable" as const };
  }
  return {
    _tag: "Range" as const,
    offset: start,
    bytesToRead: end - start + 1n,
    contentRange: `bytes ${start}-${end}/${size}`,
  };
}

const FILE_PREVIEW_ETAG_MAX_BYTES = MCP_APP_MAX_HTML_BYTES;

const readBoundedFile = Effect.fn("readBoundedFile")(function* (filePath: string, limit: number) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(filePath);
  if (info.size > BigInt(limit)) return null;
  const chunks = yield* Stream.runCollect(fs.stream(filePath, { bytesToRead: limit + 1 }));
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  if (size > limit) return null;
  const bytes = new Uint8Array(size);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.byteLength;
  }
  return bytes;
});

const bytesOrHeadResponse = (
  body: Uint8Array,
  headers: Record<string, string>,
  method: "GET" | "HEAD",
  contentType?: string,
) =>
  method === "HEAD"
    ? HttpServerResponse.stream(Stream.empty, {
        status: 200,
        headers,
        contentLength: body.byteLength,
        ...(contentType !== undefined ? { contentType } : {}),
      })
    : HttpServerResponse.uint8Array(body, {
        headers,
        ...(contentType !== undefined ? { contentType } : {}),
      });

const filePreviewHashedResponse = Effect.fn("filePreviewHashedResponse")(function* (
  body: Uint8Array,
  headers: Record<string, string>,
  method: "GET" | "HEAD",
  ifNoneMatch: string | undefined,
  options?: { readonly acceptRanges?: boolean; readonly rangeHeader?: string },
) {
  const digest = yield* Digest.Digest;
  const hash = yield* digest.digestHex(Digest.sha256, body);
  const etag = `W/"fp-${hash.slice(0, 32)}"`;
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return HttpServerResponse.empty({
      status: 304,
      headers: { ...headers, ETag: etag, Vary: "Accept-Encoding" },
    });
  }
  if (options?.acceptRanges) {
    headers["Accept-Ranges"] = "bytes";
  }
  if (options?.rangeHeader) {
    const range = assetByteRange(options.rangeHeader, BigInt(body.byteLength));
    if (range?._tag === "Unsatisfiable") {
      return HttpServerResponse.empty({
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${body.byteLength}` },
      });
    }
    if (range?._tag === "Range") {
      const start = Number(range.offset);
      return HttpServerResponse.uint8Array(
        body.subarray(start, start + Number(range.bytesToRead)),
        {
          status: 206,
          headers: { ...headers, "Content-Range": range.contentRange },
        },
      );
    }
  }
  headers.ETag = etag;
  return bytesOrHeadResponse(body, headers, method);
});

export const assetFileResponse = Effect.fn("assetFileResponse")(function* (
  asset: {
    readonly path: string;
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
    readonly file?: OpenMediaFile;
    readonly renderIntent?: "mcp-app" | "file-preview";
    readonly mcpAppDocumentProof?: string;
    readonly htmlRenderScript?: string;
  },
  rangeHeader?: string,
  ifRangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
  isFrameNavigation = false,
  conditionalHeaders?: {
    readonly ifNoneMatch?: string | undefined;
    readonly ifModifiedSince?: string | undefined;
  },
) {
  const headers = assetResponseHeaders(asset.path, asset);
  const isFilePreview = asset.renderIntent === "file-preview";
  if (isFilePreview) {
    // The signed URL stays the same while the workspace file changes, so a reload must revalidate.
    headers["Cache-Control"] = "private, no-cache";
  }
  if (
    asset.renderIntent === "mcp-app" &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    const bytes = yield* readMcpAppHtml(asset.path);
    if (bytes === null) {
      return HttpServerResponse.text("MCP app is too large to preview.", { status: 413 });
    }
    const html = Function.pipe(
      new TextDecoder().decode(bytes),
      injectMcpAppThemeBootstrap,
      injectMcpAppCookieBootstrap,
    );
    // Never return the proof in a readable cross-origin fetch or cache it for one.
    const proof = asset.mcpAppDocumentProof;
    if (proof !== undefined) headers["Cache-Control"] = "private, no-store";
    headers["Referrer-Policy"] = "no-referrer";
    const body = new TextEncoder().encode(
      proof === undefined || isFrameNavigation ? injectMcpAppDocumentBootstrap(html, proof) : html,
    );
    return bytesOrHeadResponse(body, headers, method);
  }
  const isFilePreviewHtml =
    isFilePreview && !asset.download && headers["Content-Type"] === "text/html; charset=utf-8";
  if (isFilePreviewHtml) {
    const bytes = yield* readMcpAppHtml(asset.path);
    // A page too large to buffer falls through and is served as is, without scroll restoration.
    if (bytes !== null) {
      const script = new TextEncoder().encode(FILE_PREVIEW_SCROLL_SCRIPT);
      const body = new Uint8Array(bytes.byteLength + script.byteLength);
      body.set(bytes);
      body.set(script, bytes.byteLength);
      return yield* filePreviewHashedResponse(
        body,
        headers,
        method,
        conditionalHeaders?.ifNoneMatch,
      );
    }
  }
  if (
    asset.htmlRenderScript &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(asset.path);
    const modifiedAt = Option.getOrUndefined(info.mtime);
    if (modifiedAt !== undefined) {
      // The page is the file plus the script, so a T3 update that changes the script must miss.
      const scriptHash = Hash.string(asset.htmlRenderScript).toString(16);
      headers.ETag = weakFileEtag(info.size, modifiedAt.getTime(), `${scriptHash}-`);
    }
    if (matchesIfNoneMatch(conditionalHeaders?.ifNoneMatch, headers.ETag)) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }
    if (method === "HEAD") {
      return HttpServerResponse.stream(Stream.empty, { status: 200, headers });
    }
    return HttpServerResponse.stream(
      fs
        .stream(asset.path)
        .pipe(Stream.concat(Stream.make(new TextEncoder().encode(asset.htmlRenderScript)))),
      { headers },
    );
  }
  const mediaFile = asset.file;
  const mediaInfo = mediaFile ? yield* statMediaFile(asset.path, mediaFile) : undefined;
  const isMedia = /^(?:audio|video)\//i.test(asset.mimeType ?? "");
  if (isMedia) {
    // Without file identity, validators cannot guarantee byte equality; attachments must also expire with their URL.
    headers["Cache-Control"] = "private, no-store";
  }
  const hasRangeRequest = method === "GET" && Boolean(rangeHeader) && ifRangeHeader === undefined;
  const isAudioOrVideo = isMedia || /^(?:audio|video)\//i.test(headers["Content-Type"] ?? "");
  if (
    isFilePreview &&
    !isFilePreviewHtml &&
    !mediaFile &&
    !isAudioOrVideo &&
    (!hasRangeRequest || conditionalHeaders?.ifNoneMatch !== undefined)
  ) {
    // Workspace dependencies share a signed URL across edits; hash bounded bytes instead of relying on size/mtime.
    const bytes = yield* readBoundedFile(asset.path, FILE_PREVIEW_ETAG_MAX_BYTES);
    if (bytes !== null) {
      return yield* filePreviewHashedResponse(
        bytes,
        headers,
        method,
        conditionalHeaders?.ifNoneMatch,
        {
          acceptRanges: true,
          ...(hasRangeRequest && rangeHeader !== undefined ? { rangeHeader } : {}),
        },
      );
    }
  }
  let fileInfo: FileSystem.File.Info | undefined;
  if (!isMedia && !isFilePreview) {
    if (mediaInfo) {
      headers["Last-Modified"] = mediaInfo.mtime.toUTCString();
      headers.ETag = weakFileEtag(mediaInfo.size, mediaInfo.mtimeMs);
    } else {
      const fs = yield* FileSystem.FileSystem;
      fileInfo = yield* fs.stat(asset.path);
      const modifiedAt = Option.getOrUndefined(fileInfo.mtime);
      if (modifiedAt !== undefined) {
        headers["Last-Modified"] = modifiedAt.toUTCString();
        headers.ETag = weakFileEtag(fileInfo.size, modifiedAt.getTime());
      }
    }
    // Same-second overwrites share HTTP-date precision; only revalidate signed files with ETag.
    if (matchesIfNoneMatch(conditionalHeaders?.ifNoneMatch, headers.ETag)) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }
  }
  let status = 200;
  let offset = 0n;
  let bytesToRead: bigint | undefined;
  {
    headers["Accept-Ranges"] = "bytes";
    // If-Range requires a matching validator. A full response is safe when we cannot validate it.
    if (method === "GET" && rangeHeader && ifRangeHeader === undefined) {
      const fs = yield* FileSystem.FileSystem;
      const info = mediaInfo ?? fileInfo ?? (yield* fs.stat(asset.path));
      const range = assetByteRange(rangeHeader, info.size);
      if (range?._tag === "Unsatisfiable") {
        return HttpServerResponse.empty({
          status: 416,
          headers: { ...headers, "Content-Range": `bytes */${info.size}` },
        });
      }
      if (range?._tag === "Range") {
        status = 206;
        offset = range.offset;
        bytesToRead = range.bytesToRead;
        headers["Content-Range"] = range.contentRange;
      }
    }
  }
  if (mediaFile && mediaInfo) {
    const size = bytesToRead ?? mediaInfo.size;
    headers["Content-Length"] = String(size);
    if (method === "HEAD" || size === 0n) {
      return HttpServerResponse.stream(Stream.empty, { status, headers });
    }
    const body = streamMediaFile(mediaFile, offset, size);
    if (!body) {
      return HttpServerResponse.text("File is too large to preview.", { status: 413 });
    }
    return HttpServerResponse.stream(body, {
      status,
      headers,
    });
  }
  const response = yield* HttpServerResponse.file(asset.path, {
    status,
    offset,
    bytesToRead,
    headers,
  });
  if (isMedia || headers.ETag === undefined) {
    return response.pipe(
      HttpServerResponse.removeHeader("etag"),
      HttpServerResponse.removeHeader("last-modified"),
    );
  }
  return HttpServerResponse.setHeader(response, "etag", headers.ETag);
});

// The default body limit for API routes. Routes that take more set their own limit.
export const API_MAX_BODY_BYTES = 1024 * 1024;
export const layerApiBodyLimit = HttpRouter.middleware(
  Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
).layer;

// Node's async zlib runs on the libuv threadpool, which a pending macOS privacy prompt can
// wedge with blocked fs calls. Small in-memory bodies (the environment descriptor's 1 s
// fallback, API JSON) compress synchronously so they still answer; larger ones stay async.
const SYNC_COMPRESSION_MAX_BYTES = 64 * 1024;

const compressSync = (
  data: Uint8Array,
  algorithm: HttpPlatform.CompressionAlgorithm,
  level: number | undefined,
): Uint8Array => {
  switch (algorithm) {
    case "gzip":
      return NodeZlib.gzipSync(data, { level });
    case "deflate":
      return NodeZlib.deflateSync(data, { level });
    case "br":
      return NodeZlib.brotliCompressSync(data, {
        params: {
          ...(level === undefined ? {} : { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: level }),
          [NodeZlib.constants.BROTLI_PARAM_SIZE_HINT]: data.byteLength,
        },
      });
    case "zstd":
      return NodeZlib.zstdCompressSync(
        data,
        level === undefined
          ? undefined
          : { params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: level } },
      );
  }
};

const encodedResponse = (
  response: HttpServerResponse.HttpServerResponse,
  algorithm: HttpPlatform.CompressionAlgorithm,
  compressed: Uint8Array,
  contentType: string | undefined,
) => {
  const vary = response.headers.vary;
  const varyHasEncoding = vary?.toLowerCase().includes("accept-encoding") === true;
  const etag = response.headers.etag;
  return HttpServerResponse.setHeaders(
    HttpServerResponse.setBody(
      response,
      HttpBody.uint8Array(compressed, response.headers["content-type"] ?? contentType),
    ),
    {
      "content-length": String(compressed.byteLength),
      "content-encoding": algorithm,
      vary: varyHasEncoding ? vary : vary ? `${vary}, Accept-Encoding` : "Accept-Encoding",
      ...(etag !== undefined && !etag.startsWith("W/") ? { etag: `W/${etag}` } : {}),
    },
  );
};

const withSyncCompression = (compression: HttpPlatform.Compression): HttpPlatform.Compression => ({
  algorithms: compression.algorithms,
  compressResponse(response, algorithm, options) {
    const body = response.body;
    if (body._tag !== "Uint8Array" || body.body.byteLength > SYNC_COMPRESSION_MAX_BYTES) {
      return compression.compressResponse(response, algorithm, options);
    }
    return Effect.succeed(
      encodedResponse(
        response,
        algorithm,
        compressSync(body.body, algorithm, options?.level),
        body.contentType,
      ),
    );
  },
});

interface ImmutableAsset {
  readonly encodings: Map<HttpPlatform.CompressionAlgorithm, Uint8Array>;
  readonly size: number;
  readonly contentType: string;
  readonly read: Effect.Effect<Uint8Array, PlatformError.PlatformError>;
}

// The static route marks GET bodies of hashed build assets here. Compression is negotiated
// after the route returns, so this is how the encoder finds the asset's cached encodings.
const immutableAssetBodies = new WeakMap<HttpBody.HttpBody, ImmutableAsset>();

// Every fresh browser asks for the same hashed build assets, so each is compressed once per
// encoding and file version. A miss reads the whole file before compressing: one code path
// then covers opened files and Electron's no-handle fallback, whatever their size.
const withImmutableAssetCache = (
  compression: HttpPlatform.Compression,
): HttpPlatform.Compression => ({
  algorithms: compression.algorithms,
  compressResponse(response, algorithm, options) {
    const asset = immutableAssetBodies.get(response.body);
    if (asset === undefined) return compression.compressResponse(response, algorithm, options);
    const cached = asset.encodings.get(algorithm);
    if (cached !== undefined) {
      return Effect.succeed(encodedResponse(response, algorithm, cached, asset.contentType));
    }
    return asset.read.pipe(
      Effect.flatMap((bytes) =>
        compression
          .compressResponse(
            HttpServerResponse.setBody(
              response,
              HttpBody.uint8Array(bytes, response.headers["content-type"] ?? asset.contentType),
            ),
            algorithm,
            options,
          )
          .pipe(
            Effect.map((encoded) => {
              // A file truncated while it was read must not become the cached copy.
              if (bytes.byteLength === asset.size && encoded.body._tag === "Uint8Array") {
                asset.encodings.set(algorithm, encoded.body.body);
              }
              return encoded;
            }),
          ),
      ),
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  },
});

const compressionMiddleware = HttpMiddleware.compression({
  algorithms: ["zstd", "br", "gzip", "deflate"],
  levels: { zstd: 5, br: 5, gzip: 6 },
  minSize: 512,
});

export const layerHttpCompression = HttpRouter.middleware(
  (httpApp) =>
    compressionMiddleware(httpApp).pipe(
      Effect.updateService(HttpPlatform.HttpPlatform, (platform) => ({
        ...platform,
        compression: withImmutableAssetCache(withSyncCompression(platform.compression)),
      })),
    ),
  { global: true },
);

function withVaryOrigin(
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse {
  const existing = response.headers.vary;
  if (
    existing !== undefined &&
    existing.split(",").some((token) => token.trim().toLowerCase() === "origin")
  ) {
    return response;
  }
  return HttpServerResponse.setHeader(
    response,
    "vary",
    existing ? `${existing}, Origin` : "Origin",
  );
}

export const layerBrowserApiCors = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const devOrigin = config.devUrl?.origin;
    // Credentialed dev requests need explicit Vite/Electron origins; originless desktop/native
    // requests and packaged servers use the non-credentialed wildcard.
    const wildcardCors = HttpMiddleware.cors({
      allowedMethods: browserApiCorsAllowedMethods,
      allowedHeaders: browserApiCorsAllowedHeaders,
      exposedHeaders: browserApiCorsExposedHeaders,
      maxAge: 600,
    });
    const devCors = devOrigin
      ? HttpMiddleware.cors({
          allowedOrigins: [devOrigin, ...DESKTOP_RENDERER_ORIGINS, ...config.devAllowedOrigins],
          credentials: true,
          allowedMethods: browserApiCorsAllowedMethods,
          allowedHeaders: browserApiCorsAllowedHeaders,
          exposedHeaders: browserApiCorsExposedHeaders,
          maxAge: 600,
        })
      : undefined;
    return HttpRouter.middleware(
      (httpEffect) => {
        const withWildcardCors = wildcardCors(httpEffect);
        const withDevCors = devCors ? devCors(httpEffect) : undefined;
        return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const path = request.url.split("?", 1)[0];
          if (path === MCP_HTTP_PATH || path?.startsWith(`${MCP_HTTP_PATH}/up/`)) return httpEffect;
          if (!withDevCors) return withWildcardCors;
          if (request.headers.origin !== undefined) return withDevCors;
          if (request.method === "OPTIONS") {
            return Effect.map(withWildcardCors, withVaryOrigin);
          }
          return HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(withVaryOrigin(response)),
          ).pipe(Effect.andThen(withWildcardCors));
        });
      },
      { global: true },
    );
  }),
);

function isLoopbackHostname(hostname: string): boolean {
  const normalizedHostname = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return LOOPBACK_HOSTNAMES.has(normalizedHostname);
}

function resolveDevRedirectUrl(devUrl: URL, requestUrl: URL): string {
  const redirectUrl = new URL(devUrl.toString());
  redirectUrl.pathname = requestUrl.pathname;
  redirectUrl.search = requestUrl.search;
  redirectUrl.hash = requestUrl.hash;
  return redirectUrl.toString();
}

export const authenticateRawRouteWithScope =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentCredential(error),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
    return session;
  });

export const layerServerEnvironmentHttpApi = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    return handlers.handle(
      "descriptor",
      Effect.fn("environment.metadata.descriptor")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.identifier);
        return yield* serverEnvironment.getDescriptor;
      }, traceRelayRequest),
    );
  }),
);

// Answers only for a launch that was handed a readiness secret, so the desktop app can tell the
// backend it started from any other listener at the same address.
export const layerDesktopReadinessProofRoute = HttpRouter.add(
  "GET",
  DESKTOP_READINESS_PROOF_PATH,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const secret = config.desktopReadinessSecret;
    const challenge = Option.getOrUndefined(requestUrl(request))?.searchParams.get(
      DESKTOP_READINESS_CHALLENGE_PARAM,
    );
    if (
      secret === undefined ||
      !challenge ||
      challenge.length > DESKTOP_READINESS_CHALLENGE_MAX_LENGTH
    ) {
      return HttpServerResponse.empty({ status: 404 });
    }
    return HttpServerResponse.text(yield* desktopReadinessProof(secret, challenge));
  }),
);

class DecodeOtlpTraceRecordsError extends Schema.TaggedError<DecodeOtlpTraceRecordsError>()(
  "DecodeOtlpTraceRecordsError",
  { cause: Schema.Defect() },
) {}

// Tracing once-per-second renderer exports would create more spans than it forwards.
export const layerOtlpTracesProxyRoute = HttpRouter.add(
  "POST",
  OTLP_TRACES_PROXY_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const otlpTracesUrl = config.otlpTracesUrl;
    const otlpHeaders = config.otlpTracesExport.headers;
    const browserTraceCollector = yield* BrowserTraceCollector.BrowserTraceCollector;
    const httpClient = yield* HttpClient.HttpClient;
    const serialization = yield* OtlpSerialization.OtlpSerialization;
    const bodyJson = Function.cast<unknown, OtlpTracer.TraceData>(yield* request.json);

    yield* Effect.try({
      try: () => decodeOtlpTraceRecords(bodyJson),
      catch: (cause) => new DecodeOtlpTraceRecordsError({ cause }),
    }).pipe(
      Effect.flatMap((records) => browserTraceCollector.record(records)),
      Effect.catch((cause) => Effect.logWarning("Failed to decode browser OTLP traces", { cause })),
    );

    if (otlpTracesUrl === undefined) {
      return HttpServerResponse.empty({ status: 204 });
    }

    return yield* httpClient
      .post(otlpTracesUrl, {
        body: serialization.traces(bodyJson),
        headers: otlpHeaders,
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to export browser OTLP traces", {
            cause,
            otlpTracesUrl: HttpObservability.redactConfiguredUrl(otlpTracesUrl),
          }),
        ),
        // The configured URL can carry a collector key under any query name.
        HttpObservability.redactingEveryUrlParam,
        // The spans are already recorded locally; a failure here would pause the browser
        // exporter and drop later spans from local diagnostics too.
        Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 204 })),
      );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
    HttpMiddleware.decompression({ maxDecompressedSize: API_MAX_BODY_BYTES }),
    Effect.withTracerEnabled(false),
  ),
);

const OWNER_RECOVERY_PATH = "/api/factory/owner-recovery";
const UNTRACED_REQUEST_PATHS: ReadonlySet<string> = new Set([
  OTLP_TRACES_PROXY_PATH,
  OWNER_RECOVERY_PATH,
]);

// HttpRouter.serve builds routes privately; provide the server-wide TracerDisabledWhen to the served layer.
const layerUntracedRequests = Layer.succeed(HttpMiddleware.TracerDisabledWhen)((request) => {
  const queryIndex = request.url.indexOf("?");
  return UNTRACED_REQUEST_PATHS.has(
    queryIndex === -1 ? request.url : request.url.slice(0, queryIndex),
  );
});

// Signed URLs carry their bearer token in the path; spans and request logs record it as REDACTED.
const SIGNED_URL_ROUTE_OPTIONS = { redactedParams: ["*"] };

export const withUntracedRequests = Layer.provide(layerUntracedRequests);

// Request spans otherwise parent to the server's lifetime span, so every request shares one trace id.
export const withRootRequestSpans = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.fromBuild((memoMap, scope) =>
    Layer.buildWithMemoMap(layer, memoMap, scope).pipe(
      // ParentSpan is optional to every reader, so removing it leaves R satisfied.
      Effect.updateContext(
        (context: Context.Context<R>) =>
          Context.omit(Tracer.ParentSpan)(context) as Context.Context<R>,
      ),
    ),
  );

export const layerAssetRoute = HttpRouter.add(
  "GET",
  `${ASSET_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const suffix = url.value.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    const separatorIndex = suffix.indexOf("/");
    if (separatorIndex <= 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const asset = yield* resolveAsset(
      suffix.slice(0, separatorIndex),
      suffix.slice(separatorIndex + 1),
    );
    if (!asset) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    if (asset.kind === "bytes") {
      const digest = yield* Digest.Digest;
      const hash = yield* digest.digestHex(Digest.sha256, asset.bytes);
      const etag = `W/"b-${hash.slice(0, 32)}"`;
      const headers = {
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
        etag,
      };
      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
        return HttpServerResponse.empty({
          status: 304,
          headers: { ...headers, vary: "Accept-Encoding" },
        });
      }
      return bytesOrHeadResponse(
        asset.bytes,
        headers,
        request.method === "HEAD" ? "HEAD" : "GET",
        asset.mimeType,
      );
    }
    if (asset.kind === "source-control-media") {
      return yield* sourceControlMediaResponse(asset, request.headers).pipe(
        Effect.tapError((cause) =>
          // The URL can carry a token in its query string, and the error keeps the request it
          // failed on; the host and the failure kind are enough to diagnose.
          Effect.logWarning("Failed to fetch source control media.", {
            host: URL.canParse(asset.url) ? new URL(asset.url).host : undefined,
            reason: cause.reason._tag,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.empty({
            status: 502,
            headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
          }),
        ),
      );
    }
    return yield* assetFileResponse(
      {
        ...asset,
        htmlRenderScript:
          (url.value.searchParams.has(HTML_RENDER_FULLSCREEN_PARAM)
            ? HTML_RENDER_ESCAPE_SCRIPT
            : "") +
          (url.value.searchParams.has(HTML_RENDER_SELECTION_PARAM)
            ? HTML_RENDER_SELECTION_SCRIPT
            : ""),
      },
      request.method === "GET" ? request.headers.range : undefined,
      request.headers["if-range"],
      request.method === "HEAD" ? "HEAD" : "GET",
      request.headers.origin === undefined &&
        (request.headers["sec-fetch-mode"] ?? "navigate") === "navigate" &&
        (request.headers["sec-fetch-dest"] ?? "iframe") === "iframe",
      {
        ifNoneMatch: request.headers["if-none-match"],
        ifModifiedSince: request.headers["if-modified-since"],
      },
    ).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

export const layerAttachmentUploadRoute = HttpRouter.add(
  "POST",
  `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const token = url.value.pathname.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
    if (!token) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const claims = yield* validateAttachmentUploadToken(token);
    if (!claims) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const contentLengthHeader = request.headers["content-length"];
    if (
      contentLengthHeader !== undefined &&
      (!Number.isInteger(Number(contentLengthHeader)) ||
        Number(contentLengthHeader) !== claims.sizeBytes)
    ) {
      return HttpServerResponse.text("Content-Length must match the upload size.", {
        status: 400,
      });
    }

    const large = claims.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES;
    // A relay or tunnel has its own body limit, and the bytes travel on this request.
    if (large && !isDirectRouteRequest(request)) {
      return HttpServerResponse.text("This connection accepts files up to 50 MB.", {
        status: 413,
      });
    }

    // The store reads the body only after it accepts the upload, so a refused upload keeps its time
    // limit. The request stream stays in the route scope until the response is sent.
    const scope = yield* Effect.scope;
    const body = Stream.fromPull(
      Effect.suspend(() => {
        if (large) allowLongUpload(NodeHttpServerRequest.toIncomingMessage(request));
        return Stream.toPull(request.stream);
      }).pipe(Effect.provideService(Scope.Scope, scope)),
    );
    const stored = yield* storeAttachmentUpload(claims, body);
    if (stored.ok) return HttpServerResponse.empty({ status: 204 });
    // Closing the connection with much of the body unread can lose the answer, so a full disk is
    // reported after the rest is read. A large or unsized body could hold the request open.
    if (stored.status === 507 && !large && contentLengthHeader !== undefined) {
      yield* Stream.runDrain(body).pipe(Effect.ignore);
    }
    return HttpServerResponse.text(stored.detail, { status: stored.status });
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

const FACTORY_EVIDENCE_CONTENT_PREFIX = "/api/factory/evidence/";
const FACTORY_SNAPSHOT_CONTENT_PREFIX = "/api/factory/snapshots/";
const FACTORY_MEDIA_CONTENT_SUFFIX = "/content";

// S1-08 & R7: Explicit body-size caps for all raw `/api/factory/*` HTTP routes mounted outside HttpApi.
const FACTORY_JSON_MAX_BODY_BYTES = 64 * 1024;
const FACTORY_LIVE_VIEWING_FRAME_MAX_BODY_BYTES = 2 * 1024 * 1024;
const FACTORY_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
const FACTORY_CHECKPOINT_MAX_BODY_BYTES = 32 * 1024 * 1024;

const withFactoryMaxBodySize = (maxBytes: number) =>
  Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes));

const isLiveViewingFramePushRequest = (request: HttpServerRequest.HttpServerRequest): boolean => {
  if (request.method.toUpperCase() !== "POST") return false;
  const url = requestUrl(request);
  const rawPathname = Option.isSome(url)
    ? url.value.pathname
    : (request.url.split("?", 1)[0] ?? "");
  const pathname =
    rawPathname.endsWith("/") && rawPathname.length > 1 ? rawPathname.slice(0, -1) : rawPathname;
  if (!pathname.startsWith(`${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/`)) return false;
  const segments = pathname.slice(FACTORY_LIVE_VIEWING_HTTP_PREFIX.length + 1).split("/");
  return segments.length === 3 && segments[0] === "sessions" && segments[2] === "frames";
};

const isHttpBodyTooLargeError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("reason" in error)) return false;
  const reason = (error as { readonly reason?: unknown }).reason;
  if (typeof reason !== "object" || reason === null) return false;
  const parsed = reason as { readonly _tag?: unknown; readonly reason?: unknown };
  return parsed._tag === "RequestParseError" && parsed.reason === "BodyTooLarge";
};

const isContentLengthOverLimit = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): boolean => {
  const raw = request.headers["content-length"];
  if (typeof raw !== "string") return false;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed > maxBytes;
};

const extractBearerToken = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
): string | null => {
  const raw = headerValue(headers, "authorization");
  if (raw === null) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return match?.[1] ?? null;
};

// S1-08: Verify worker credential token via WorkerRegistryPort (headers only) BEFORE reading/buffering any request body.
const verifyWorkerCredentialBeforeBody = Effect.fn("http.verifyWorkerCredentialBeforeBody")(
  function* (
    workerId: WorkerId,
    headers: HttpServerRequest.HttpServerRequest["headers"],
    options?: {
      readonly requiredKind?: "enrollment" | "short_lived";
      readonly allowRevoked?: boolean;
    },
  ): Effect.fn.Return<HttpServerResponse.HttpServerResponse | null> {
    const bearerToken = extractBearerToken(headers);
    if (bearerToken === null) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "unauthorized",
          message: "Missing or invalid worker Bearer authorization header.",
        },
        { status: 401, headers: C1_FLEET_HEADERS },
      );
    }
    const registryOpt = yield* Effect.serviceOption(WorkerRegistryPort);
    if (Option.isNone(registryOpt)) {
      return null;
    }
    const authScope =
      options?.requiredKind !== undefined || options?.allowRevoked !== undefined
        ? {
            ...(options.requiredKind === undefined ? {} : { requiredKind: options.requiredKind }),
            ...(options.allowRevoked === undefined ? {} : { allowRevoked: options.allowRevoked }),
          }
        : undefined;
    return yield* registryOpt.value.authenticateWorkerToken(workerId, bearerToken, authScope).pipe(
      Effect.as<HttpServerResponse.HttpServerResponse | null>(null),
      Effect.catch((error) => {
        if (error.reason === "worker_revoked") {
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { error: "worker_revoked", message: error.message },
              { status: 403, headers: C1_FLEET_HEADERS },
            ),
          );
        }
        if (error.reason === "invalid_token" || error.reason === "not_found") {
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { error: "unauthorized", message: error.message },
              { status: 401, headers: C1_FLEET_HEADERS },
            ),
          );
        }
        return Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: "worker_auth_error", message: error.message },
            { status: 500, headers: C1_FLEET_HEADERS },
          ),
        );
      }),
    );
  },
);

const hasBearerAuthorizationHeader = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
): boolean => extractBearerToken(headers) !== null;

const hasWebhookSignatureHeader = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
): boolean => {
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    const normalized = key.toLowerCase();
    if (
      normalized.includes("signature") ||
      normalized.includes("integrity") ||
      normalized.includes("hmac")
    ) {
      return true;
    }
  }
  return false;
};

const payloadTooLargeJsonResponse = (headers: Readonly<Record<string, string>>) =>
  HttpServerResponse.jsonUnsafe(
    {
      error: "payload_too_large",
      message: "Request body exceeds maximum allowed size.",
    },
    { status: 413, headers },
  );

const extractFactoryMediaId = (
  request: HttpServerRequest.HttpServerRequest,
  prefix: string,
): string | null => {
  const url = requestUrl(request);
  if (Option.isNone(url)) return null;
  const { pathname } = url.value;
  if (!pathname.startsWith(prefix) || !pathname.endsWith(FACTORY_MEDIA_CONTENT_SUFFIX)) {
    return null;
  }
  const encodedId = pathname.slice(prefix.length, -FACTORY_MEDIA_CONTENT_SUFFIX.length);
  if (encodedId.length === 0 || encodedId.includes("/")) return null;
  try {
    const decoded = decodeURIComponent(encodedId).trim();
    return decoded.length > 0 && !decoded.includes("/") && decoded !== ".." && decoded !== "."
      ? decoded
      : null;
  } catch {
    return null;
  }
};

export const layerFactoryEvidenceMediaRoute = HttpRouter.add(
  "GET",
  `${FACTORY_EVIDENCE_CONTENT_PREFIX}:artifactId${FACTORY_MEDIA_CONTENT_SUFFIX}`,
  Effect.gen(function* () {
    const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawId = extractFactoryMediaId(request, FACTORY_EVIDENCE_CONTENT_PREFIX);
    const baseHeaders = {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    };
    if (rawId === null) {
      return HttpServerResponse.text("Bad Request", { status: 400, headers: baseHeaders });
    }
    const media = yield* B2Gateways.B2MediaGateway;
    const result = yield* media.readEvidenceArtifact(ArtifactId.make(rawId), session);
    switch (result._tag) {
      case "Ok": {
        const headers = factoryMediaResponseHeaders(result.mimeType);
        return HttpServerResponse.uint8Array(result.bytes, {
          contentType: headers["Content-Type"] ?? result.mimeType,
          headers,
        });
      }
      case "Forbidden":
        return HttpServerResponse.text(result.message, { status: 403, headers: baseHeaders });
      case "NotFound":
        return HttpServerResponse.text(result.message, { status: 404, headers: baseHeaders });
    }
  }).pipe(
    withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES),
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);

export const layerFactorySnapshotMediaRoute = HttpRouter.add(
  "GET",
  `${FACTORY_SNAPSHOT_CONTENT_PREFIX}:snapshotId${FACTORY_MEDIA_CONTENT_SUFFIX}`,
  Effect.gen(function* () {
    const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const baseHeaders = {
      "X-Factory-Evidence-Store": "ambient",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    };
    const rawId = extractFactoryMediaId(request, FACTORY_SNAPSHOT_CONTENT_PREFIX);
    if (rawId === null) {
      return HttpServerResponse.text("Bad Request", { status: 400, headers: baseHeaders });
    }
    const media = yield* B2Gateways.B2MediaGateway;
    const result = yield* media.readAmbientSnapshot(SnapshotId.make(rawId), session);
    switch (result._tag) {
      case "Ok": {
        const headers = factoryMediaResponseHeaders(result.mimeType, {
          "X-Factory-Evidence-Store": "ambient",
        });
        return HttpServerResponse.uint8Array(result.bytes, {
          contentType: headers["Content-Type"] ?? result.mimeType,
          headers,
        });
      }
      case "Forbidden":
        return HttpServerResponse.text(result.message, { status: 403, headers: baseHeaders });
      case "NotFound":
        return HttpServerResponse.text(result.message, { status: 404, headers: baseHeaders });
    }
  }).pipe(
    withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES),
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);

export const layerFactoryB2MediaRoutes = Layer.mergeAll(
  layerFactoryEvidenceMediaRoute,
  layerFactorySnapshotMediaRoute,
);

const FACTORY_FLEET_WORKERS_PREFIX = "/api/factory/fleet/workers/";
const FACTORY_FLEET_CHECKPOINTS_PREFIX = "/api/factory/fleet/checkpoints/";
const FACTORY_FLEET_CHECKIN_SUFFIX = "/checkin";
const FACTORY_FLEET_LEASE_HEARTBEAT_SUFFIX = "/lease-heartbeat";
const FACTORY_FLEET_LEASES_ACQUIRE_SUFFIX = "/leases/acquire";
const FACTORY_FLEET_LEASES_RELEASE_SUFFIX = "/leases/release";
const FACTORY_FLEET_SLOTS_REQUEST_SUFFIX = "/slots/request";
const FACTORY_FLEET_WIPE_CONFIRM_SUFFIX = "/wipe-confirm";
const FACTORY_FLEET_BUNDLE_SUFFIX = "/bundle";

const C1_FLEET_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const extractFactoryFleetSegment = (
  request: HttpServerRequest.HttpServerRequest,
  prefix: string,
  suffix: string,
): string | null => {
  const url = requestUrl(request);
  if (Option.isNone(url)) return null;
  const { pathname } = url.value;
  if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) {
    return null;
  }
  const encodedId = pathname.slice(prefix.length, -suffix.length);
  if (encodedId.length === 0 || encodedId.includes("/")) return null;
  try {
    const decoded = decodeURIComponent(encodedId).trim();
    return decoded.length > 0 && !decoded.includes("/") && decoded !== ".." && decoded !== "."
      ? decoded
      : null;
  } catch {
    return null;
  }
};

const respondC1WorkerHttp = (result: C1Gateways.C1WorkerHttpResult) => {
  switch (result._tag) {
    case "Json":
      return HttpServerResponse.jsonUnsafe(result.body, {
        status: result.status,
        headers: C1_FLEET_HEADERS,
      });
    case "Bytes":
      return HttpServerResponse.uint8Array(result.bytes, {
        status: result.status,
        contentType: result.mimeType,
        headers: C1_FLEET_HEADERS,
      });
    case "Error":
      return HttpServerResponse.jsonUnsafe(
        { error: result.code, message: result.message },
        { status: result.status, headers: C1_FLEET_HEADERS },
      );
  }
};

const headerValue = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
  name: string,
): string | null => {
  const value = headers[name];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
};

const layerFactoryFleetWorkerCheckInRoute = HttpRouter.add(
  "POST",
  `${FACTORY_FLEET_WORKERS_PREFIX}:workerId${FACTORY_FLEET_CHECKIN_SUFFIX}`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawWorkerId = extractFactoryFleetSegment(
      request,
      FACTORY_FLEET_WORKERS_PREFIX,
      FACTORY_FLEET_CHECKIN_SUFFIX,
    );
    if (rawWorkerId === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_worker_id", message: "Bad Request" },
        { status: 400, headers: C1_FLEET_HEADERS },
      );
    }
    // S1-08: Verify worker credential token via WorkerRegistryPort BEFORE reading/buffering request body.
    const workerId = WorkerId.make(rawWorkerId);
    const authFailure = yield* verifyWorkerCredentialBeforeBody(workerId, request.headers, {
      requiredKind: "enrollment",
    });
    if (authFailure !== null) {
      return authFailure;
    }
    if (isContentLengthOverLimit(request, FACTORY_JSON_MAX_BODY_BYTES)) {
      return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
    }
    const parsedBody = yield* request.json.pipe(
      Effect.map((body) => ({ ok: true as const, body })),
      Effect.catch((error) =>
        Effect.succeed({ ok: false as const, tooLarge: isHttpBodyTooLargeError(error) }),
      ),
    );
    if (!parsedBody.ok) {
      if (parsedBody.tooLarge) {
        return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
      }
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_json", message: "Request body must be valid JSON." },
        { status: 400, headers: C1_FLEET_HEADERS },
      );
    }
    const gateway = yield* C1Gateways.C1WorkerHttpGateway;
    const result = yield* gateway.workerCheckIn({
      workerId,
      authorizationHeader: headerValue(request.headers, "authorization"),
      body: parsedBody.body,
    });
    return respondC1WorkerHttp(result);
  }).pipe(withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES)),
);

const layerFactoryFleetWorkerLeaseHeartbeatRoute = HttpRouter.add(
  "POST",
  `${FACTORY_FLEET_WORKERS_PREFIX}:workerId${FACTORY_FLEET_LEASE_HEARTBEAT_SUFFIX}`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawWorkerId = extractFactoryFleetSegment(
      request,
      FACTORY_FLEET_WORKERS_PREFIX,
      FACTORY_FLEET_LEASE_HEARTBEAT_SUFFIX,
    );
    if (rawWorkerId === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_worker_id", message: "Bad Request" },
        { status: 400, headers: C1_FLEET_HEADERS },
      );
    }
    // S1-08: Verify worker credential token via WorkerRegistryPort BEFORE reading/buffering request body.
    const workerId = WorkerId.make(rawWorkerId);
    const authFailure = yield* verifyWorkerCredentialBeforeBody(workerId, request.headers);
    if (authFailure !== null) {
      return authFailure;
    }
    if (isContentLengthOverLimit(request, FACTORY_JSON_MAX_BODY_BYTES)) {
      return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
    }
    const parsedBody = yield* request.json.pipe(
      Effect.map((body) => ({ ok: true as const, body })),
      Effect.catch((error) =>
        Effect.succeed({ ok: false as const, tooLarge: isHttpBodyTooLargeError(error) }),
      ),
    );
    if (!parsedBody.ok) {
      if (parsedBody.tooLarge) {
        return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
      }
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_json", message: "Request body must be valid JSON." },
        { status: 400, headers: C1_FLEET_HEADERS },
      );
    }
    const gateway = yield* C1Gateways.C1WorkerHttpGateway;
    const result = yield* gateway.workerLeaseHeartbeat({
      workerId,
      authorizationHeader: headerValue(request.headers, "authorization"),
      body: parsedBody.body,
    });
    return respondC1WorkerHttp(result);
  }).pipe(withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES)),
);

const layerFactoryFleetGetCheckpointBundleRoute = HttpRouter.add(
  "GET",
  `${FACTORY_FLEET_CHECKPOINTS_PREFIX}:checkpointId${FACTORY_FLEET_BUNDLE_SUFFIX}`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawCheckpointId = extractFactoryFleetSegment(
      request,
      FACTORY_FLEET_CHECKPOINTS_PREFIX,
      FACTORY_FLEET_BUNDLE_SUFFIX,
    );
    if (rawCheckpointId === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_checkpoint_id", message: "Bad Request" },
        { status: 400, headers: C1_FLEET_HEADERS },
      );
    }
    if (!hasBearerAuthorizationHeader(request.headers)) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "unauthorized",
          message: "Missing or invalid worker Bearer authorization header.",
        },
        { status: 401, headers: C1_FLEET_HEADERS },
      );
    }
    const gateway = yield* C1Gateways.C1WorkerHttpGateway;
    const result = yield* gateway.getCheckpointBundle({
      checkpointId: FactoryCheckpointId.make(rawCheckpointId),
      authorizationHeader: headerValue(request.headers, "authorization"),
      workerIdHeader: headerValue(request.headers, "x-factory-worker-id"),
      leaseTokenHeader: headerValue(request.headers, "x-factory-lease-token"),
    });
    return respondC1WorkerHttp(result);
  }).pipe(withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES)),
);

const layerFactoryFleetPutCheckpointBundleRoute = HttpRouter.add(
  "PUT",
  `${FACTORY_FLEET_CHECKPOINTS_PREFIX}:checkpointId${FACTORY_FLEET_BUNDLE_SUFFIX}`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawCheckpointId = extractFactoryFleetSegment(
      request,
      FACTORY_FLEET_CHECKPOINTS_PREFIX,
      FACTORY_FLEET_BUNDLE_SUFFIX,
    );
    if (rawCheckpointId === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_checkpoint_id", message: "Bad Request" },
        { status: 400, headers: C1_FLEET_HEADERS },
      );
    }
    // S1-08: Verify worker-id header AND worker credential token via WorkerRegistryPort BEFORE
    // reading/buffering up to 32 MiB of checkpoint bundle bytes.
    const workerIdHeader = headerValue(request.headers, "x-factory-worker-id");
    if (workerIdHeader === null) {
      if (!hasBearerAuthorizationHeader(request.headers)) {
        return HttpServerResponse.jsonUnsafe(
          {
            error: "unauthorized",
            message: "Missing or invalid worker Bearer authorization header.",
          },
          { status: 401, headers: C1_FLEET_HEADERS },
        );
      }
      return HttpServerResponse.jsonUnsafe(
        { error: "missing_worker_id", message: "Missing x-factory-worker-id header." },
        { status: 401, headers: C1_FLEET_HEADERS },
      );
    }
    const authFailure = yield* verifyWorkerCredentialBeforeBody(
      WorkerId.make(workerIdHeader),
      request.headers,
    );
    if (authFailure !== null) {
      return authFailure;
    }
    if (isContentLengthOverLimit(request, FACTORY_CHECKPOINT_MAX_BODY_BYTES)) {
      return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
    }
    const parsedBody = yield* request.arrayBuffer.pipe(
      Effect.map((buf) => ({ ok: true as const, bytes: new Uint8Array(buf) })),
      Effect.catch((error) =>
        Effect.succeed({ ok: false as const, tooLarge: isHttpBodyTooLargeError(error) }),
      ),
    );
    if (!parsedBody.ok) {
      if (parsedBody.tooLarge) {
        return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
      }
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_body", message: "Failed to read checkpoint bundle bytes." },
        { status: 400, headers: C1_FLEET_HEADERS },
      );
    }
    const gateway = yield* C1Gateways.C1WorkerHttpGateway;
    const result = yield* gateway.putCheckpointBundle({
      checkpointId: FactoryCheckpointId.make(rawCheckpointId),
      authorizationHeader: headerValue(request.headers, "authorization"),
      workerIdHeader,
      leaseFenceHeader: headerValue(request.headers, "x-factory-lease-fence"),
      body: parsedBody.bytes,
    });
    return respondC1WorkerHttp(result);
  }).pipe(withFactoryMaxBodySize(FACTORY_CHECKPOINT_MAX_BODY_BYTES)),
);

const makeFactoryFleetWorkerJsonRoute = (
  suffix: string,
  invoke: (
    gateway: C1Gateways.C1WorkerHttpGateway["Service"],
    input: {
      readonly workerId: WorkerId;
      readonly authorizationHeader: string | null;
      readonly body: unknown;
    },
  ) => Effect.Effect<C1Gateways.C1WorkerHttpResult>,
  authOptions?: {
    readonly requiredKind?: "enrollment" | "short_lived";
    readonly allowRevoked?: boolean;
  },
) =>
  HttpRouter.add(
    "POST",
    `${FACTORY_FLEET_WORKERS_PREFIX}:workerId${suffix}`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rawWorkerId = extractFactoryFleetSegment(request, FACTORY_FLEET_WORKERS_PREFIX, suffix);
      if (rawWorkerId === null) {
        return HttpServerResponse.jsonUnsafe(
          { error: "invalid_worker_id", message: "Bad Request" },
          { status: 400, headers: C1_FLEET_HEADERS },
        );
      }
      // S1-08 / R2-S2-01: Verify worker credential token BEFORE reading/buffering request body.
      const workerId = WorkerId.make(rawWorkerId);
      const authFailure = yield* verifyWorkerCredentialBeforeBody(
        workerId,
        request.headers,
        authOptions,
      );
      if (authFailure !== null) {
        return authFailure;
      }
      if (isContentLengthOverLimit(request, FACTORY_JSON_MAX_BODY_BYTES)) {
        return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
      }
      const parsedBody = yield* request.json.pipe(
        Effect.map((body) => ({ ok: true as const, body })),
        Effect.catch((error) =>
          Effect.succeed({ ok: false as const, tooLarge: isHttpBodyTooLargeError(error) }),
        ),
      );
      if (!parsedBody.ok) {
        if (parsedBody.tooLarge) {
          return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
        }
        return HttpServerResponse.jsonUnsafe(
          { error: "invalid_json", message: "Request body must be valid JSON." },
          { status: 400, headers: C1_FLEET_HEADERS },
        );
      }
      const gateway = yield* C1Gateways.C1WorkerHttpGateway;
      const result = yield* invoke(gateway, {
        workerId,
        authorizationHeader: headerValue(request.headers, "authorization"),
        body: parsedBody.body,
      });
      return respondC1WorkerHttp(result);
    }).pipe(withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES)),
  );

const layerFactoryFleetWorkerAcquireLeaseRoute = makeFactoryFleetWorkerJsonRoute(
  FACTORY_FLEET_LEASES_ACQUIRE_SUFFIX,
  (gateway, input) => gateway.handleAcquireLease(input),
);

const layerFactoryFleetWorkerReleaseLeaseRoute = makeFactoryFleetWorkerJsonRoute(
  FACTORY_FLEET_LEASES_RELEASE_SUFFIX,
  (gateway, input) => gateway.handleReleaseLease(input),
);

const layerFactoryFleetWorkerRequestSlotRoute = makeFactoryFleetWorkerJsonRoute(
  FACTORY_FLEET_SLOTS_REQUEST_SUFFIX,
  (gateway, input) => gateway.handleRequestSlot(input),
);

const layerFactoryFleetWorkerConfirmWipeRoute = makeFactoryFleetWorkerJsonRoute(
  FACTORY_FLEET_WIPE_CONFIRM_SUFFIX,
  (gateway, input) => gateway.handleConfirmWipe(input),
  { requiredKind: "enrollment", allowRevoked: true },
);

export const layerFactoryC1FleetRoutes = Layer.mergeAll(
  layerFactoryFleetWorkerCheckInRoute,
  layerFactoryFleetWorkerLeaseHeartbeatRoute,
  layerFactoryFleetWorkerAcquireLeaseRoute,
  layerFactoryFleetWorkerReleaseLeaseRoute,
  layerFactoryFleetWorkerRequestSlotRoute,
  layerFactoryFleetWorkerConfirmWipeRoute,
  layerFactoryFleetGetCheckpointBundleRoute,
  layerFactoryFleetPutCheckpointBundleRoute,
);

const FACTORY_INTAKE_WEBHOOKS_PREFIX = "/api/factory/intake/webhooks/";

const C2_WEBHOOK_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const extractFactoryIntakeWebhookParams = (
  request: HttpServerRequest.HttpServerRequest,
): { readonly pluginName: string; readonly projectId: string } | null => {
  const url = requestUrl(request);
  if (Option.isNone(url)) return null;
  const { pathname } = url.value;
  if (!pathname.startsWith(FACTORY_INTAKE_WEBHOOKS_PREFIX)) return null;
  const remainder = pathname.slice(FACTORY_INTAKE_WEBHOOKS_PREFIX.length);
  const parts = remainder.split("/");
  if (parts.length !== 2) return null;
  const [rawPluginName, rawProjectId] = parts;
  if (
    rawPluginName === undefined ||
    rawProjectId === undefined ||
    rawPluginName.length === 0 ||
    rawProjectId.length === 0
  ) {
    return null;
  }
  try {
    const pluginName = decodeURIComponent(rawPluginName).trim();
    const projectId = decodeURIComponent(rawProjectId).trim();
    const isSafeSegment = (segment: string) =>
      segment.length > 0 && !segment.includes("/") && segment !== ".." && segment !== ".";
    if (!isSafeSegment(pluginName) || !isSafeSegment(projectId)) return null;
    return { pluginName, projectId };
  } catch {
    return null;
  }
};

const respondC2WebhookHttp = (result: C2Gateways.C2WebhookHttpResult) => {
  switch (result._tag) {
    case "Json":
      return HttpServerResponse.jsonUnsafe(result.body, {
        status: result.status,
        headers: C2_WEBHOOK_HEADERS,
      });
    case "Error":
      return HttpServerResponse.jsonUnsafe(
        { error: result.code, message: result.message },
        { status: result.status, headers: C2_WEBHOOK_HEADERS },
      );
  }
};

const layerFactoryIntakeWebhookRoute = HttpRouter.add(
  "POST",
  `${FACTORY_INTAKE_WEBHOOKS_PREFIX}:pluginName/:projectId`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = extractFactoryIntakeWebhookParams(request);
    if (params === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_webhook_route", message: "Bad Request" },
        { status: 400, headers: C2_WEBHOOK_HEADERS },
      );
    }
    // S1-08: Verify webhook signature header BEFORE reading/buffering raw body bytes.
    if (!hasWebhookSignatureHeader(request.headers)) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_signature", message: "Missing required webhook signature header." },
        { status: 401, headers: C2_WEBHOOK_HEADERS },
      );
    }
    if (isContentLengthOverLimit(request, FACTORY_WEBHOOK_MAX_BODY_BYTES)) {
      return payloadTooLargeJsonResponse(C2_WEBHOOK_HEADERS);
    }
    // Pass raw body bytes straight to `C2WebhookGateway` before any JSON parsing or DB writes.
    const rawBodyResult = yield* request.arrayBuffer.pipe(
      Effect.map((buf) => ({ ok: true as const, bytes: new Uint8Array(buf) })),
      Effect.catch((error) =>
        Effect.succeed({ ok: false as const, tooLarge: isHttpBodyTooLargeError(error) }),
      ),
    );
    if (!rawBodyResult.ok) {
      if (rawBodyResult.tooLarge) {
        return payloadTooLargeJsonResponse(C2_WEBHOOK_HEADERS);
      }
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_body", message: "Failed to read webhook body bytes." },
        { status: 400, headers: C2_WEBHOOK_HEADERS },
      );
    }
    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      headers[key] = typeof value === "string" ? value : undefined;
    }
    const gateway = yield* C2Gateways.C2WebhookGateway;
    const receivedAtMs = yield* Clock.currentTimeMillis;
    const result = yield* gateway.handleWebhook({
      pluginName: params.pluginName,
      projectId: ProjectId.make(params.projectId),
      headers,
      rawBody: rawBodyResult.bytes,
      receivedAtMs,
    });
    return respondC2WebhookHttp(result);
  }).pipe(withFactoryMaxBodySize(FACTORY_WEBHOOK_MAX_BODY_BYTES)),
);

export const layerFactoryC2WebhookRoutes = layerFactoryIntakeWebhookRoute;

const FACTORY_AUTHORING_WORKFLOWS_PREFIX = "/api/factory/authoring/workflows/";
const FACTORY_AUTHORING_EXPORT_SUFFIX = "/export";

const D_AUTHORING_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const extractFactoryAuthoringExportParams = (
  request: HttpServerRequest.HttpServerRequest,
): {
  readonly workflowId: string;
  readonly version: number;
  readonly projectId: string | null;
  readonly format: WorkflowExportFormat;
} | null => {
  const url = requestUrl(request);
  if (Option.isNone(url)) return null;
  const { pathname, searchParams } = url.value;
  if (
    !pathname.startsWith(FACTORY_AUTHORING_WORKFLOWS_PREFIX) ||
    !pathname.endsWith(FACTORY_AUTHORING_EXPORT_SUFFIX)
  ) {
    return null;
  }
  const remainder = pathname.slice(
    FACTORY_AUTHORING_WORKFLOWS_PREFIX.length,
    -FACTORY_AUTHORING_EXPORT_SUFFIX.length,
  );
  // Expected: <workflowId>/versions/<version>
  const parts = remainder.split("/");
  if (parts.length !== 3 || parts[1] !== "versions") return null;
  const [rawWorkflowId, , rawVersion] = parts;
  if (
    rawWorkflowId === undefined ||
    rawVersion === undefined ||
    rawWorkflowId.length === 0 ||
    !/^[1-9]\d*$/.test(rawVersion)
  ) {
    return null;
  }
  try {
    const workflowId = decodeURIComponent(rawWorkflowId).trim();
    if (
      workflowId.length === 0 ||
      workflowId.includes("/") ||
      workflowId === "." ||
      workflowId === ".."
    ) {
      return null;
    }
    const version = Number.parseInt(rawVersion, 10);
    if (!Number.isSafeInteger(version) || version < 1) return null;
    const rawFormat = searchParams.get("format")?.trim().toLowerCase() ?? "json";
    if (rawFormat !== "json" && rawFormat !== "yaml") return null;
    const rawProjectId = searchParams.get("projectId")?.trim() ?? "";
    const projectId = rawProjectId.length > 0 ? rawProjectId : null;
    return { workflowId, version, projectId, format: rawFormat };
  } catch {
    return null;
  }
};

const respondDAuthoringHttp = (result: DGateways.DHttpExportResult) => {
  switch (result._tag) {
    case "Ok":
      return HttpServerResponse.text(result.content, {
        status: 200,
        contentType: result.contentType,
        headers: {
          ...D_AUTHORING_HEADERS,
          "Content-Disposition": downloadContentDisposition(result.filename),
          "X-Factory-Workflow-Sha256": result.canonicalSha256,
        },
      });
    case "Error":
      return HttpServerResponse.jsonUnsafe(
        { error: result.code, message: result.message },
        { status: result.status, headers: D_AUTHORING_HEADERS },
      );
  }
};

const layerFactoryAuthoringExportRoute = HttpRouter.add(
  "GET",
  `${FACTORY_AUTHORING_WORKFLOWS_PREFIX}:workflowId/versions/:version${FACTORY_AUTHORING_EXPORT_SUFFIX}`,
  Effect.gen(function* () {
    const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = extractFactoryAuthoringExportParams(request);
    if (params === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_export_request", message: "Bad Request" },
        { status: 400, headers: D_AUTHORING_HEADERS },
      );
    }
    const gateway = yield* DGateways.DHttpGateway;
    const result = yield* gateway.exportWorkflowVersion({
      workflowId: WorkflowDefId.make(params.workflowId),
      version: params.version,
      projectId: params.projectId !== null ? ProjectId.make(params.projectId) : null,
      format: params.format,
      session,
    });
    return respondDAuthoringHttp(result);
  }).pipe(
    withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES),
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);

export const layerFactoryDAuthoringRoutes = layerFactoryAuthoringExportRoute;

const FACTORY_OPS_AUDIT_EXPORT_PATH = "/api/factory/ops/audit/export";
const FACTORY_OPS_HEALTH_RECOVERY_PATH = "/api/factory/ops/health/recovery";

const E_OPS_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const isAuditEventCategory = Schema.is(AuditEventCategory);

const parseOptionalNonNegativeInt = (raw: string | null): number | null | undefined => {
  if (raw === null || raw.trim().length === 0) return null;
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
};

const extractFactoryOpsAuditExportParams = (
  request: HttpServerRequest.HttpServerRequest,
): {
  readonly projectId: ProjectId | null;
  readonly category: AuditEventCategory | null;
  readonly sinceMs: number | null;
  readonly untilMs: number | null;
  readonly format: AuditExportFormat;
} | null => {
  const url = requestUrl(request);
  if (Option.isNone(url)) return null;
  const { searchParams } = url.value;
  const rawFormat = searchParams.get("format")?.trim().toLowerCase() ?? "json";
  if (rawFormat !== "json" && rawFormat !== "ndjson") return null;
  const rawProjectId = searchParams.get("projectId")?.trim() ?? "";
  const projectId = rawProjectId.length > 0 ? ProjectId.make(rawProjectId) : null;
  const rawCategory = searchParams.get("category")?.trim() ?? "";
  let category: AuditEventCategory | null = null;
  if (rawCategory.length > 0) {
    if (!isAuditEventCategory(rawCategory)) return null;
    category = rawCategory;
  }
  const sinceMs = parseOptionalNonNegativeInt(searchParams.get("sinceMs"));
  const untilMs = parseOptionalNonNegativeInt(searchParams.get("untilMs"));
  if (sinceMs === undefined || untilMs === undefined) return null;
  return { projectId, category, sinceMs, untilMs, format: rawFormat };
};

const respondEAuditExportHttp = (result: EGateways.EHttpAuditExportResult) => {
  switch (result._tag) {
    case "Ok":
      return HttpServerResponse.text(result.content, {
        status: 200,
        contentType: result.contentType,
        headers: {
          ...E_OPS_HEADERS,
          "Content-Disposition": downloadContentDisposition(result.filename),
          "X-Factory-Audit-Sha256": result.digestSha256,
          "X-Factory-Audit-Chain-Valid": String(result.chainValid),
        },
      });
    case "Error":
      return HttpServerResponse.jsonUnsafe(
        { error: result.code, message: result.message },
        { status: result.status, headers: E_OPS_HEADERS },
      );
  }
};

const layerFactoryOpsAuditExportRoute = HttpRouter.add(
  "GET",
  FACTORY_OPS_AUDIT_EXPORT_PATH,
  Effect.gen(function* () {
    const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = extractFactoryOpsAuditExportParams(request);
    if (params === null) {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_audit_export_request", message: "Bad Request" },
        { status: 400, headers: E_OPS_HEADERS },
      );
    }
    const gateway = yield* EGateways.EHttpGateway;
    const result = yield* gateway.exportAuditLog({
      ...params,
      session,
    });
    return respondEAuditExportHttp(result);
  }).pipe(
    withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES),
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);

const layerFactoryOpsRecoveryHealthRoute = HttpRouter.add(
  "GET",
  FACTORY_OPS_HEALTH_RECOVERY_PATH,
  Effect.gen(function* () {
    const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const gateway = yield* EGateways.EHttpGateway;
    const result = yield* gateway.getRecoveryHealth({ session });
    switch (result._tag) {
      case "Ok":
        return HttpServerResponse.jsonUnsafe(
          { recovery: result.recovery },
          {
            status: result.recovery.mode === "read_only_recovery" ? 503 : 200,
            headers: E_OPS_HEADERS,
          },
        );
      case "Error":
        return HttpServerResponse.jsonUnsafe(
          { error: result.code, message: result.message },
          { status: result.status, headers: E_OPS_HEADERS },
        );
    }
  }).pipe(
    withFactoryMaxBodySize(FACTORY_JSON_MAX_BODY_BYTES),
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  ),
);

export const layerFactoryEOpsRoutes = Layer.mergeAll(
  layerFactoryOpsAuditExportRoute,
  layerFactoryOpsRecoveryHealthRoute,
);

const LIVE_VIEWING_HTTP_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const distributedWorkerRoute = (operation: WorkerJobOperation) => {
  // A 16k review can occupy 96k after JSON escaping.
  const maxBytes = operation === "finish" ? 2 * 1024 * 1024 : FACTORY_JSON_MAX_BODY_BYTES;
  const prefix = "/api/factory/workers/";
  const suffix = `/jobs/${operation}` as const;
  return HttpRouter.add(
    "POST",
    `${prefix}:workerId${suffix}`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const id = extractFactoryFleetSegment(request, prefix, suffix);
      if (!id) return HttpServerResponse.empty({ status: 400 });
      if (isContentLengthOverLimit(request, maxBytes))
        return payloadTooLargeJsonResponse(C1_FLEET_HEADERS);
      return yield* handleWorkerJob(request, WorkerId.make(id), operation);
    }).pipe(withFactoryMaxBodySize(maxBytes)),
  );
};
const workerInstallPrefix = "/api/factory/worker/";
const layerWorkerInstallRoute = HttpRouter.add(
  "GET",
  `${workerInstallPrefix}:file`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const name = (request.url.split("?", 1)[0] ?? "").slice(workerInstallPrefix.length);
    if (!isWorkerInstallFile(name)) return HttpServerResponse.empty({ status: 404 });
    return yield* handleWorkerInstallFile(name);
  }),
);
export const layerFactoryDistributedWorkerRoutes = Layer.mergeAll(
  layerWorkerInstallRoute,
  distributedWorkerRoute("setup"),
  distributedWorkerRoute("manifest"),
  distributedWorkerRoute("script"),
  distributedWorkerRoute("pull"),
  distributedWorkerRoute("renew"),
  distributedWorkerRoute("finish"),
  distributedWorkerRoute("snapshot"),
  distributedWorkerRoute("abandon"),
);

const memberRoute = (
  path: `/api/factory/${string}`,
  handle:
    | typeof handleRemoteChecks
    | typeof handleMemberIdentity
    | typeof handleTeam
    | typeof handleCollaboration
    | typeof handleMemberSettings
    | Effect.Success<ReturnType<typeof makeBackupHandler>>
    | ReturnType<typeof handleComputerSetup>
    | ReturnType<typeof handleTeamRequests>
    | typeof handleProjectInvitations,
  maxBytes = FACTORY_JSON_MAX_BODY_BYTES,
) =>
  HttpRouter.add(
    "POST",
    path,
    Effect.gen(function* () {
      const session = yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (
        session.subject === EnvironmentAuth.MCP_CLIENT_SUBJECT ||
        !session.scopes.includes(AuthOrchestrationReadScope)
      )
        return HttpServerResponse.empty({ status: 403 });
      if (
        request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
      )
        return HttpServerResponse.empty({ status: 415 });
      if (isContentLengthOverLimit(request, maxBytes))
        return payloadTooLargeJsonResponse(LIVE_VIEWING_HTTP_HEADERS);
      const bytes = yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => null));
      if (!bytes || bytes.byteLength > maxBytes)
        return payloadTooLargeJsonResponse(LIVE_VIEWING_HTTP_HEADERS);
      const response = yield* handle(request, session);
      return HttpServerResponse.setHeader(response, "cache-control", "no-store");
    }).pipe(
      withFactoryMaxBodySize(maxBytes),
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  );
export const layerBackupRoute = Layer.unwrap(
  makeBackupHandler().pipe(Effect.map((handle) => memberRoute("/api/factory/backup", handle))),
);
export const layerComputerSetupRoute = Layer.unwrap(
  makeComputerSetup().pipe(
    Effect.map((run) => memberRoute("/api/factory/computer-setup", handleComputerSetup(run))),
  ),
);
export const layerTeamRequestsRoute = Layer.unwrap(
  TeamRequests.pipe(
    Effect.map((service) =>
      memberRoute("/api/factory/team-requests", handleTeamRequests(service), 2 * 1024 * 1024),
    ),
  ),
);
const recoveryBody = Schema.decodeUnknownOption(
  Schema.Struct({
    action: Schema.Literals(["preview", "confirm"]),
    credential: Schema.String,
  }),
);
export const layerOwnerRecovery = HttpRouter.add(
  "POST",
  OWNER_RECOVERY_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const client = deriveAuthClientMetadata({ request });
    if (
      request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      (!ManagedLimits.allowsRemoteClients(yield* ManagedPolicy.ManagedPolicy) &&
        !isLocalSocketRequest(request))
    )
      return yield* Effect.fail("unavailable");
    if (
      !EnvironmentAuth.isBrowserOriginAllowed(
        request,
        EnvironmentAuth.browserOrigins(yield* ServerConfig.ServerConfig),
      )
    )
      return yield* Effect.fail("unavailable");
    const decoded = recoveryBody(yield* request.json);
    if (Option.isNone(decoded)) return yield* Effect.fail("unavailable");
    const body = decoded.value;
    const sessions = yield* SessionStore;
    const current = EnvironmentAuth.selectRequestCredential(
      request,
      sessions.cookieName,
      sessions.legacyCookieName,
    );
    const previous =
      current && EnvironmentAuth.isBrowserCookieCredential(current.source)
        ? yield* sessions
            .verify(current.token)
            .pipe(Effect.catchIf(isSessionCredentialInvalidError, () => Effect.void))
        : undefined;
    const browser = previous?.method === "browser-session-cookie" ? previous : undefined;
    if (body.action === "preview")
      return HttpServerResponse.jsonUnsafe({
        displayName: yield* previewRecovery(body.credential, browser),
      });
    const issued = yield* recoverOwner(body.credential, client, browser);
    yield* appendSessionCookie(request, sessions.cookieName, issued.token, issued.expiresAt);
    return HttpServerResponse.jsonUnsafe({ recovered: true });
  }).pipe(
    withFactoryMaxBodySize(2048),
    Effect.withTracerEnabled(false),
    Effect.catchIf(
      (error) => error === "different-principal",
      () => Effect.succeed(HttpServerResponse.empty({ status: 409 })),
    ),
    Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 403 })),
    Effect.map((response) => HttpServerResponse.setHeader(response, "cache-control", "no-store")),
  ),
);

export const layerFactoryMemberRoutes = Layer.mergeAll(
  memberRoute("/api/factory/team", handleTeam),
  memberRoute("/api/factory/identity", handleMemberIdentity),
  memberRoute("/api/factory/remote-checks", handleRemoteChecks),
  memberRoute("/api/factory/invitations", handleProjectInvitations),
  memberRoute("/api/factory/member-settings", handleMemberSettings),
  memberRoute("/api/factory/collaboration", handleCollaboration),
).pipe(Layer.provide(presenceLayer));

const handleFactoryLiveViewingHttpRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const method = request.method.toUpperCase();
  // The live-view gateway rechecks ownership and requires operate scope for RTC publishing.
  const viewerOperation =
    method === "POST" &&
    /^\/api\/factory\/live-viewing\/sessions\/[a-zA-Z0-9_:-]+\/(?:leave|rtc)$/.test(request.url);
  const requiredScope =
    method === "GET" || method === "HEAD" || viewerOperation
      ? AuthOrchestrationReadScope
      : AuthOrchestrationOperateScope;
  const session = yield* authenticateRawRouteWithScope(requiredScope);
  // R7: Dedicated 2 MiB body cap for POST /api/factory/live-viewing/sessions/:id/frames while
  // preserving the 64 KiB cap for all other live-viewing JSON routes.
  const maxBodyBytes = isLiveViewingFramePushRequest(request)
    ? FACTORY_LIVE_VIEWING_FRAME_MAX_BODY_BYTES
    : FACTORY_JSON_MAX_BODY_BYTES;
  if (isContentLengthOverLimit(request, maxBodyBytes)) {
    return payloadTooLargeJsonResponse(LIVE_VIEWING_HTTP_HEADERS);
  }
  const runWithBodyCap = Effect.gen(function* () {
    if (method !== "GET" && method !== "HEAD") {
      const bodyCheck = yield* request.arrayBuffer.pipe(
        Effect.as({ ok: true as const }),
        Effect.catch((error) =>
          Effect.succeed({ ok: false as const, tooLarge: isHttpBodyTooLargeError(error) }),
        ),
      );
      if (!bodyCheck.ok && bodyCheck.tooLarge) {
        return payloadTooLargeJsonResponse(LIVE_VIEWING_HTTP_HEADERS);
      }
    }
    const gateway = yield* LiveViewingGateways.LiveViewingHttpGateway;
    const maybeResponse = yield* gateway.handleRequest(request, session);
    if (Option.isSome(maybeResponse)) {
      return maybeResponse.value;
    }
    return HttpServerResponse.jsonUnsafe(
      {
        error: "not_found",
        message: `No live viewing route matched ${request.method} ${request.url}.`,
      },
      { status: 404, headers: LIVE_VIEWING_HTTP_HEADERS },
    );
  });
  return yield* runWithBodyCap.pipe(withFactoryMaxBodySize(maxBodyBytes));
}).pipe(
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

const layerFactoryLiveViewingRootRoute = HttpRouter.add(
  "*",
  FACTORY_LIVE_VIEWING_HTTP_PREFIX,
  handleFactoryLiveViewingHttpRequest,
);

const layerFactoryLiveViewingWildcardRoute = HttpRouter.add(
  "*",
  `${FACTORY_LIVE_VIEWING_HTTP_PREFIX}/*`,
  handleFactoryLiveViewingHttpRequest,
);

export const layerFactoryLiveViewingRoutes = Layer.mergeAll(
  layerFactoryLiveViewingRootRoute,
  layerFactoryLiveViewingWildcardRoute,
);

const decodeBuildManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        file: Schema.String,
        css: Schema.optional(Schema.Array(Schema.String)),
        assets: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
);

const loadImmutableBuildAssets = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const staticDir =
    config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
  if (!staticDir) return new Set<string>();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(staticDir, ".vite", "manifest.json")).pipe(
    Effect.flatMap(decodeBuildManifest),
    Effect.map(
      (manifest) =>
        new Set(
          Object.values(manifest).flatMap((entry) => [
            entry.file,
            ...(entry.css ?? []),
            ...(entry.assets ?? []),
          ]),
        ),
    ),
    Effect.orElseSucceed(() => new Set<string>()),
  );
});

const openStaticFile = Effect.fn("openStaticFile")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathInfo = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (pathInfo?.type !== "File") return null;
  const file = yield* fileSystem.open(filePath, { flag: "r" }).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
    }),
  );
  // Electron asar can stat and read files even when opening a handle returns NotFound.
  // Refresh path metadata because the file may have been replaced since the first stat.
  const info = yield* file === null ? fileSystem.stat(filePath) : file.stat;
  return info.type === "File" ? { file, info } : null;
});

const streamStaticFile = (file: FileSystem.File, size: bigint) =>
  Stream.unfold(
    0n,
    Effect.fnUntraced(function* (offset: bigint) {
      if (offset >= size) return;
      const remaining = size - offset;
      const bytes = yield* file.readAlloc(Number(remaining < 65_536n ? remaining : 65_536n));
      if (Option.isNone(bytes)) return;
      return [bytes.value, offset + BigInt(bytes.value.byteLength)] as const;
    }),
  );

// The app can approve agents and start threads in one click, so no other site may frame it.
const SPA_FRAME_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

const handleStaticAndDevRequest = Effect.fn("handleStaticAndDevRequest")(
  function* (
    immutableBuildAssets: ReadonlySet<string>,
    encodedAssets: Map<
      string,
      { readonly etag: string; readonly encodings: ImmutableAsset["encodings"] }
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);

    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const config = yield* ServerConfig.ServerConfig;
    if (config.devUrl && isDevProxiedPath(url.value.pathname)) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    if (config.devUrl && isLoopbackHostname(url.value.hostname)) {
      return HttpServerResponse.redirect(resolveDevRedirectUrl(config.devUrl, url.value), {
        status: 302,
      });
    }

    const staticDir =
      config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
    if (!staticDir && config.devUrl) {
      // `vp run dev --share --built` prints the pairing URL before its first
      // web build lands in apps/web/dist. Reload until it does.
      return HttpServerResponse.text(
        '<!doctype html><meta http-equiv="refresh" content="2"><p>Waiting for the first web build. This page reloads by itself.</p>',
        { status: 503, contentType: "text/html", headers: { "Retry-After": "2" } },
      );
    }
    if (!staticDir) {
      return HttpServerResponse.text(ServerConfig.MISSING_WEB_BUILD_NOTICE, { status: 503 });
    }

    const path = yield* Path.Path;
    const staticRoot = path.resolve(staticDir);
    const staticRequestPath = url.value.pathname === "/" ? "/index.html" : url.value.pathname;
    const rawStaticRelativePath = staticRequestPath.replace(/^[/\\]+/, "");
    const hasRawLeadingParentSegment = rawStaticRelativePath.startsWith("..");
    const staticRelativePath = path.normalize(rawStaticRelativePath).replace(/^[/\\]+/, "");
    const hasPathTraversalSegment = staticRelativePath.startsWith("..");
    if (
      staticRelativePath.length === 0 ||
      hasRawLeadingParentSegment ||
      hasPathTraversalSegment ||
      staticRelativePath.includes("\0")
    ) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const isWithinStaticRoot = (candidate: string) =>
      candidate === staticRoot ||
      candidate.startsWith(staticRoot.endsWith(path.sep) ? staticRoot : `${staticRoot}${path.sep}`);

    let filePath = path.resolve(staticRoot, staticRelativePath);
    if (!isWithinStaticRoot(filePath)) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const ext = path.extname(filePath);
    if (!ext) {
      filePath = path.resolve(filePath, "index.html");
      if (!isWithinStaticRoot(filePath)) {
        return HttpServerResponse.text("Invalid static file path", { status: 400 });
      }
    }

    let opened = yield* openStaticFile(filePath);
    if (!opened) {
      filePath = path.resolve(staticRoot, "index.html");
      opened = yield* openStaticFile(filePath);
      if (!opened) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
    }
    const fileInfo = opened.info;
    const mimeType = Option.getOrElse(
      Mime.getType(filePath),
      () => mediaMimeTypeFromExtension(path.extname(filePath)) ?? "application/octet-stream",
    );
    const isHtml = mimeType === "text/html";

    // A hash-like name is not enough: custom static files can use the same naming pattern.
    const relativePath = path.relative(staticRoot, filePath).replaceAll("\\", "/");
    const immutable =
      !isHtml &&
      /^assets\/.+-[\w-]{8}\.[^/]+$/.test(relativePath) &&
      immutableBuildAssets.has(relativePath);
    const cacheControl = immutable ? "public, max-age=31536000, immutable" : "no-cache";
    const validators = (info: FileSystem.File.Info) => {
      // Deployments can preserve HTML size and mtime while changing its bundle URLs.
      const modifiedAt = isHtml ? undefined : Option.getOrUndefined(info.mtime);
      return modifiedAt
        ? {
            ETag: weakFileEtag(info.size, modifiedAt.getTime()),
            "Last-Modified": modifiedAt.toUTCString(),
          }
        : {};
    };
    const headers: Record<string, string> = {
      "Cache-Control": cacheControl,
      ...(isHtml ? SPA_FRAME_HEADERS : {}),
      ...validators(fileInfo),
    };
    const etag = headers.ETag;
    const lastModified = headers["Last-Modified"];

    // If-None-Match precedes dates and uses weak GET/HEAD comparison even across compression.
    const unchanged = matchesConditionalHeaders({
      ifNoneMatch: request.headers["if-none-match"],
      ifModifiedSince: request.headers["if-modified-since"],
      etag,
      lastModified,
    });
    if (!isHtml && unchanged) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }

    const contentType = isHtml ? "text/html; charset=utf-8" : mimeType;
    // The ETag names the file version, so a replaced file is compressed again. HEAD is left
    // out because its body is never read.
    const cacheEncodings = (
      response: HttpServerResponse.HttpServerResponse,
      version: string | undefined,
      size: number,
      read: ImmutableAsset["read"],
    ) => {
      if (!immutable || version === undefined || request.method === "HEAD") return response;
      let encoded = encodedAssets.get(relativePath);
      if (encoded?.etag !== version) {
        encoded = { etag: version, encodings: new Map() };
        encodedAssets.set(relativePath, encoded);
      }
      immutableAssetBodies.set(response.body, {
        encodings: encoded.encodings,
        size,
        contentType,
        read,
      });
      return response;
    };
    if (opened.file === null && request.method !== "HEAD") {
      const fileSystem = yield* FileSystem.FileSystem;
      // Complete fallback reads before success headers; stream errors arrive too late for a 500.
      const bytes = yield* fileSystem.readFile(filePath);
      const info = yield* fileSystem.stat(filePath);
      const fallbackValidators = validators({ ...info, size: ByteSize.bytes(bytes.byteLength) });
      return cacheEncodings(
        HttpServerResponse.uint8Array(bytes, {
          headers: {
            "Cache-Control": cacheControl,
            ...(isHtml ? SPA_FRAME_HEADERS : {}),
            ...fallbackValidators,
          },
          contentType,
        }),
        fallbackValidators.ETag,
        bytes.byteLength,
        Effect.succeed(bytes),
      );
    }
    // The request scope closes the handle for GET, HEAD, 304, errors, and cancellation.
    // HEAD still passes through compression, which selects headers without reading the stream.
    const stream =
      opened.file === null ? Stream.empty : streamStaticFile(opened.file, fileInfo.size);
    return cacheEncodings(
      HttpServerResponse.stream(stream, {
        headers,
        contentType,
        contentLength: Number(fileInfo.size),
      }),
      etag,
      Number(fileInfo.size),
      Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks))),
    );
  },
  Effect.catchTags({
    PlatformError: () =>
      Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
  }),
);

export const layerStaticAndDevRoute = Layer.unwrap(
  loadImmutableBuildAssets.pipe(
    Effect.map((assets) =>
      HttpRouter.add("GET", "*", handleStaticAndDevRequest(assets, new Map())),
    ),
  ),
);
