import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  CaptureSourceId,
  LiveViewingNetworkPath,
  LiveViewingSessionId,
  LiveViewingSessionView,
  FACTORY_LIVE_VIEWING_HTTP_PREFIX as prefix,
} from "@t3tools/contracts/factoryLiveViewing";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { randomUUID } from "../../../lib/utils";
import { Checkbox } from "../../../components/ui/checkbox";
import { Button } from "../../../components/ui/button";
import { connectVideo } from "./liveViewingWebRtc";
import { startDisplayCapture } from "./captureStream";
import { fetchLiveViewing } from "./liveViewingHttp";

const Destination = Schema.Struct({
  projectId: ProjectId,
  runId: FactoryRunId,
  viewerId: SteeringAuthorId,
  sessionId: LiveViewingSessionId,
  authorizedCaptureSourceId: CaptureSourceId,
  networkPath: LiveViewingNetworkPath,
});
type Destination = typeof Destination.Type;
const decodeList = Schema.decodeUnknownSync(
  Schema.Struct({ sessions: Schema.Array(Destination), webRtc: Schema.optional(Schema.Boolean) }),
);
const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ session: LiveViewingSessionView }));
const decodeFanout = Schema.decodeUnknownSync(
  Schema.Struct({
    sessions: Schema.Array(LiveViewingSessionView),
    rejectedSessionIds: Schema.Array(LiveViewingSessionId),
  }),
);
const maxRecipients = 16;
interface Props {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly runId: FactoryRunId;
}
const sessionPath = (target: Destination) =>
  prefix + "/sessions/" + encodeURIComponent(target.sessionId);
const post = (body: unknown, signal: AbortSignal): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
  signal,
});
type Recipient = {
  target: Destination;
  addedAt: number;
  confirmed: boolean;
};
type Share = {
  video?: { room: string; stop: () => void; refresh: () => void };
  recipients: readonly Recipient[];
  controller: AbortController;
  publisherId: string;
  attempted: Set<LiveViewingSessionId>;
  seq: number;
};

function stopRecipient(environmentId: EnvironmentId, share: Share, target: Destination) {
  if (!share.attempted.has(target.sessionId)) return Promise.resolve(true);
  return fetchLiveViewing(environmentId, sessionPath(target) + "/stop", {
    ...post({ publisherId: share.publisherId }, AbortSignal.timeout(5000)),
    keepalive: true,
  })
    .then((response) => response.ok)
    .catch(() => false);
}

function stopSharing(environmentId: EnvironmentId, share: Share) {
  share.controller.abort();
  return Promise.all(
    share.recipients.map(({ target }) => stopRecipient(environmentId, share, target)),
  ).then((results) => results.every(Boolean));
}

function verifyDelivery(receipt: unknown, targets: readonly Destination[], digest: string) {
  const { sessions, rejectedSessionIds } =
    targets.length === 1
      ? { sessions: [decodeReceipt(receipt).session], rejectedSessionIds: [] }
      : decodeFanout(receipt);
  const remaining = new Map(targets.map((t) => [t.sessionId, t]));
  for (const session of sessions) {
    const target = remaining.get(session.sessionId);
    if (
      !target ||
      session.viewerId !== target.viewerId ||
      session.projectId !== target.projectId ||
      session.runId !== target.runId ||
      session.networkPath !== target.networkPath ||
      session.authorizedCaptureSourceId !== target.authorizedCaptureSourceId ||
      session.lastFrame?.captureSourceId !== target.authorizedCaptureSourceId ||
      session.lastFrame.contentSha256 !== digest ||
      (session.state !== "active" && session.state !== "frozen_not_updating")
    )
      throw new Error("Unexpected delivery receipt");
    remaining.delete(session.sessionId);
  }
  for (const id of rejectedSessionIds) {
    if (!remaining.delete(id)) throw new Error("Unexpected rejected session");
  }
  if (remaining.size) throw new Error("Incomplete delivery receipt");
  return rejectedSessionIds;
}

export function LiveViewingPublisher(props: Props) {
  return (
    <Publisher
      key={JSON.stringify([props.environmentId, props.projectId, props.runId])}
      {...props}
    />
  );
}

function Publisher({ environmentId, projectId, runId }: Props) {
  const gt = useGT();
  const [viewers, setViewers] = useState<readonly Destination[]>([]);
  const [webRtc, setWebRtc] = useState(false);
  const [smooth, setSmooth] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<readonly Destination[]>([]);
  const [roster, setRoster] = useState<readonly Recipient[]>([]);
  const [notice, setNotice] = useState("");
  const current = useRef<Share | null>(null);
  const lookup = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A capture is scoped to this mounted environment and run.
  useEffect(
    () => () => {
      lookup.current?.abort();
      const share = current.current;
      current.current = null;
      if (share) void stopSharing(environmentId, share);
    },
    [environmentId],
  );

  const findViewers = async () => {
    setSelected([]);
    lookup.current?.abort();
    const controller = new AbortController();
    lookup.current = controller;
    setLoading(true);
    setNotice("");
    setViewers([]);
    try {
      const query = new URLSearchParams({ projectId, runId });
      const response = await fetchLiveViewing(
        environmentId,
        prefix + "/publishable?" + query.toString(),
        {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          cache: "no-store",
        },
      );
      if (!response.ok) throw new Error();
      const { sessions, webRtc } = decodeList(await response.json());
      controller.signal.throwIfAborted();
      if (sessions.some((s) => s.projectId !== projectId || s.runId !== runId)) throw new Error();
      if (new Set(sessions.map((s) => s.sessionId)).size !== sessions.length) throw new Error();
      setWebRtc(webRtc === true && typeof RTCPeerConnection !== "undefined");
      const active = current.current;
      const waiting = sessions.filter(
        (s) =>
          !active?.attempted.has(s.sessionId) &&
          !active?.recipients.some((r) => r.target.sessionId === s.sessionId),
      );
      setViewers(waiting);
      if (!waiting.length)
        setNotice(
          gt`No viewers are waiting. Ask the recipient to start watching this run, then find viewers again.`,
        );
    } catch {
      if (!controller.signal.aborted)
        setNotice(
          gt`Could not check viewers. Verify your project access and connection, then retry.`,
        );
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  const finish = (share: Share, message: string) => {
    if (current.current !== share) return;
    current.current = null;
    lookup.current?.abort();
    setLoading(false);
    setRoster([]);
    setViewers([]);
    setNotice(message);
    const stopped = stopSharing(environmentId, share);
    const generation = lookup.current;
    void stopped.then((ok) => {
      if (!ok && !current.current && lookup.current === generation)
        setNotice(
          gt`Capture stopped locally. Session closure was not confirmed. Check viewer access before sharing again.`,
        );
    });
  };
  const remove = (share: Share, targets: readonly Destination[], message: string) => {
    if (share !== current.current) return;
    const remaining = share.recipients.filter((r) => !targets.includes(r.target));
    if (!remaining.length) {
      finish(share, message);
      return;
    }
    share.video?.stop();
    share.recipients = remaining;
    setRoster(remaining);
    setNotice(message);
    for (const target of targets) {
      void stopRecipient(environmentId, share, target).then((ok) => {
        if (!ok && share === current.current)
          setNotice(
            gt`No new images will go to ${target.viewerId}. Session closure was not confirmed.`,
          );
      });
    }
  };
  const add = (target: Destination) => {
    const share = current.current;
    if (
      !share ||
      share.recipients.length >= maxRecipients ||
      share.attempted.has(target.sessionId) ||
      share.recipients.some((r) => r.target.sessionId === target.sessionId)
    )
      return;
    share.recipients = [
      ...share.recipients,
      { target, addedAt: performance.now(), confirmed: false },
    ];
    setRoster(share.recipients);
    setViewers((list) => list.filter((t) => t !== target));
    setNotice("");
  };
  const begin = async (destinations: readonly Destination[]) => {
    if (current.current || loading || !destinations.length || destinations.length > maxRecipients)
      return;
    if (!navigator.mediaDevices?.getDisplayMedia || !window.isSecureContext) {
      setNotice(gt`Screen capture requires a supported desktop browser over HTTPS or localhost.`);
      return;
    }
    const share: Share = {
      recipients: destinations.map((target) => ({ target, addedAt: 0, confirmed: false })),
      controller: new AbortController(),
      publisherId: randomUUID(),
      attempted: new Set(),
      seq: 0,
    };
    const signal = share.controller.signal;
    current.current = share;
    setRoster(share.recipients);
    setSelected([]);
    setViewers([]);
    setNotice("");

    try {
      let track: MediaStreamTrack | undefined;
      const videoEnabled =
        webRtc && smooth && destinations.some((t) => t.networkPath === "relayed");
      await startDisplayCapture({
        ...(videoEnabled
          ? {
              onVideoTrack: (source: MediaStreamTrack) => {
                track = source;
              },
            }
          : {}),
        signal,
        onEnded: (reason) =>
          finish(
            share,
            reason === "ended"
              ? gt`Sharing stopped.`
              : reason === "muted"
                ? gt`Screen access paused. Choose a source again to resume.`
                : gt`Sharing interrupted. Check viewer access and your connection before starting again.`,
          ),
        onFrame: async ({ bytes, width, height, mimeType, capturedAtMs, sampledAt }) => {
          const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
          const contentSha256 = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
          signal.throwIfAborted();
          // A viewer added during encoding must never receive an earlier image.
          const targets = share.recipients
            .filter((r) => sampledAt > r.addedAt)
            .map((r) => r.target);
          const target = targets[0];
          if (!target) return;
          const frame = {
            frameSeq: ++share.seq,
            contentSha256,
            capturedAtMs,
            receivedAtMs: capturedAtMs,
            captureSourceId: target.authorizedCaptureSourceId,
            mimeType,
            byteLength: bytes.length,
            width,
            height,
            isFallbackFrame: false,
            label: null,
          };
          for (const recipient of targets) share.attempted.add(recipient.sessionId);
          const stillTargeted = () => share.recipients.some((r) => targets.includes(r.target));
          let receipt: unknown;
          try {
            const response = await fetchLiveViewing(
              environmentId,
              sessionPath(target) + "/frames",
              post(
                {
                  publisherId: share.publisherId,
                  ...(track ? { video: true } : {}),
                  frame,
                  networkPath: target.networkPath,
                  ...(targets.length > 1 ? { targets } : {}),
                  payloadBase64: Base64.encode(bytes),
                },
                AbortSignal.any([signal, AbortSignal.timeout(10000)]),
              ),
            );
            signal.throwIfAborted();
            if (!stillTargeted()) return;
            if (!response.ok) throw new Error();
            receipt = await response.json();
          } catch (error) {
            if (signal.aborted || stillTargeted()) throw error;
            return;
          }
          signal.throwIfAborted();
          if (!stillTargeted()) return;
          const rejected = verifyDelivery(receipt, targets, contentSha256);
          const dropped = share.recipients
            .filter((r) => rejected.includes(r.target.sessionId))
            .map((r) => r.target);
          if (dropped.length) {
            const names = dropped.map((t) => t.viewerId).join(", ");
            remove(
              share,
              dropped,
              gt`Delivery stopped for ${names}. Check access before adding them again.`,
            );
          }
          if (share !== current.current) return;
          const receiver = targets.find(
            (t) => t.networkPath === "relayed" && share.recipients.some((r) => r.target === t),
          );
          const room =
            receipt && typeof receipt === "object" && "videoRoom" in receipt
              ? receipt.videoRoom
              : null;
          if (
            !dropped.length &&
            track &&
            receiver &&
            typeof room === "string" &&
            /^[0-9a-f]{32}$/.test(room)
          ) {
            if (share.video?.room !== room) {
              share.video?.stop();
              const controller = new AbortController();
              let timer: number;
              const stop = () => {
                window.clearTimeout(timer);
                controller.abort();
              };
              const refresh = () => {
                window.clearTimeout(timer);
                timer = window.setTimeout(stop, 4000);
              };
              signal.addEventListener("abort", stop, { once: true, signal: controller.signal });
              share.video = { room, stop, refresh };
              void connectVideo({
                environmentId,
                sessionId: receiver.sessionId,
                room,
                signal: controller.signal,
                publisherId: share.publisherId,
                track,
              }).catch(stop);
            }
            share.video.refresh();
          } else share.video?.stop();
          if (share.recipients.some((r) => !r.confirmed && targets.includes(r.target))) {
            share.recipients = share.recipients.map((r) =>
              targets.includes(r.target) ? { ...r, confirmed: true } : r,
            );
            setRoster(share.recipients);
          }
        },
      });
    } catch {
      finish(
        share,
        gt`Capture did not start. Choose a source and allow screen recording when prompted.`,
      );
    }
  };
  const sharing = roster.length > 0;
  const label = (target: Destination) => (
    <span className="break-all">
      {target.viewerId} · {target.networkPath === "relayed" ? gt`Via relay` : gt`Direct`} ·{" "}
      {target.sessionId.slice(-8)}
    </span>
  );
  const recipients = viewers.length === 1 ? viewers : selected;
  return (
    <section
      className="space-y-2 rounded-lg border border-border p-3 text-xs"
      aria-label={gt`Share a screen or window`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{gt`Share a screen or window`}</h3>
        {sharing && (
          <Button
            size="xs"
            variant="destructive"
            onClick={() => {
              const active = current.current;
              if (active) finish(active, gt`Sharing stopped.`);
            }}
          >{gt`Stop sharing`}</Button>
        )}
      </div>
      {sharing ? (
        <ul className="space-y-1" aria-label={gt`Selected viewers`}>
          {roster.map(({ target, confirmed }) => (
            <li
              key={target.sessionId}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-border p-2"
            >
              <div className="min-w-0">
                <p className="break-all font-medium" role="status">
                  {confirmed
                    ? gt`Sharing with ${target.viewerId}`
                    : gt`Starting capture for ${target.viewerId}…`}
                </p>
                <p className="font-mono text-muted-foreground">
                  {target.networkPath === "relayed" ? gt`Via relay` : gt`Direct`} ·{" "}
                  {target.sessionId.slice(-8)}
                </p>
              </div>
              <Button
                size="xs"
                variant="outline"
                aria-label={gt`Remove ${target.viewerId} · ${target.sessionId.slice(-8)}`}
                onClick={() => {
                  const active = current.current;
                  if (active)
                    remove(active, [target], gt`Stopped sharing with ${target.viewerId}.`);
                }}
              >{gt`Remove`}</Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">{gt`Share up to two images per second through the Factory server. Relayed sessions also send images through the configured relay. Choose one window to keep other windows private. Audio and remote control are off.`}</p>
      )}
      {roster.length >= maxRecipients ? (
        <p>{gt`All 16 viewer slots are in use. Remove a viewer to add another.`}</p>
      ) : (
        <Button size="xs" variant="outline" disabled={loading} onClick={() => void findViewers()}>
          {loading ? gt`Checking viewers…` : sharing ? gt`Find more viewers` : gt`Find viewers`}
        </Button>
      )}
      {viewers.length > 0 && (
        <div className="space-y-2">
          {sharing && (
            <p>{gt`Adding a viewer shares your current source immediately. For a relayed session, the server also sends the images through the configured relay.`}</p>
          )}
          {!sharing && viewers.length > 1 && (
            <p>{gt`Select up to 16 viewer sessions for this source.`}</p>
          )}
          {viewers.map((target) => (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-border p-2"
              key={target.sessionId}
            >
              {!sharing && viewers.length > 1 ? (
                <label className="flex cursor-pointer items-center gap-2">
                  <Checkbox
                    checked={selected.includes(target)}
                    disabled={selected.length >= maxRecipients && !selected.includes(target)}
                    onCheckedChange={(checked) =>
                      setSelected((list) =>
                        checked ? [...list, target] : list.filter((t) => t !== target),
                      )
                    }
                  />
                  {label(target)}
                </label>
              ) : (
                label(target)
              )}
              {sharing && (
                <Button
                  size="xs"
                  disabled={roster.length >= maxRecipients}
                  onClick={() => add(target)}
                >{gt`Add ${target.viewerId}`}</Button>
              )}
            </div>
          ))}
          {!sharing && webRtc && recipients.some((t) => t.networkPath === "relayed") && (
            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox checked={smooth} onCheckedChange={(checked) => setSmooth(!!checked)} />
              {gt`Share smoother video through the media server with relayed viewers`}
            </label>
          )}
          {!sharing && (
            <Button size="xs" disabled={!recipients.length} onClick={() => void begin(recipients)}>
              {!recipients.length
                ? gt`Choose source`
                : recipients.length === 1
                  ? gt`Choose source for ${recipients[0]!.viewerId}`
                  : gt`Choose source for ${recipients.length} viewers`}
            </Button>
          )}
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
