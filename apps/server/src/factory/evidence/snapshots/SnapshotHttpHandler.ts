import { AuthOrchestrationReadScope, type SnapshotId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { B2MediaResult, B2RpcSession } from "../../b2/ports/B2Gateways.ts";
import { SnapshotStorePort } from "../../b2/ports/SnapshotStorePort.ts";

const SNAPSHOT_MEDIA_HEADERS = {
  "X-Factory-Evidence-Store": "ambient",
  "Cache-Control": "private, no-store",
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

  const readAmbientSnapshot: SnapshotHttpHandler["Service"]["readAmbientSnapshot"] = Effect.fn(
    "SnapshotHttpHandler.readAmbientSnapshot",
  )(function* (snapshotId, session) {
    if (!session.scopes.includes(AuthOrchestrationReadScope)) {
      return {
        _tag: "Forbidden",
        message: "Authenticated session lacks orchestration read scope.",
      } as const;
    }
    return yield* store.readBytes(snapshotId).pipe(
      Effect.map(({ snapshot, bytes }): B2MediaResult => ({
        _tag: "Ok",
        bytes,
        mimeType: snapshot.mimeType,
      })),
      Effect.catchTags({
        SnapshotStoreError: (error): Effect.Effect<B2MediaResult> =>
          Effect.succeed({ _tag: "NotFound", message: error.message }),
      }),
    );
  });

  const handleHttpRequest: SnapshotHttpHandler["Service"]["handleHttpRequest"] = Effect.fn(
    "SnapshotHttpHandler.handleHttpRequest",
  )(function* (snapshotId, session) {
    const result = yield* readAmbientSnapshot(snapshotId, session);
    switch (result._tag) {
      case "Ok":
        return {
          status: 200,
          headers: {
            ...SNAPSHOT_MEDIA_HEADERS,
            "Content-Type": result.mimeType,
          },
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
