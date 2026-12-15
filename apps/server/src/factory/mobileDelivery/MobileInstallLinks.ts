// oxlint-disable effecttsgo/node-builtin-import -- Random link tokens and their SHA-256 hashes.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MobileArtifactStore } from "./MobileArtifactStore.ts";
import { MobileDeliveryStore, type MobileDeliveryStatus } from "./MobileDeliveryStore.ts";

export class MobileInstallLinkError extends Schema.TaggedError<MobileInstallLinkError>()(
  "MobileInstallLinkError",
  {
    reason: Schema.Literals(["invalid_input", "not_found", "store"]),
    message: Schema.String,
  },
) {}

export const MAX_INSTALL_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

export type InstallLinkResolution =
  | {
      readonly _tag: "Redirect";
      readonly targetUrl: string;
      readonly deliveryId: string;
      readonly linkId: string;
    }
  | {
      readonly _tag: "Gone";
      readonly reason: "expired" | "revoked" | "unknown" | "refused";
    };

export interface InstallLinkView {
  readonly linkId: string;
  readonly deliveryId: string;
  readonly expiresAtMs: number;
  readonly revoked: boolean;
  readonly openedCount: number;
  /** Why the last open of this live link was refused, if one was. */
  readonly refusedReason: string | null;
  /** Comes from device receipts only; opening the link never changes it. */
  readonly delivery: MobileDeliveryStatus;
}

export class MobileInstallLinks extends Context.Service<
  MobileInstallLinks,
  {
    /** Returns the raw token once; only its hash is stored. */
    readonly issue: (input: {
      readonly deliveryId: string;
      readonly ttlMs: number;
      /** Required for an update delivery: the HTTPS Expo URL the development client opens. */
      readonly targetUrl?: string;
    }) => Effect.Effect<
      { readonly linkId: string; readonly token: string; readonly expiresAtMs: number },
      MobileInstallLinkError
    >;
    /** `admit` can refuse a live link (with a reason that is kept) before it counts as opened. */
    readonly resolve: (
      token: string,
      admit?: (deliveryId: string) => Effect.Effect<Option.Option<string>>,
    ) => Effect.Effect<InstallLinkResolution, MobileInstallLinkError>;
    readonly revoke: (linkId: string) => Effect.Effect<void, MobileInstallLinkError>;
    readonly view: (linkId: string) => Effect.Effect<InstallLinkView, MobileInstallLinkError>;
  }
>()("t3/factory/mobileDelivery/MobileInstallLinks") {}

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const isMobileInstallLinkError = Schema.is(MobileInstallLinkError);

const fail = (reason: MobileInstallLinkError["reason"], message: string) =>
  Effect.fail(new MobileInstallLinkError({ reason, message }));

const hashToken = (token: string) => NodeCrypto.createHash("sha256").update(token).digest("hex");

const isExpoHttpsUrl = (raw: string) => {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    (url.hostname === "expo.dev" || url.hostname.endsWith(".expo.dev"))
  );
};

interface LinkRow {
  readonly link_id: string;
  readonly delivery_id: string;
  readonly target_url: string;
  readonly expires_at_ms: number;
  readonly revoked_at_ms: number | null;
  readonly opened_count: number;
  readonly refused_reason: string | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const deliveries = yield* MobileDeliveryStore;
  const artifacts = yield* MobileArtifactStore;

  const store = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error): error is Exclude<E, MobileInstallLinkError> => !isMobileInstallLinkError(error),
        (error) => fail("store", error instanceof Error ? error.message : String(error)),
      ),
    );

  const issue = Effect.fn("MobileInstallLinks.issue")(function* (input: {
    readonly deliveryId: string;
    readonly ttlMs: number;
    readonly targetUrl?: string;
  }) {
    if (
      !Number.isSafeInteger(input.ttlMs) ||
      input.ttlMs <= 0 ||
      input.ttlMs > MAX_INSTALL_LINK_TTL_MS
    ) {
      return yield* fail("invalid_input", "An install link must expire within 7 days.");
    }
    const delivery = yield* deliveries.getDelivery(input.deliveryId);
    if (Option.isNone(delivery)) {
      return yield* fail("not_found", `Delivery ${input.deliveryId} does not exist.`);
    }
    let targetUrl: string;
    if (delivery.value.route === "build") {
      const artifact = yield* artifacts.getBuilt(delivery.value.easBuildId);
      if (Option.isNone(artifact)) {
        return yield* fail(
          "not_found",
          `Build ${delivery.value.easBuildId} has no artifact to install.`,
        );
      }
      targetUrl = artifact.value.artifactUrl;
    } else {
      if (input.targetUrl === undefined || !isExpoHttpsUrl(input.targetUrl)) {
        return yield* fail(
          "invalid_input",
          "An update link needs the HTTPS Expo URL of the update.",
        );
      }
      targetUrl = input.targetUrl;
    }
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const linkId = `mobile-link-${NodeCrypto.randomUUID()}`;
    const now = yield* Clock.currentTimeMillis;
    const expiresAtMs = now + input.ttlMs;
    yield* sql`
      INSERT INTO factory_mobile_install_links
        (link_id, delivery_id, token_sha256, target_url, issued_at_ms, expires_at_ms)
      VALUES (${linkId}, ${input.deliveryId}, ${hashToken(token)}, ${targetUrl}, ${now}, ${expiresAtMs})
    `;
    return { linkId, token, expiresAtMs };
  }, store);

  const resolve = Effect.fn("MobileInstallLinks.resolve")(function* (
    token: string,
    admit?: (deliveryId: string) => Effect.Effect<Option.Option<string>>,
  ) {
    if (!TOKEN_RE.test(token)) return { _tag: "Gone", reason: "unknown" } as const;
    const [row] = yield* sql<LinkRow>`
      SELECT * FROM factory_mobile_install_links WHERE token_sha256 = ${hashToken(token)}
    `;
    if (!row) return { _tag: "Gone", reason: "unknown" } as const;
    if (row.revoked_at_ms !== null) return { _tag: "Gone", reason: "revoked" } as const;
    const now = yield* Clock.currentTimeMillis;
    if (now >= row.expires_at_ms) return { _tag: "Gone", reason: "expired" } as const;
    const refusal = admit ? yield* admit(row.delivery_id) : Option.none();
    if (Option.isSome(refusal)) {
      yield* sql`
        UPDATE factory_mobile_install_links
        SET refused_reason = ${refusal.value}, refused_at_ms = ${now}
        WHERE link_id = ${row.link_id}
      `;
      return { _tag: "Gone", reason: "refused" } as const;
    }
    yield* sql`
      UPDATE factory_mobile_install_links
      SET opened_count = opened_count + 1, last_opened_at_ms = ${now}
      WHERE link_id = ${row.link_id}
    `;
    return {
      _tag: "Redirect",
      targetUrl: row.target_url,
      deliveryId: row.delivery_id,
      linkId: row.link_id,
    } as const;
  }, store);

  const revoke = Effect.fn("MobileInstallLinks.revoke")(function* (linkId: string) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE factory_mobile_install_links
      SET revoked_at_ms = COALESCE(revoked_at_ms, ${now})
      WHERE link_id = ${linkId}
    `;
    const [row] = yield* sql<LinkRow>`
      SELECT * FROM factory_mobile_install_links WHERE link_id = ${linkId}
    `;
    if (!row) return yield* fail("not_found", `Install link ${linkId} does not exist.`);
  }, store);

  const view = Effect.fn("MobileInstallLinks.view")(function* (linkId: string) {
    const [row] = yield* sql<LinkRow>`
      SELECT * FROM factory_mobile_install_links WHERE link_id = ${linkId}
    `;
    if (!row) return yield* fail("not_found", `Install link ${linkId} does not exist.`);
    const delivery = yield* deliveries
      .status(row.delivery_id)
      .pipe(
        Effect.mapError(
          (error) => new MobileInstallLinkError({ reason: "store", message: error.message }),
        ),
      );
    return {
      linkId: row.link_id,
      deliveryId: row.delivery_id,
      expiresAtMs: row.expires_at_ms,
      revoked: row.revoked_at_ms !== null,
      openedCount: row.opened_count,
      refusedReason: row.refused_reason,
      delivery,
    };
  }, store);

  return MobileInstallLinks.of({ issue, resolve, revoke, view });
});

export const layer: Layer.Layer<
  MobileInstallLinks,
  never,
  SqlClient.SqlClient | MobileDeliveryStore | MobileArtifactStore
> = Layer.effect(MobileInstallLinks, make);
