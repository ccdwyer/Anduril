import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryMobileDeliveryError,
  type FactoryMobileDeliveryStatus,
} from "@t3tools/contracts/factoryMobileDelivery";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { MobileArtifactStore, layer as artifactStoreLayer } from "./MobileArtifactStore.ts";
import { MobileDeliveryProof } from "./MobileDeliveryPorts.ts";
import {
  MobileDeliveryStore,
  layer as deliveryStoreLayer,
  type DeviceReceiptInput,
  type MobileDeliveryStatus,
  type MobileDeliveryStoreError,
} from "./MobileDeliveryStore.ts";
import { MobileInstallLinks, layer as installLinksLayer } from "./MobileInstallLinks.ts";

export const MobileDeliveryGatewayError = FactoryMobileDeliveryError;
export type MobileDeliveryGatewayError = FactoryMobileDeliveryError;

/** What the app sends. It names no device: the device is the authenticated session. */
export type DeviceReceiptRequest = Omit<DeviceReceiptInput, "deviceId"> & {
  readonly deliveryId: string;
};

export interface MobileDeliverySession {
  readonly sessionId: AuthSessionId;
}

export interface InstallLinkResponse {
  readonly status: 302 | 404 | 503;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export class MobileDeliveryGateway extends Context.Service<
  MobileDeliveryGateway,
  {
    readonly recordDeviceReceipt: (
      input: DeviceReceiptRequest,
      session: MobileDeliverySession,
    ) => Effect.Effect<FactoryMobileDeliveryStatus, MobileDeliveryGatewayError>;
    readonly deliveryStatus: (
      input: { readonly deliveryId: string },
      session: MobileDeliverySession,
    ) => Effect.Effect<FactoryMobileDeliveryStatus, MobileDeliveryGatewayError>;
    /** For the public link route: never reveals whether a token exists. */
    readonly openInstallLink: (token: string) => Effect.Effect<InstallLinkResponse>;
  }
>()("t3/factory/mobileDelivery/MobileDeliveryRuntime/MobileDeliveryGateway") {}

const NO_DELIVERY = "There is no delivery for this device.";
const LINK_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" } as const;
const LINK_GONE: InstallLinkResponse = {
  status: 404,
  headers: { ...LINK_HEADERS, "content-type": "text/plain; charset=utf-8" },
  body: "This install link is not available. Ask for a new link.",
};
const LINK_UNAVAILABLE: InstallLinkResponse = {
  status: 503,
  headers: { ...LINK_HEADERS, "content-type": "text/plain; charset=utf-8" },
  body: "Install links are unavailable right now. Try again shortly.",
};

const unavailable = () =>
  new MobileDeliveryGatewayError({
    reason: "unavailable",
    message: "Mobile delivery is unavailable right now. Try again shortly.",
  });

const fromStoreError = (error: MobileDeliveryStoreError) =>
  error.reason === "invalid_input" || error.reason === "conflict"
    ? new MobileDeliveryGatewayError({ reason: "invalid_input", message: error.message })
    : error.reason === "not_found"
      ? new MobileDeliveryGatewayError({ reason: "not_found", message: NO_DELIVERY })
      : unavailable();

/** The wire view leaves out the device id: it is the caller's own session. */
export const toWireStatus = (status: MobileDeliveryStatus): FactoryMobileDeliveryStatus => {
  if (status.state === "not_installed_yet") return status;
  const { deviceId: _deviceId, ...receipt } = status.receipt;
  return status.state === "installed"
    ? { state: status.state, reason: status.reason, receipt }
    : { state: status.state, reason: status.reason, reasonCode: status.reasonCode, receipt };
};

const makeGateway = Effect.gen(function* () {
  const deliveries = yield* MobileDeliveryStore;
  const artifacts = yield* MobileArtifactStore;
  const links = yield* MobileInstallLinks;
  const proof = yield* Effect.serviceOption(MobileDeliveryProof);

  /** A link works only while its build reads verified: checked again at every open. */
  const openRefusal = Effect.fn("MobileDeliveryGateway.openRefusal")(
    function* (deliveryId: string) {
      if (Option.isNone(proof)) {
        return Option.some("Proof cannot be checked on this server, so its links stay closed.");
      }
      const delivery = yield* deliveries.getDelivery(deliveryId);
      if (Option.isNone(delivery) || delivery.value.binding === undefined) {
        return Option.some("The delivery was not made for a verified request.");
      }
      const artifact = yield* artifacts.getBuilt(delivery.value.easBuildId);
      if (Option.isNone(artifact)) {
        return Option.some(`Build ${delivery.value.easBuildId} has no finished artifact.`);
      }
      const verdict = yield* proof.value.currentVerdict({
        requestId: delivery.value.binding.requestId,
        artifact: artifact.value,
        viewerActorId: delivery.value.binding.createdByActorId,
      });
      return verdict.verified
        ? Option.none<string>()
        : Option.some(`The build no longer reads verified: ${verdict.reason}`);
    },
    Effect.orElseSucceed(() => Option.some("The build's proof could not be read.")),
  );

  const deliveryForSession = Effect.fn("MobileDeliveryGateway.deliveryForSession")(function* (
    deliveryId: string,
    session: MobileDeliverySession,
  ) {
    const delivery = yield* deliveries
      .getDelivery(deliveryId)
      .pipe(Effect.mapError(fromStoreError));
    if (Option.isNone(delivery) || delivery.value.deviceId !== session.sessionId) {
      return yield* new MobileDeliveryGatewayError({ reason: "not_found", message: NO_DELIVERY });
    }
    return delivery.value;
  });

  const recordDeviceReceipt = Effect.fn("MobileDeliveryGateway.recordDeviceReceipt")(function* (
    input: DeviceReceiptRequest,
    session: MobileDeliverySession,
  ) {
    const delivery = yield* deliveryForSession(input.deliveryId, session);
    yield* deliveries
      .recordReceipt(delivery.deliveryId, {
        receiptId: input.receiptId,
        deviceId: session.sessionId,
        platform: input.platform,
        runningRevision: input.runningRevision,
        nativeBuildVersion: input.nativeBuildVersion,
        runtimeVersion: input.runtimeVersion,
        updateId: input.updateId,
        appIdentifier: input.appIdentifier ?? null,
        reportedAtMs: input.reportedAtMs,
      })
      .pipe(Effect.mapError(fromStoreError));
    return toWireStatus(
      yield* deliveries.status(delivery.deliveryId).pipe(Effect.mapError(fromStoreError)),
    );
  });

  const deliveryStatus = Effect.fn("MobileDeliveryGateway.deliveryStatus")(function* (
    input: { readonly deliveryId: string },
    session: MobileDeliverySession,
  ) {
    const delivery = yield* deliveryForSession(input.deliveryId, session);
    return toWireStatus(
      yield* deliveries.status(delivery.deliveryId).pipe(Effect.mapError(fromStoreError)),
    );
  });

  const openInstallLink = Effect.fn("MobileDeliveryGateway.openInstallLink")(function* (
    token: string,
  ) {
    const resolved = yield* links.resolve(token, openRefusal).pipe(Effect.option);
    if (Option.isNone(resolved)) return LINK_UNAVAILABLE;
    if (resolved.value._tag !== "Redirect") return LINK_GONE;
    return {
      status: 302,
      headers: { ...LINK_HEADERS, location: resolved.value.targetUrl },
      body: "",
    } satisfies InstallLinkResponse;
  });

  return MobileDeliveryGateway.of({ recordDeviceReceipt, deliveryStatus, openInstallLink });
});

const layerStores = installLinksLayer.pipe(
  Layer.provideMerge(deliveryStoreLayer),
  Layer.provideMerge(artifactStoreLayer),
);

export const layer: Layer.Layer<
  MobileArtifactStore | MobileDeliveryStore | MobileInstallLinks | MobileDeliveryGateway,
  never,
  SqlClient.SqlClient
> = Layer.effect(MobileDeliveryGateway, makeGateway).pipe(Layer.provideMerge(layerStores));
