import { APP_URL_SCHEMES } from "./appIdentity.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Device receipts for a mobile delivery. The device is always the caller's session, never an input. */
export const FACTORY_MOBILE_DELIVERY_WS_METHODS = {
  recordReceipt: "factory.mobileDelivery.recordReceipt",
  status: "factory.mobileDelivery.status",
} as const;

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const Revision = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

export const FactoryMobilePlatform = Schema.Literals(["ios", "android"]);
export type FactoryMobilePlatform = typeof FactoryMobilePlatform.Type;

export const FactoryMobileDeliveryRecordReceiptInput = Schema.Struct({
  deliveryId: Id,
  /** Made once per launch on the device; a resend is idempotent. */
  receiptId: Id,
  platform: FactoryMobilePlatform,
  /** Required on an update launch. On an embedded launch, the revision baked into the build if
   * the app has one; null leaves the build tied to a revision only by its build number. */
  runningRevision: Schema.NullOr(Revision),
  /** CFBundleVersion / versionCode of the installed binary. */
  nativeBuildVersion: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  runtimeVersion: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  updateId: Schema.NullOr(Id),
  reportedAtMs: NonNegativeInt,
  /** Bundle id (iOS) or application id (Android) of the running app, read natively. Without it a
   * receipt can still read installed, but the answer says the app could not be identified. */
  appIdentifier: Schema.optionalKey(
    Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  ),
});
export type FactoryMobileDeliveryRecordReceiptInput =
  typeof FactoryMobileDeliveryRecordReceiptInput.Type;

export const FactoryMobileDeliveryStatusInput = Schema.Struct({ deliveryId: Id });
export type FactoryMobileDeliveryStatusInput = typeof FactoryMobileDeliveryStatusInput.Type;

export const FactoryMobileDeviceReceipt = Schema.Struct({
  receiptId: Schema.String,
  platform: FactoryMobilePlatform,
  runningRevision: Schema.NullOr(Schema.String),
  nativeBuildVersion: Schema.String,
  runtimeVersion: Schema.NullOr(Schema.String),
  updateId: Schema.NullOr(Schema.String),
  appIdentifier: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reportedAtMs: Schema.Number,
  receivedAtMs: Schema.Number,
});
export type FactoryMobileDeviceReceipt = typeof FactoryMobileDeviceReceipt.Type;

/** What to fix, most fundamental first: install the delivered build, open its update, or update. */
export const FactoryMobileWrongRevisionCode = Schema.Literals([
  "other_native_build",
  "embedded_bundle",
  "other_revision",
]);
export type FactoryMobileWrongRevisionCode = typeof FactoryMobileWrongRevisionCode.Type;

/** Only a receipt from the intended device reads installed; a link or QR code never does. */
export const FactoryMobileDeliveryStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("not_installed_yet"), reason: Schema.String }),
  Schema.Struct({
    state: Schema.Literal("installed"),
    reason: Schema.String,
    receipt: FactoryMobileDeviceReceipt,
  }),
  Schema.Struct({
    state: Schema.Literal("wrong_revision"),
    reason: Schema.String,
    reasonCode: FactoryMobileWrongRevisionCode,
    receipt: FactoryMobileDeviceReceipt,
  }),
]);
export type FactoryMobileDeliveryStatus = typeof FactoryMobileDeliveryStatus.Type;

export class FactoryMobileDeliveryError extends Schema.TaggedError<FactoryMobileDeliveryError>()(
  "FactoryMobileDeliveryError",
  {
    reason: Schema.Literals(["not_found", "invalid_input", "unavailable"]),
    message: Schema.String,
  },
) {}

/** The app variants' URL schemes (apps/mobile app.config.ts). */
export const FACTORY_DELIVERY_LINK_SCHEMES = APP_URL_SCHEMES;
export type FactoryDeliveryLinkScheme = (typeof FACTORY_DELIVERY_LINK_SCHEMES)[number];

/**
 * Opening this link only makes the phone remember the delivery and report on its next launch.
 * It carries no secret: the server answers only the session the delivery was made for.
 */
export const factoryDeliveryTrackingLink = (input: {
  readonly scheme: FactoryDeliveryLinkScheme;
  readonly environmentId: EnvironmentId;
  readonly deliveryId: string;
}) =>
  `${input.scheme}://factory/delivery?environment=${encodeURIComponent(input.environmentId)}&delivery=${encodeURIComponent(input.deliveryId)}`;

const TRACKING_LINK = new RegExp(
  `^(${FACTORY_DELIVERY_LINK_SCHEMES.join("|")}):\\/\\/factory\\/delivery\\?([^#]*)$`,
);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeDeliveryId = Schema.decodeUnknownOption(Id);

/** Reads a tracking link; any other path, scheme or query key, a secret included, is refused. */
export const parseFactoryDeliveryTrackingLink = (
  link: string,
): { readonly environmentId: EnvironmentId; readonly deliveryId: string } | null => {
  const query = TRACKING_LINK.exec(link)?.[2];
  if (query === undefined) return null;
  const values = new Map<string, string>();
  for (const pair of query.split("&")) {
    const [key, raw, ...rest] = pair.split("=");
    if (key === undefined || raw === undefined || rest.length > 0 || values.has(key)) return null;
    try {
      values.set(key, decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  if (values.size !== 2) return null;
  const environmentId = decodeEnvironmentId(values.get("environment"));
  const deliveryId = decodeDeliveryId(values.get("delivery"));
  return Option.isSome(environmentId) && Option.isSome(deliveryId)
    ? { environmentId: environmentId.value, deliveryId: deliveryId.value }
    : null;
};
