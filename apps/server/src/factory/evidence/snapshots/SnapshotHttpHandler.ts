import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { SnapshotId } from "@t3tools/contracts/factorySnapshots";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { B2MediaResult, B2RpcSession } from "../../verification/VerificationGateways.ts";
import { SnapshotStorePort } from "./SnapshotStorePort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";

const INLINE_ALLOWED_MEDIA_MIME_TYPES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/json",
]);

const normalizeMediaMimeType = (mimeType: string): string =>
  mimeType.split(";")[0]?.trim().toLowerCase() ?? "";

/**
 * Shared safe response headers for factory evidence and ambient snapshot media routes (S1-02).
 * Only strictly allowlisted raster images and JSON may render inline; all other types (including
 * HTML DOM snapshots, SVG, XML, text, and binary streams) are forced to download inside a
 * `default-src 'none'; sandbox` CSP to eliminate stored same-origin XSS.
 */
export const factoryMediaResponseHeaders = (
  mimeType: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Record<string, string> => {
  const trimmed = mimeType.trim();
  const baseMime = normalizeMediaMimeType(trimmed);
  const contentType = trimmed.length > 0 ? trimmed : "application/octet-stream";
  const allowInline = INLINE_ALLOWED_MEDIA_MIME_TYPES.has(baseMime);
  return {
    ...extraHeaders,
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": contentType,
    ...(allowInline
      ? {}
      : {
          "Content-Disposition": "attachment",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        }),
  };
};

const SNAPSHOT_MEDIA_HEADERS = {
  "X-Factory-Evidence-Store": "ambient",
  "Cache-Control": "private, no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
} as const;

export interface SnapshotHttpResponse {
  readonly status: 200 | 403 | 404;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | string;
}

/**
 * B2-1: ambient snapshot media handler implementing the snapshot half of Wave 0 `B2MediaGateway`.
 * Always marks responses with `X-Factory-Evidence-Store: ambient` and requires read scope.
 */
export class SnapshotHttpHandler extends Context.Service<
  SnapshotHttpHandler,
  {
    readonly readAmbientSnapshot: (
      snapshotId: SnapshotId,
      session: B2RpcSession,
    ) => Effect.Effect<B2MediaResult>;
    readonly handleHttpRequest: (
      snapshotId: SnapshotId,
      session: B2RpcSession,
    ) => Effect.Effect<SnapshotHttpResponse>;
  }
>()("t3/factory/evidence/snapshots/SnapshotHttpHandler") {}

const make = Effect.gen(function* () {
  const store = yield* SnapshotStorePort;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  const readAmbientSnapshot: SnapshotHttpHandler["Service"]["readAmbientSnapshot"] = Effect.fn(
    "SnapshotHttpHandler.readAmbientSnapshot",
  )(function* (snapshotId, session) {
    if (!session.scopes.includes(AuthOrchestrationReadScope)) {
      return {
        _tag: "Forbidden",
        message: "Authenticated session lacks orchestration read scope.",
      } as const;
    }

    const projectRoles = yield* resolveProjectRoles();
    let actorId: Parameters<ProjectRolePort["Service"]["canAccessProject"]>[0]["actorId"] | null =
      null;
    if (Option.isSome(projectRoles)) {
      const principalOpt = yield* projectRoles.value
        .resolveActor(session)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(principalOpt)) {
        return {
          _tag: "Forbidden",
          message: "Authenticated session is not mapped to a registered project principal.",
        } as const;
      }
      actorId = principalOpt.value.actorId;
    }

    const loaded = yield* store.readBytes(snapshotId).pipe(
      Effect.map((value) => ({ _tag: "Loaded" as const, ...value })),
      Effect.catchTags({
        SnapshotStoreError: () =>
          Effect.succeed({
            _tag: "NotFound" as const,
            message: "Snapshot unavailable or expired.",
          }),
      }),
    );
    if (loaded._tag === "NotFound") {
      return loaded;
    }

    if (Option.isSome(projectRoles) && actorId !== null) {
      const allowed = yield* projectRoles.value
        .canAccessProject({
          actorId,
          projectId: loaded.snapshot.projectId,
          action: "read_snapshot",
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (!allowed) {
        return {
          _tag: "Forbidden",
          message: "Snapshot access denied.",
        } as const;
      }
    }

    return {
      _tag: "Ok",
      bytes: loaded.bytes,
      mimeType: loaded.snapshot.mimeType,
    } as const;
  });

  const handleHttpRequest: SnapshotHttpHandler["Service"]["handleHttpRequest"] = Effect.fn(
    "SnapshotHttpHandler.handleHttpRequest",
  )(function* (snapshotId, session) {
    const result = yield* readAmbientSnapshot(snapshotId, session);
    switch (result._tag) {
      case "Ok":
        return {
          status: 200,
          headers: factoryMediaResponseHeaders(result.mimeType, {
            "X-Factory-Evidence-Store": "ambient",
          }),
          body: result.bytes,
        };
      case "Forbidden":
        return {
          status: 403,
          headers: {
            ...SNAPSHOT_MEDIA_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
          },
          body: result.message,
        };
      case "NotFound":
        return {
          status: 404,
          headers: {
            ...SNAPSHOT_MEDIA_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
          },
          body: result.message,
        };
    }
  });

  return SnapshotHttpHandler.of({
    readAmbientSnapshot,
    handleHttpRequest,
  });
});

export const layer = Layer.effect(SnapshotHttpHandler, make);
