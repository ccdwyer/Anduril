import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MobileArtifactStore } from "./MobileArtifactStore.ts";
import type { MobilePlatform } from "./MobileRuntimePreflight.ts";

export class MobileDeliveryStoreError extends Schema.TaggedError<MobileDeliveryStoreError>()(
  "MobileDeliveryStoreError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "artifact_not_built",
      "not_found",
      "conflict",
      "store",
    ]),
    message: Schema.String,
  },
) {}

export interface MobileDeliveryInput {
  readonly deliveryId: string;
  /** `build`: install this artifact. `update`: open `expectedUpdateId` on the installed client. */
  readonly route: "build" | "update";
  readonly platform: MobilePlatform;
  readonly deviceId: string;
  readonly revision: string;
  readonly easBuildId: string;
  readonly expectedUpdateId: string | null;
  /** Set when an owner or gate approver made the delivery for a request; links need it. */
  readonly binding?: MobileDeliveryBinding;
}

export interface MobileDeliveryBinding {
  readonly requestId: string;
  readonly createdByActorId: string;
  /** The intended device's account, so that person's other sessions can read the delivery. */
  readonly deviceSubject: string;
  /** The device owner's project actor, resolved from the device session when it was made. */
  readonly deviceActorId: string;
}

/** What the running app on a device reports about itself. */
export interface DeviceReceiptInput {
  readonly receiptId: string;
  readonly deviceId: string;
  readonly platform: MobilePlatform;
  /** Revision of the running bundle: required on an update launch; on an embedded launch, the
   * build's revision if the app baked it in, else null (then only the build number ties it). */
  readonly runningRevision: string | null;
  /** CFBundleVersion / versionCode of the installed binary, read natively (survives updates). */
  readonly nativeBuildVersion: string;
  readonly runtimeVersion: string | null;
  readonly updateId: string | null;
  readonly reportedAtMs: number;
  /** Bundle id / application id of the running app; older apps do not send it. */
  readonly appIdentifier?: string | null;
}

export interface DeviceReceipt extends DeviceReceiptInput {
  readonly appIdentifier: string | null;
  readonly receivedAtMs: number;
}

/** What to fix, most fundamental first: install the delivered build, open its update, or update. */
export type WrongRevisionCode = "other_native_build" | "embedded_bundle" | "other_revision";
const WRONG_REVISION_PRIORITY: ReadonlyArray<WrongRevisionCode> = [
  "other_native_build",
  "embedded_bundle",
  "other_revision",
];

export type MobileDeliveryStatus =
  | { readonly state: "not_installed_yet"; readonly reason: string }
  | { readonly state: "installed"; readonly receipt: DeviceReceipt; readonly reason: string }
  | {
      readonly state: "wrong_revision";
      readonly receipt: DeviceReceipt;
      readonly reason: string;
      readonly reasonCode: WrongRevisionCode;
    };

export class MobileDeliveryStore extends Context.Service<
  MobileDeliveryStore,
  {
    readonly createDelivery: (
      input: MobileDeliveryInput,
    ) => Effect.Effect<void, MobileDeliveryStoreError>;
    readonly recordReceipt: (
      deliveryId: string,
      receipt: DeviceReceiptInput,
    ) => Effect.Effect<void, MobileDeliveryStoreError>;
    /** Installed only from a receipt by the intended device; a link or QR never changes this. */
    readonly status: (
      deliveryId: string,
    ) => Effect.Effect<MobileDeliveryStatus, MobileDeliveryStoreError>;
    readonly getDelivery: (
      deliveryId: string,
    ) => Effect.Effect<Option.Option<MobileDeliveryInput>, MobileDeliveryStoreError>;
  }
>()("t3/factory/mobileDelivery/MobileDeliveryStore") {}

const REVISION_RE = /^[0-9a-f]{40}$/;
// Receipts rank by when the device reported them, so a clock far ahead would pin the answer.
const MAX_DEVICE_CLOCK_AHEAD_MS = 5 * 60 * 1_000;

const isMobileDeliveryStoreError = Schema.is(MobileDeliveryStoreError);

const fail = (reason: MobileDeliveryStoreError["reason"], message: string) =>
  Effect.fail(new MobileDeliveryStoreError({ reason, message }));

interface DeliveryRow {
  readonly delivery_id: string;
  readonly route: "build" | "update";
  readonly platform: MobilePlatform;
  readonly device_id: string;
  readonly revision: string;
  readonly eas_build_id: string;
  readonly expected_update_id: string | null;
  readonly request_id: string | null;
  readonly created_by_actor_id: string | null;
  readonly device_subject: string | null;
  readonly device_actor_id: string | null;
}

interface ReceiptRow {
  readonly receipt_id: string;
  readonly delivery_id: string;
  readonly device_id: string;
  readonly platform: MobilePlatform;
  readonly running_revision: string | null;
  readonly native_build_version: string;
  readonly runtime_version: string | null;
  readonly update_id: string | null;
  readonly app_identifier: string | null;
  readonly reported_at_ms: number;
  readonly received_at_ms: number;
}

const toDelivery = (row: DeliveryRow): MobileDeliveryInput => ({
  deliveryId: row.delivery_id,
  route: row.route,
  platform: row.platform,
  deviceId: row.device_id,
  revision: row.revision,
  easBuildId: row.eas_build_id,
  expectedUpdateId: row.expected_update_id,
  ...(row.request_id !== null &&
  row.created_by_actor_id !== null &&
  row.device_subject !== null &&
  row.device_actor_id !== null
    ? {
        binding: {
          requestId: row.request_id,
          createdByActorId: row.created_by_actor_id,
          deviceSubject: row.device_subject,
          deviceActorId: row.device_actor_id,
        },
      }
    : {}),
});

const sameBinding = (a?: MobileDeliveryBinding, b?: MobileDeliveryBinding) =>
  a?.requestId === b?.requestId &&
  a?.createdByActorId === b?.createdByActorId &&
  a?.deviceSubject === b?.deviceSubject &&
  a?.deviceActorId === b?.deviceActorId;

const toReceipt = (row: ReceiptRow): DeviceReceipt => ({
  receiptId: row.receipt_id,
  deviceId: row.device_id,
  platform: row.platform,
  runningRevision: row.running_revision,
  nativeBuildVersion: row.native_build_version,
  runtimeVersion: row.runtime_version,
  updateId: row.update_id,
  appIdentifier: row.app_identifier,
  reportedAtMs: row.reported_at_ms,
  receivedAtMs: row.received_at_ms,
});

const short = (revision: string) => revision.slice(0, 12);

/** Our artifacts that carry the build number the device reported. */
export type InstalledBuildMatch =
  | {
      readonly _tag: "one";
      readonly easBuildId: string;
      readonly revision: string;
      readonly appIdentifier: string | null;
    }
  | { readonly _tag: "none" }
  | { readonly _tag: "ambiguous"; readonly profiles: ReadonlyArray<string> };

/** Pure rule: what the latest receipt from the intended device says about a delivery. */
export function deliveryStatusFrom(
  delivery: MobileDeliveryInput,
  latest: DeviceReceipt | null,
  installed: InstalledBuildMatch,
): MobileDeliveryStatus {
  if (latest === null) {
    return {
      state: "not_installed_yet",
      reason: `Not installed yet: the intended device has not reported running revision ${short(delivery.revision)}. Sending a link or QR code does not count.`,
    };
  }
  const problems: Array<{ readonly text: string; readonly code: WrongRevisionCode }> = [];
  const problem = (code: WrongRevisionCode, text: string) => problems.push({ code, text });
  let running: string | null = latest.runningRevision;
  const tiedByNumberOnly = latest.updateId === null && running === null;
  if (installed._tag === "none") {
    problem(
      "other_native_build",
      `its build was not produced by this factory (no build of ours has build number ${latest.nativeBuildVersion})`,
    );
  } else if (installed._tag === "ambiguous") {
    problem(
      "other_native_build",
      `the installed build cannot be identified: build number shared by several builds: turn on autoIncrement for the ${installed.profiles.join(", ")} profile (build number ${latest.nativeBuildVersion})`,
    );
  } else {
    if (installed.easBuildId !== delivery.easBuildId) {
      problem("other_native_build", `its installed build is ${installed.easBuildId}`);
    } else if (
      latest.appIdentifier !== null &&
      installed.appIdentifier !== null &&
      latest.appIdentifier !== installed.appIdentifier
    ) {
      problem(
        "other_native_build",
        `the app that reported is ${latest.appIdentifier}, while the delivered build is ${installed.appIdentifier}`,
      );
    }
    if (latest.updateId === null) {
      if (running !== null && running !== installed.revision) {
        problem(
          "other_revision",
          `it reports revision ${short(running)} from build ${installed.easBuildId}, which was made from ${short(installed.revision)}`,
        );
      }
      running ??= installed.revision;
    }
  }
  if (latest.updateId !== null && running === null) {
    problem("other_revision", `it did not report the revision of update ${latest.updateId}`);
  }
  if (running !== null && running !== delivery.revision) {
    problem("other_revision", `it runs revision ${short(running)}`);
  }
  if (delivery.route === "update" && latest.updateId !== delivery.expectedUpdateId) {
    if (latest.updateId === null) {
      problem("embedded_bundle", "it runs the client's embedded bundle, not the update");
    } else {
      problem("other_revision", `it runs update ${latest.updateId}`);
    }
  }
  if (problems.length > 0) {
    const codes = new Set(problems.map((entry) => entry.code));
    return {
      state: "wrong_revision",
      receipt: latest,
      reasonCode: WRONG_REVISION_PRIORITY.find((code) => codes.has(code))!,
      reason: `The device reported, but ${problems.map((entry) => entry.text).join(" and ")}; expected revision ${short(delivery.revision)} on build ${delivery.easBuildId}${delivery.route === "update" ? ` with update ${delivery.expectedUpdateId}` : ""}.`,
    };
  }
  const unidentified =
    installed._tag !== "one" || latest.appIdentifier === null
      ? " The app could not be identified: the device did not report its bundle or application id."
      : installed.appIdentifier === null
        ? " The app could not be identified: EAS did not record the delivered build's bundle or application id."
        : "";
  return {
    state: "installed",
    receipt: latest,
    reason:
      (tiedByNumberOnly
        ? `Installed: the intended device reported build ${latest.nativeBuildVersion}, our build of revision ${short(delivery.revision)}. The build could not be tied to a revision by anything but its build number.`
        : `Installed: the intended device reported running revision ${short(delivery.revision)}.`) +
      unidentified,
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const artifacts = yield* MobileArtifactStore;

  const store = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error): error is Exclude<E, MobileDeliveryStoreError> =>
          !isMobileDeliveryStoreError(error),
        (error) => fail("store", error instanceof Error ? error.message : String(error)),
      ),
    );

  const readDelivery = (deliveryId: string) =>
    sql<DeliveryRow>`
      SELECT * FROM factory_mobile_deliveries WHERE delivery_id = ${deliveryId}
    `.pipe(Effect.map((rows) => rows[0]));

  const createDelivery = Effect.fn("MobileDeliveryStore.createDelivery")(function* (
    input: MobileDeliveryInput,
  ) {
    if (
      input.deliveryId.trim() === "" ||
      input.deviceId.trim() === "" ||
      !REVISION_RE.test(input.revision) ||
      (input.route === "update") !==
        (input.expectedUpdateId !== null && input.expectedUpdateId.trim() !== "") ||
      (input.binding !== undefined &&
        [
          input.binding.requestId,
          input.binding.createdByActorId,
          input.binding.deviceSubject,
          input.binding.deviceActorId,
        ].some((value) => value.trim() === ""))
    ) {
      return yield* fail(
        "invalid_input",
        "A delivery needs an id, the intended device, a full revision, and an update id exactly when it delivers an update.",
      );
    }
    const artifact = yield* artifacts.getBuilt(input.easBuildId);
    if (Option.isNone(artifact)) {
      return yield* fail(
        "artifact_not_built",
        `Build ${input.easBuildId} has no verified artifact, so it cannot be delivered.`,
      );
    }
    if (
      artifact.value.platform !== input.platform ||
      (input.route === "build" && artifact.value.revision !== input.revision)
    ) {
      return yield* fail(
        "invalid_input",
        `Build ${input.easBuildId} is a ${artifact.value.platform} artifact of revision ${short(artifact.value.revision)}; it cannot deliver this ${input.platform} revision ${short(input.revision)}.`,
      );
    }
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO factory_mobile_deliveries
        (delivery_id, route, platform, device_id, revision, eas_build_id, expected_update_id,
         request_id, created_by_actor_id, device_subject, device_actor_id, created_at_ms)
      VALUES (${input.deliveryId}, ${input.route}, ${input.platform}, ${input.deviceId},
              ${input.revision}, ${input.easBuildId}, ${input.expectedUpdateId},
              ${input.binding?.requestId ?? null}, ${input.binding?.createdByActorId ?? null},
              ${input.binding?.deviceSubject ?? null}, ${input.binding?.deviceActorId ?? null},
              ${now})
      ON CONFLICT (delivery_id) DO NOTHING
    `;
    const row = yield* readDelivery(input.deliveryId);
    const stored = row ? toDelivery(row) : undefined;
    if (
      !stored ||
      stored.route !== input.route ||
      stored.platform !== input.platform ||
      stored.deviceId !== input.deviceId ||
      stored.revision !== input.revision ||
      stored.easBuildId !== input.easBuildId ||
      stored.expectedUpdateId !== input.expectedUpdateId ||
      !sameBinding(stored.binding, input.binding)
    ) {
      return yield* fail(
        "conflict",
        `Delivery ${input.deliveryId} already exists with other details.`,
      );
    }
  }, store);

  const recordReceipt = Effect.fn("MobileDeliveryStore.recordReceipt")(function* (
    deliveryId: string,
    receipt: DeviceReceiptInput,
  ) {
    if (
      receipt.receiptId.trim() === "" ||
      receipt.deviceId.trim() === "" ||
      receipt.nativeBuildVersion.trim() === "" ||
      (receipt.runningRevision !== null && !REVISION_RE.test(receipt.runningRevision)) ||
      !Number.isSafeInteger(receipt.reportedAtMs) ||
      receipt.reportedAtMs < 0
    ) {
      return yield* fail(
        "invalid_input",
        "A device receipt needs its id, device and native build number, and a full revision when it runs an update.",
      );
    }
    if (!(yield* readDelivery(deliveryId))) {
      return yield* fail("not_found", `Delivery ${deliveryId} does not exist.`);
    }
    const appIdentifier = receipt.appIdentifier?.trim() || null;
    const now = yield* Clock.currentTimeMillis;
    if (receipt.reportedAtMs > now + MAX_DEVICE_CLOCK_AHEAD_MS) {
      return yield* fail(
        "invalid_input",
        "The device clock is ahead of the server. Set the device's date and time automatically, then open the app again.",
      );
    }
    yield* sql`
      INSERT INTO factory_mobile_device_receipts
        (receipt_id, delivery_id, device_id, platform, running_revision, native_build_version,
         runtime_version, update_id, app_identifier, reported_at_ms, received_at_ms)
      VALUES (${receipt.receiptId}, ${deliveryId}, ${receipt.deviceId}, ${receipt.platform},
              ${receipt.runningRevision}, ${receipt.nativeBuildVersion}, ${receipt.runtimeVersion},
              ${receipt.updateId}, ${appIdentifier}, ${receipt.reportedAtMs}, ${now})
      ON CONFLICT (receipt_id) DO NOTHING
    `;
    const [stored] = yield* sql<ReceiptRow>`
      SELECT * FROM factory_mobile_device_receipts WHERE receipt_id = ${receipt.receiptId}
    `;
    if (
      !stored ||
      stored.delivery_id !== deliveryId ||
      stored.device_id !== receipt.deviceId ||
      stored.platform !== receipt.platform ||
      stored.running_revision !== receipt.runningRevision ||
      stored.native_build_version !== receipt.nativeBuildVersion ||
      stored.runtime_version !== receipt.runtimeVersion ||
      stored.update_id !== receipt.updateId ||
      stored.app_identifier !== appIdentifier ||
      stored.reported_at_ms !== receipt.reportedAtMs
    ) {
      return yield* fail(
        "conflict",
        `Receipt ${receipt.receiptId} was already recorded with other details.`,
      );
    }
  }, store);

  const status = Effect.fn("MobileDeliveryStore.status")(function* (deliveryId: string) {
    const row = yield* readDelivery(deliveryId);
    if (!row) return yield* fail("not_found", `Delivery ${deliveryId} does not exist.`);
    const [latest] = yield* sql<ReceiptRow>`
      SELECT * FROM factory_mobile_device_receipts
      WHERE delivery_id = ${deliveryId} AND device_id = ${row.device_id} AND platform = ${row.platform}
      ORDER BY reported_at_ms DESC, seq DESC
      LIMIT 1
    `;
    const matches = latest
      ? yield* artifacts.findByBuildVersion({
          platform: row.platform,
          appBuildVersion: latest.native_build_version,
        })
      : [];
    const [only] = matches;
    return deliveryStatusFrom(
      toDelivery(row),
      latest ? toReceipt(latest) : null,
      only === undefined
        ? { _tag: "none" }
        : matches.length > 1
          ? { _tag: "ambiguous", profiles: [...new Set(matches.map((m) => m.profile))].sort() }
          : {
              _tag: "one",
              easBuildId: only.easBuildId,
              revision: only.revision,
              appIdentifier: only.appIdentifier,
            },
    );
  }, store);

  const getDelivery = Effect.fn("MobileDeliveryStore.getDelivery")(function* (deliveryId: string) {
    const row = yield* readDelivery(deliveryId);
    return Option.map(Option.fromNullishOr(row), toDelivery);
  }, store);

  return MobileDeliveryStore.of({ createDelivery, recordReceipt, status, getDelivery });
});

export const layer: Layer.Layer<
  MobileDeliveryStore,
  never,
  SqlClient.SqlClient | MobileArtifactStore
> = Layer.effect(MobileDeliveryStore, make);
