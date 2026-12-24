// oxlint-disable-next-line effecttsgo/node-builtin-import -- Private stream names are independent of viewer and project identifiers.
import * as NodeCrypto from "node:crypto";
import type {
  LiveViewingSessionId,
  LiveViewingSessionView,
} from "@t3tools/contracts/factoryLiveViewing";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { LiveViewingRpcSession } from "../ports/LiveViewingGateways.ts";

export type SfuConfig = { origin: string; token: string };
export function sfuConfig(env: NodeJS.ProcessEnv): SfuConfig | undefined {
  const url = URL.parse(env.FACTORY_LIVE_SFU_URL?.trim() ?? "");
  const token = env.FACTORY_LIVE_SFU_TOKEN?.trim();
  if (
    !url ||
    !token ||
    !/^[\x21-\x7e]+$/.test(token) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return;
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))
  )
    return;
  return { origin: url.origin, token };
}
type Auth = { readonly actorId: SteeringAuthorId; readonly session: LiveViewingRpcSession };
const roomId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/));
const connection = Schema.String.check(Schema.isUUID(4));
const common = { room: roomId, connection };
const offer = Schema.NonEmptyString.check(Schema.isMaxLength(48000));
const decodeSignal = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ ...common, action: Schema.Literal("publish"), offer, publisherId: connection }),
    Schema.Struct({ ...common, action: Schema.Literal("watch"), offer }),
    Schema.Struct({ ...common, action: Schema.Literal("close") }),
  ]),
  { onExcessProperty: "error" },
);

// No microphone, input channel, additional transceiver or bidirectional media.
export const videoOnly = (sdp: string, direction: "sendonly" | "recvonly") => {
  const lines = sdp.split(/\r?\n/);
  const media = lines.filter((l) => l.startsWith("m="));
  const directions = lines.filter((l) => /^a=(?:sendonly|recvonly|sendrecv|inactive)$/.test(l));
  return (
    lines[0] === "v=0" &&
    media.length === 1 &&
    /^m=video [1-9]\d* UDP\/TLS\/RTP\/SAVPF /.test(media[0] ?? "") &&
    directions.length === 1 &&
    directions[0] === "a=" + direction &&
    lines.indexOf(directions[0]) > lines.indexOf(media[0]!) &&
    !sdp.includes("\0") &&
    !/\r(?!\n)/.test(sdp)
  );
};

type Peer = {
  connection: string;
  actor: SteeringAuthorId;
  owner: LiveViewingSessionId;
  resource?: string;
  ready?: boolean;
  closing?: boolean;
  removal?: Promise<boolean>;
  sessionId: LiveViewingRpcSession["sessionId"];
  expires: number;
};
type Binding = {
  view: LiveViewingSessionView;
  publisher: Auth;
  publisherId: string;
  room: Room;
  expires: number;
  viewer?: Peer;
};
type Room = { key: string; id: string; path: string; members: Set<Binding>; host?: Peer };
type Check = (view: LiveViewingSessionView, publisher: Auth) => Effect.Effect<boolean>;
const nonce = () => NodeCrypto.randomBytes(16).toString("hex");

export const makeSfu = Effect.fn("LiveViewing.makeSfu")(function* (
  config: SfuConfig,
  check: Check,
) {
  const clock = yield* Clock.Clock;
  const rooms = new Map<string, Room>();
  const sessions = new Map<LiveViewingSessionId, Binding>();
  const headers = { authorization: "Bearer " + config.token };
  const deleting = new Map<Promise<boolean>, Room>();
  const removeResource = async (path: string) => {
    // DELETE is idempotent for this unique WHIP/WHEP resource. Bound both
    // attempts together below the browser's three-second close deadline.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // oxlint-disable-next-line effecttsgo/global-fetch -- Teardown must reject redirects and finish across request cancellation.
        const response = await fetch(path, {
          headers,
          method: "DELETE",
          redirect: "error",
          signal: AbortSignal.timeout(1200),
        });
        await response.body?.cancel();
        if ([200, 204, 404, 410].includes(response.status)) return true;
        if (response.status < 500 || response.headers.has("retry-after")) return false;
      } catch {
        // A lost reply may mean the resource has already been removed.
      }
    }
    return false;
  };
  const release = (room: Room, peer?: Peer) => {
    if (!peer?.resource) return;
    if (peer.removal) return peer.removal;
    peer.closing = true;
    const cleanup = removeResource(peer.resource).finally(() => deleting.delete(cleanup));
    peer.removal = cleanup;
    deleting.set(cleanup, room);
    return cleanup;
  };
  // Rotate the whole upstream on removal. A revoked receiver cannot follow the new path,
  // even if the external server failed to process its individual DELETE.
  const closeRoom = (room: Room) => {
    if (rooms.get(room.key) !== room) return;
    rooms.delete(room.key);
    release(room, room.host);
    for (const binding of room.members) {
      sessions.delete(binding.view.sessionId);
      release(room, binding.viewer);
    }
    room.members.clear();
  };
  // A failed viewer DELETE must not leave a receiver attached to a still-publishing room.
  const releaseViewer = (binding: Binding, peer: Peer) => {
    const { room } = binding;
    return Effect.promise(async () => {
      const removed = (await release(room, peer)) ?? true;
      if (binding.viewer === peer) delete binding.viewer;
      if (!removed) closeRoom(room);
      return removed;
    }).pipe(Effect.uninterruptible);
  };
  // A room shares one upstream. Expire it before renewing any participant,
  // including between sweeps or after an asynchronous permission check.
  const currentRoom = (room: Room) => {
    if (rooms.get(room.key) !== room) return false;
    const now = clock.currentTimeMillisUnsafe();
    for (const member of room.members) {
      if (member.expires <= now || (member.viewer && member.viewer.expires <= now)) {
        closeRoom(room);
        return false;
      }
    }
    return true;
  };
  const stop = (id: LiveViewingSessionId) => {
    const binding = sessions.get(id);
    if (binding) closeRoom(binding.room);
  };
  const observed = (view: LiveViewingSessionView, publisher: Auth, publisherId: string) => {
    if (
      view.networkPath !== "relayed" ||
      view.state !== "active" ||
      view.lastFrame?.captureSourceId !== view.authorizedCaptureSourceId
    )
      return;
    const key = JSON.stringify([
      publisher.actorId,
      publisher.session.sessionId,
      publisherId,
      view.projectId,
      view.runId,
    ]);
    const previous = sessions.get(view.sessionId);
    if (
      previous &&
      (previous.room.key !== key ||
        previous.view.authorizedCaptureSourceId !== view.authorizedCaptureSourceId)
    )
      closeRoom(previous.room);
    let room = rooms.get(key);
    if (!room || !currentRoom(room)) {
      room = { key, id: nonce(), path: "/factory-" + nonce(), members: new Set() };
      rooms.set(key, room);
    }
    let binding = sessions.get(view.sessionId);
    if (!binding) {
      binding = { view, publisher, publisherId, room, expires: 0 };
      room.members.add(binding);
      sessions.set(view.sessionId, binding);
    }
    binding.expires = clock.currentTimeMillisUnsafe() + 5000;
    return room.id;
  };
  const available = (id: LiveViewingSessionId, auth: Auth) => {
    const b = sessions.get(id);
    if (!b || b.view.viewerId !== auth.actorId || !currentRoom(b.room)) return;
    // An existing viewer must still be able to authenticate and read verified
    // frames. A different session for the same actor cannot renew that lease.
    if (
      b.viewer &&
      b.viewer.sessionId === auth.session.sessionId &&
      b.viewer.actor === auth.actorId
    )
      b.viewer.expires = clock.currentTimeMillisUnsafe() + 5000;
    return b.room.host?.ready ? b.room.id : undefined;
  };
  const valid = Effect.fn("LiveViewing.Sfu.valid")(function* (b: Binding) {
    if (sessions.get(b.view.sessionId) !== b) return false;
    if (
      !currentRoom(b.room) ||
      !(yield* check(b.view, b.publisher).pipe(
        Effect.timeout(2000),
        Effect.orElseSucceed(() => false),
      ))
    ) {
      closeRoom(b.room);
      return false;
    }
    return sessions.get(b.view.sessionId) === b && currentRoom(b.room);
  });
  const sweep = Effect.suspend(() =>
    Effect.forEach([...sessions.values()], valid, { discard: true, concurrency: 8 }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      for (const room of rooms.values()) closeRoom(room);
      await Promise.all(deleting.keys());
    }),
  );
  yield* Effect.forkScoped(sweep.pipe(Effect.repeat(Schedule.spaced(1000))));
  const signal = Effect.fn("LiveViewing.Sfu.signal")(function* (
    id: LiveViewingSessionId,
    auth: Auth,
    body: unknown,
  ) {
    const decoded = decodeSignal(body);
    if (Option.isNone(decoded)) return { status: 400 };
    const input = decoded.value;
    const binding = sessions.get(id);
    if (!binding || binding.room.id !== input.room) return { status: 409 };
    const room = binding.room;
    if (input.action === "close") {
      if (
        room.host?.connection === input.connection &&
        room.host.actor === auth.actorId &&
        room.host.sessionId === auth.session.sessionId &&
        room.host.owner === id
      ) {
        const unconfirmed =
          !room.host.resource ||
          [...room.members].some((member) => member.viewer && !member.viewer.resource);
        closeRoom(room);
        // Include viewer disconnects already underway, but never wait for other rooms.
        const pending = [...deleting]
          .filter(([, owner]) => owner === room)
          .map(([cleanup]) => cleanup);
        const removed = yield* Effect.forEach(pending, (cleanup) => Effect.promise(() => cleanup), {
          concurrency: "unbounded",
        }).pipe(Effect.uninterruptible);
        if (unconfirmed || removed.includes(false)) return { status: 503 };
      } else if (
        binding.viewer?.connection === input.connection &&
        binding.viewer.actor === auth.actorId &&
        binding.viewer.sessionId === auth.session.sessionId
      ) {
        // Keep the pending offer bound until its POST returns a resource we can delete.
        if (!binding.viewer.resource) {
          binding.viewer.closing = true;
          return { status: 503 };
        }
        if (!(yield* releaseViewer(binding, binding.viewer))) return { status: 503 };
      }
      return { status: 204 };
    }
    const host = input.action === "publish";
    if (
      host
        ? auth.actorId !== binding.publisher.actorId ||
          auth.session.sessionId !== binding.publisher.session.sessionId ||
          input.publisherId !== binding.publisherId
        : auth.actorId !== binding.view.viewerId
    )
      return { status: 403 };
    if (!videoOnly(input.offer, host ? "sendonly" : "recvonly")) return { status: 400 };
    if (!(yield* valid(binding))) return { status: 403 };
    if (host ? !!room.host : !room.host?.ready || !!binding.viewer) return { status: 409 };
    const peer: Peer = {
      connection: input.connection,
      actor: auth.actorId,
      owner: id,
      sessionId: auth.session.sessionId,
      expires: clock.currentTimeMillisUnsafe() + 5000,
    };
    if (host) room.host = peer;
    else binding.viewer = peer;
    const current = () =>
      !peer.closing && sessions.get(id) === binding && (host ? room.host : binding.viewer) === peer;
    const endpoint = config.origin + room.path + (host ? "/whip" : "/whep");
    const negotiate = Effect.tryPromise({
      try: async () => {
        // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Require no redirects and consume the bounded SDP stream before releasing the peer.
        const response = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          headers: { ...headers, "content-type": "application/sdp", accept: "application/sdp" },
          body: input.offer,
          signal: AbortSignal.timeout(5000),
        });
        const location = response.headers.get("location");
        const url = location && URL.parse(location, endpoint);
        if (
          response.status !== 201 ||
          !url ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !url.href.startsWith(endpoint + "/") ||
          !/^[A-Za-z0-9_-]+$/.test(url.href.slice(endpoint.length + 1))
        ) {
          // A created peer without a usable DELETE target can outlive the failed negotiation.
          if (response.status === 201) closeRoom(room);
          await response.body?.cancel();
          throw new Error("Invalid SFU resource");
        }
        peer.resource = url.href;
        if (
          !current() ||
          response.headers.get("content-type")?.split(";")[0]?.trim() !== "application/sdp" ||
          !response.body
        ) {
          await response.body?.cancel();
          throw new Error("Unavailable stream");
        }
        let answer = "";
        for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
          answer += part;
          if (answer.length > 48000) throw new Error("Oversized SFU response");
        }
        if (!videoOnly(answer, host ? "recvonly" : "sendonly"))
          throw new Error("Invalid SFU media");
        return answer;
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    // Complete cleanup even when the requesting browser disappears before the SFU responds.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const answer = yield* negotiate;
        if (answer && current() && (yield* valid(binding)) && current()) {
          peer.ready = true;
          return { status: 200, answer };
        }
        if (host) {
          if (current()) closeRoom(room);
          else release(room, peer);
        } else {
          yield* releaseViewer(binding, peer);
        }
        return { status: 503 };
      }),
    );
  });
  return { observed, available, signal, stop };
});
