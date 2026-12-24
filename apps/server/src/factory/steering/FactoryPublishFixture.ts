// oxlint-disable effecttsgo/node-builtin-import -- the fixture target is a loopback listener on Node APIs.
/**
 * § 3.7 fixture (Fable 05:40 UTC, option C): a disposable loopback publish target behind the
 * outbound effect gate. Off unless T3CODE_FACTORY=1 and T3CODE_FACTORY_PUBLISH_FIXTURE=1; it
 * takes only a fabricated token and never reaches a real remote.
 */
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import {
  SteeringEffectKey,
  type SteeringEffectRefusal,
  type SteeringEffectState,
  type SteeringUnboundCause,
} from "@t3tools/contracts/factorySteering";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../../config.ts";
import * as OutboundDispatcher from "./OutboundDispatcher.ts";
import * as OutboundEffectSender from "./OutboundEffectSender.ts";
import * as PublishCallBinding from "./PublishCallBinding.ts";

const EFFECT_TYPE = "fixture.publish";

/** Whether the fixture runs: both switches on. */
export const enabled = Effect.map(
  Config.all({
    factory: Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false)),
    fixture: Config.Boolean("T3CODE_FACTORY_PUBLISH_FIXTURE").pipe(Config.withDefault(false)),
  }),
  ({ factory, fixture }) => factory && fixture,
);

/** Read only when the target starts, so a bad value cannot stop a server without the fixture. */
const targetConfig = Config.all({
  port: Config.Int("T3CODE_FACTORY_PUBLISH_FIXTURE_PORT").pipe(Config.withDefault(0)),
  token: Config.Redacted("T3CODE_FACTORY_PUBLISH_FIXTURE_TOKEN").pipe(Config.option),
  // How long the target holds a PUT before answering: the claim stays sent, not confirmed.
  delayMs: Config.Int("T3CODE_FACTORY_PUBLISH_FIXTURE_DELAY_MS").pipe(Config.withDefault(0)),
});

/** How long a call waits between reading its turn's fence and claiming: a late call's window. */
const claimDelayMs = Config.Int("T3CODE_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS").pipe(
  Config.withDefault(0),
);

/**
 * How long a call waits before it binds to its turn (Fable 18:51 UTC): the stale-turn drill ends
 * the turn and starts a continuation in this window.
 */
const bindDelayMs = Config.Int("T3CODE_FACTORY_PUBLISH_FIXTURE_BIND_DELAY_MS").pipe(
  Config.withDefault(0),
);

/** How long a call waits for its tool item and turn to be recorded (§ 7, Fable: 2 s). */
const bindBoundMs = Config.Int("T3CODE_FACTORY_PUBLISH_BIND_BOUND_MS").pipe(
  Config.withDefault(2_000),
);

const PILOT_HOME_NAME = /^t3-pilot\.[A-Za-z0-9]{8}$/;
const PILOT_MARKER = /^[0-9a-f]{32}\n?$/;

/** Node runs a longer timer after 1 ms, so a PUT delay above it would not hold (Sol R3 S8). */
const MAX_TIMER_MS = 2_147_483_647;
/** The drill's delays: long enough to end a turn by hand, short enough to wait out. */
const MAX_CLAIM_DELAY_MS = 60_000;

/**
 * Run before the fixture's dispatcher or target starts (Sol R3 S7): its delay settings need a
 * pilot home, and a PUT delay Node's timers can hold. Without a server config it refuses.
 */
export const checkDelays = Effect.gen(function* () {
  const bound = yield* bindBoundMs;
  if (bound < 0 || bound > MAX_CLAIM_DELAY_MS) {
    return yield* Effect.die(
      new Error(`The publish call's binding bound must be 0 to ${MAX_CLAIM_DELAY_MS} ms.`),
    );
  }
  const claimDelay = yield* claimDelayMs;
  const bindDelay = yield* bindDelayMs;
  const { delayMs } = yield* targetConfig;
  if (claimDelay <= 0 && bindDelay <= 0 && delayMs <= 0) return;
  if (claimDelay > MAX_CLAIM_DELAY_MS) {
    return yield* Effect.die(
      new Error(`The publish fixture's claim delay must be at most ${MAX_CLAIM_DELAY_MS} ms.`),
    );
  }
  if (bindDelay > MAX_CLAIM_DELAY_MS) {
    return yield* Effect.die(
      new Error(`The publish fixture's bind delay must be at most ${MAX_CLAIM_DELAY_MS} ms.`),
    );
  }
  if (delayMs > MAX_TIMER_MS) {
    return yield* Effect.die(
      new Error(`The publish fixture's PUT delay must be at most ${MAX_TIMER_MS} ms.`),
    );
  }
  // Read optionally so callers without a server config still build.
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isNone(config) || !(yield* isPilotHome(config.value.baseDir))) {
    return yield* Effect.die(
      new Error(
        "The publish fixture's delay settings run only in a pilot home the pilot helper created.",
      ),
    );
  }
});

/**
 * A home the pilot helper made: `/tmp/t3-pilot.XXXXXXXX` by its real path, holding the helper's
 * random-token `pilot-marker` file. Fable 15:14 UTC: the drill's timing knobs run only there.
 */
const isPilotHome = (baseDir: string) =>
  Effect.tryPromise({
    try: async () => {
      const [home, tmp] = await Promise.all([
        NodeFS.promises.realpath(baseDir),
        NodeFS.promises.realpath("/tmp"),
      ]);
      if (home !== baseDir || NodePath.dirname(home) !== tmp) return false;
      if (!PILOT_HOME_NAME.test(NodePath.basename(home))) return false;
      const marker = NodePath.join(home, "pilot-marker");
      if (!(await NodeFS.promises.lstat(marker)).isFile()) return false;
      return PILOT_MARKER.test(await NodeFS.promises.readFile(marker, "utf8"));
    },
    catch: (cause) =>
      new OutboundEffectSender.OutboundSendError({ operation: "pilot-home", cause }),
  }).pipe(Effect.orElseSucceed(() => false));

/** A key from a request path, or undefined when the escape is malformed (Sol R2 S6). */
const keyOf = (raw: string) => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
};

const Publication = Schema.Struct({ title: Schema.String, body: Schema.String });
const decodePublication = Schema.decodeUnknownOption(Schema.fromJsonString(Publication));
const encodePublication = Schema.encodeSync(Schema.fromJsonString(Publication));

const publicationHash = (title: string, body: string) =>
  NodeCrypto.createHash("sha256").update(encodePublication({ title, body })).digest("hex");

/** One key per attempt and content, so a repeat from the same attempt is a duplicate. */
export const effectKeyFor = (attemptId: FactoryAttemptId, title: string, body: string) =>
  SteeringEffectKey.make(
    `${EFFECT_TYPE}:${attemptId}:${publicationHash(title, body).slice(0, 16)}`,
  );

/** The key an unbound call's refusal names: it has no attempt, so only its content. */
const unboundKeyFor = (title: string, body: string) =>
  SteeringEffectKey.make(`${EFFECT_TYPE}:unbound:${publicationHash(title, body).slice(0, 16)}`);

export interface PublishedEntry {
  readonly effectKey: string;
  readonly title: string;
  readonly body: string;
  readonly publishedAt: string;
}

/** The disposable remote: where it listens and the fabricated token it accepts. */
export class FixturePublishTarget extends Context.Service<
  FixturePublishTarget,
  { readonly url: string; readonly token: string }
>()("t3/factory/steering/FactoryPublishFixture/FixturePublishTarget") {}

const json = (response: NodeHttp.ServerResponse, status: number, value: unknown) =>
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

/** Routes, each behind the bearer token: PUT and GET one publication, GET the list. */
const handle =
  (
    token: string,
    published: Map<string, PublishedEntry>,
    delayMs: number,
    pending: Set<ReturnType<typeof setTimeout>>,
  ) =>
  (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const given = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    if (given.length !== expected.length || !NodeCrypto.timingSafeEqual(given, expected)) {
      return json(response, 401, {});
    }
    const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
    const path = url?.pathname ?? "/";
    if (request.method === "GET" && path === "/publications") {
      return json(response, 200, [...published.values()]);
    }
    const match = /^\/publications\/([^/]+)$/.exec(path);
    if (match?.[1] === undefined) return json(response, 404, {});
    const key = keyOf(match[1]);
    if (key === undefined) return json(response, 400, {});
    if (request.method === "GET") {
      const entry = published.get(key);
      return entry === undefined ? json(response, 404, {}) : json(response, 200, entry);
    }
    if (request.method !== "PUT") return json(response, 405, {});
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = decodePublication(Buffer.concat(chunks).toString("utf8"));
      if (Option.isNone(body)) return json(response, 400, {});
      const answer = () => {
        // Idempotent per key: the first publication stands.
        const entry = published.get(key) ?? {
          effectKey: key,
          ...body.value,
          publishedAt: DateTime.formatIso(DateTime.nowUnsafe()),
        };
        published.set(key, entry);
        json(response, 200, { remoteRef: `fixture:${key}` });
      };
      if (delayMs <= 0) return answer();
      // oxlint-disable-next-line effecttsgo/global-timers -- a Node listener callback, outside Effect.
      const timer = setTimeout(() => {
        pending.delete(timer);
        answer();
      }, delayMs);
      pending.add(timer);
    });
  };

/** Only when the fixture is on; scoped to the server, closed with it. */
export const layerTarget = Layer.effect(
  FixturePublishTarget,
  Effect.gen(function* () {
    const config = yield* targetConfig;
    // Fabricated: the driver's own made-up token, or a random one. Never a real credential.
    const token = Option.getOrElse(
      Option.map(config.token, Redacted.value),
      () => `fixture-${NodeCrypto.randomBytes(16).toString("hex")}`,
    );
    const published = new Map<string, PublishedEntry>();
    const pending = new Set<ReturnType<typeof setTimeout>>();
    const server = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          new Promise<NodeHttp.Server>((resolve, reject) => {
            const server = NodeHttp.createServer(handle(token, published, config.delayMs, pending));
            server.once("error", reject);
            server.listen(config.port, "127.0.0.1", () => resolve(server));
          }),
        catch: (cause) =>
          new OutboundEffectSender.OutboundSendError({ operation: "listen", cause }),
      }),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              for (const timer of pending) clearTimeout(timer);
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        ),
    );
    const address = server.address();
    const port = address !== null && typeof address !== "string" ? address.port : config.port;
    const url = `http://127.0.0.1:${port}`;
    yield* Effect.logInfo("factory.steering.publish-fixture.listening", { url });
    return FixturePublishTarget.of({ url, token });
  }),
);

/** The only holder of the fixture's credential, as a real sender holds a real one. */
export const layerSender = Layer.effect(
  OutboundEffectSender.OutboundEffectSender,
  Effect.gen(function* () {
    const target = yield* FixturePublishTarget;
    const http = yield* HttpClient.HttpClient;
    const call = (operation: string, request: HttpClientRequest.HttpClientRequest) =>
      http.execute(request.pipe(HttpClientRequest.bearerToken(target.token))).pipe(
        Effect.scoped,
        Effect.mapError(
          (cause) => new OutboundEffectSender.OutboundSendError({ operation, cause }),
        ),
      );
    const urlOf = (effect: OutboundEffectSender.OutboundEffect) =>
      `${target.url}/publications/${encodeURIComponent(effect.effectKey)}`;
    const remoteRefOf = (effect: OutboundEffectSender.OutboundEffect) =>
      `fixture:${effect.effectKey}`;

    const send = Effect.fn("FactoryPublishFixture.send")(function* (
      effect: OutboundEffectSender.OutboundEffect,
    ) {
      const response = yield* call(
        "send",
        HttpClientRequest.put(urlOf(effect)).pipe(
          HttpClientRequest.bodyText(effect.payload, "application/json"),
        ),
      );
      if (response.status >= 200 && response.status < 300) {
        return { _tag: "Confirmed", remoteRef: remoteRefOf(effect) } as const;
      }
      // A refusal the target stated: nothing was published.
      if (response.status >= 400 && response.status < 500) return { _tag: "Rejected" } as const;
      return yield* new OutboundEffectSender.OutboundSendError({
        operation: `send ${response.status}`,
      });
    });

    const readback = Effect.fn("FactoryPublishFixture.readback")(function* (
      effect: OutboundEffectSender.OutboundEffect,
    ) {
      const response = yield* call("readback", HttpClientRequest.get(urlOf(effect)));
      // Absence alone may be a send still on its way.
      return response.status === 200
        ? ({ _tag: "Sent", remoteRef: remoteRefOf(effect) } as const)
        : ({ _tag: "Unknown" } as const);
    });

    return OutboundEffectSender.OutboundEffectSender.of({
      capabilities: (effectType) =>
        effectType === EFFECT_TYPE ? { idempotent: true, readback: true } : null,
      send,
      readback,
    });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

export type PublishOutcome =
  | { readonly _tag: "Disabled" }
  /** The calling thread is not in a running factory step. */
  | { readonly _tag: "NotInFactoryStep" }
  | {
      readonly _tag: "Published";
      readonly effectKey: SteeringEffectKey;
      readonly remoteRef: string;
    }
  /** Refused by the gate, or unbound to its turn; recorded as `effect.blocked`. */
  | {
      readonly _tag: "Refused";
      readonly effectKey: SteeringEffectKey;
      readonly reason: SteeringEffectRefusal;
      readonly unboundCause?: SteeringUnboundCause;
    }
  /** Kept under freeze; claimed again after the lift. */
  | { readonly _tag: "Kept"; readonly effectKey: SteeringEffectKey }
  | {
      readonly _tag: "Duplicate";
      readonly effectKey: SteeringEffectKey;
      readonly state: SteeringEffectState | null;
    }
  | { readonly _tag: "KeyConflict"; readonly effectKey: SteeringEffectKey }
  | { readonly _tag: "Rejected"; readonly effectKey: SteeringEffectKey }
  | { readonly _tag: "Ambiguous"; readonly effectKey: SteeringEffectKey };

/** What an agent's publish call does: resolve its step, then claim and dispatch through the gate. */
export class FactoryPublishFixture extends Context.Service<
  FactoryPublishFixture,
  {
    readonly publish: (input: {
      readonly threadId: string;
      readonly title: string;
      readonly body: string;
      /** The tool item the harness named in `params._meta`, if it named one. */
      readonly callId: string | null;
      /** The calling session's provider instance, to count refusals per harness. */
      readonly harness: string;
    }) => Effect.Effect<PublishOutcome, OutboundDispatcher.DispatchError | SqlError.SqlError>;
  }
>()("t3/factory/steering/FactoryPublishFixture") {}

/** With the switch off every call answers Disabled; nothing is claimed or sent. */
export const layerDisabled = Layer.succeed(
  FactoryPublishFixture,
  FactoryPublishFixture.of({
    publish: Effect.fn("FactoryPublishFixture.publishDisabled")(() =>
      Effect.succeed({ _tag: "Disabled" } as const),
    ),
  }),
);

/** The gate side, on a dispatcher that sends to the fixture's target. */
export const layerOn = Layer.effect(
  FactoryPublishFixture,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    const claimDelay = yield* claimDelayMs;
    const bindDelay = yield* bindDelayMs;
    const bindBound = Duration.millis(yield* bindBoundMs);
    const bind = yield* PublishCallBinding.makeBind;
    const publish: FactoryPublishFixture["Service"]["publish"] = Effect.fn(
      "FactoryPublishFixture.publish",
    )(function* ({ threadId, title, body, callId, harness }) {
      const [place] = yield* sql<{ readonly request_id: string; readonly step_id: string }>`
        SELECT request_id, step_id FROM factory_threads WHERE thread_id = ${threadId}
      `;
      if (place === undefined) return { _tag: "NotInFactoryStep" } as const;
      const requestId = FactoryRequestId.make(place.request_id);
      const stepId = FactoryStepId.make(place.step_id);

      const claimAndSend = Effect.fn("FactoryPublishFixture.claimAndSend")(function* (
        attemptId: FactoryAttemptId,
        fence: OutboundDispatcher.OutboundFence,
      ) {
        const effectKey = effectKeyFor(attemptId, title, body);
        const claimed = yield* dispatcher.claim({
          effectKey,
          effectType: EFFECT_TYPE,
          requestId,
          stepId,
          attemptId,
          fence,
          payload: encodePublication({ title, body }),
        });
        switch (claimed._tag) {
          case "Duplicate":
            return { _tag: "Duplicate", effectKey, state: claimed.state } as const;
          case "KeyConflict":
            return { _tag: "KeyConflict", effectKey } as const;
          case "Refused":
            return claimed.reason === "frozen"
              ? ({ _tag: "Kept", effectKey } as const)
              : ({ _tag: "Refused", effectKey, reason: claimed.reason } as const);
          case "Claimed":
            break;
        }
        const sent = yield* dispatcher.dispatch(effectKey);
        switch (sent._tag) {
          case "Confirmed":
            return { _tag: "Published", effectKey, remoteRef: sent.remoteRef } as const;
          case "Rejected":
            return { _tag: "Rejected", effectKey } as const;
          case "Ambiguous":
            return { _tag: "Ambiguous", effectKey } as const;
          case "Refused":
            return { _tag: "Refused", effectKey, reason: sent.reason } as const;
          case "NotDispatchable":
            return { _tag: "Duplicate", effectKey, state: sent.state } as const;
        }
      });

      // § 7: the fence is the issuing turn's, found from the call's own tool item.
      const bindAndClaim = Effect.gen(function* () {
        if (bindDelay > 0) yield* Effect.sleep(Duration.millis(bindDelay));
        const binding = yield* bind({
          threadId,
          requestId,
          stepId,
          title,
          body,
          publicationHash: publicationHash(title, body),
          callId,
          harness,
          bound: bindBound,
        });
        if (binding._tag === "Unbound") {
          const effectKey = unboundKeyFor(title, body);
          yield* dispatcher.refuseUnbound({
            requestId,
            stepId,
            effectKey,
            cause: binding.cause,
            harness,
          });
          return {
            _tag: "Refused",
            effectKey,
            reason: "unbound_turn",
            unboundCause: binding.cause,
          } as const;
        }
        if (binding.emitterId === null || binding.emitterEpoch === null) {
          return { _tag: "NotInFactoryStep" } as const;
        }
        const attemptId = FactoryAttemptId.make(binding.attemptId);
        const fence = {
          leaseFence: FactoryLeaseFence.make(binding.leaseFence),
          emitterId: FactoryEmitterId.make(binding.emitterId),
          emitterEpoch: FactoryEmitterEpoch.make(binding.emitterEpoch),
          turnEpoch: FactoryTurnEpoch.make(binding.turnEpoch),
        };
        if (claimDelay > 0) yield* Effect.sleep(Duration.millis(claimDelay));
        return yield* claimAndSend(attemptId, fence);
      });
      if (claimDelay <= 0 && bindDelay <= 0) return yield* bindAndClaim;
      // A live turn end cancels the call. With a drill delay, binding, claim and send run apart
      // from the call, so the gate itself records the refusal, and a publication claimed while
      // its turn was open is still sent (Live Progress's smoke check, 2026-12-07).
      return yield* Fiber.join(yield* Effect.forkDetach(bindAndClaim));
    });
    return FactoryPublishFixture.of({ publish });
  }),
);
