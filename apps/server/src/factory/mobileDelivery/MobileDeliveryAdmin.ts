import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { FactoryMobileDeliveryStatus } from "@t3tools/contracts/factoryMobileDelivery";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { MobileArtifactStore } from "./MobileArtifactStore.ts";
import { MobileDeliveryProof, MobileDeviceDirectory } from "./MobileDeliveryPorts.ts";
import { toWireStatus } from "./MobileDeliveryRuntime.ts";
import { MobileDeliveryStore, type MobileDeliveryInput } from "./MobileDeliveryStore.ts";
import { MobileInstallLinks, type MobileInstallLinkError } from "./MobileInstallLinks.ts";

export class MobileDeliveryAdminError extends Schema.TaggedError<MobileDeliveryAdminError>()(
  "MobileDeliveryAdminError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "not_verified",
      "invalid_input",
      "unavailable",
    ]),
    message: Schema.String,
  },
) {}

export interface MobileDeliveryAdminSession {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

/** Shown wherever a link is issued or revoked: the redirect lands on a permanent EAS URL. */
export const INSTALL_LINK_REUSE_NOTICE =
  "Anyone who already opened this link can download the build again, even after it expires or is revoked.";

export class MobileDeliveryAdmin extends Context.Service<
  MobileDeliveryAdmin,
  {
    /** Owner or gate approver of the request's project; the build's proof must read verified. */
    readonly createDelivery: (
      input: {
        readonly deliveryId: string;
        readonly requestId: string;
        readonly easBuildId: string;
        readonly route: "build" | "update";
        readonly expectedUpdateId: string | null;
        readonly deviceSessionId: AuthSessionId;
      },
      session: MobileDeliveryAdminSession,
    ) => Effect.Effect<void, MobileDeliveryAdminError>;
    /** Same role; the build's proof is checked again now, not trusted from creation. */
    readonly issueLink: (
      input: { readonly deliveryId: string; readonly ttlMs: number },
      session: MobileDeliveryAdminSession,
    ) => Effect.Effect<
      {
        readonly linkId: string;
        readonly token: string;
        readonly expiresAtMs: number;
        readonly notice: string;
      },
      MobileDeliveryAdminError
    >;
    /** Same role; always allowed, whatever the proof says now, so a bad link can be taken back. */
    readonly revokeLink: (
      input: { readonly linkId: string },
      session: MobileDeliveryAdminSession,
    ) => Effect.Effect<{ readonly notice: string }, MobileDeliveryAdminError>;
    /**
     * The intended device, that person's other sessions, and project members who may read the
     * request see the status; everyone else gets the same not_found as an unknown delivery.
     */
    readonly deliveryStatus: (
      input: { readonly deliveryId: string },
      session: MobileDeliveryAdminSession,
    ) => Effect.Effect<FactoryMobileDeliveryStatus, MobileDeliveryAdminError>;
  }
>()("t3/factory/mobileDelivery/MobileDeliveryAdmin") {}

// One message for "hidden" and "does not exist", so a refusal says nothing about what exists.
const NOT_FOUND = "There is no such request, delivery or link.";

const fail = (reason: MobileDeliveryAdminError["reason"], message: string) =>
  new MobileDeliveryAdminError({ reason, message });
const notFound = () => fail("not_found", NOT_FOUND);
const unavailable = () =>
  fail("unavailable", "Mobile delivery is unavailable right now. Try again shortly.");

const MAX_ID_LENGTH = 128;
const validId = (value: string) => value.trim() !== "" && value.length <= MAX_ID_LENGTH;

const make = Effect.gen(function* () {
  const roles = yield* ProjectRolePort;
  const proof = yield* MobileDeliveryProof;
  const devices = yield* MobileDeviceDirectory;
  const artifacts = yield* MobileArtifactStore;
  const deliveries = yield* MobileDeliveryStore;
  const links = yield* MobileInstallLinks;

  const fromLinkError = (error: MobileInstallLinkError) =>
    error.reason === "invalid_input"
      ? fail("invalid_input", error.message)
      : error.reason === "not_found"
        ? notFound()
        : unavailable();

  /** Owner or gate approver of the request's project; a non-member cannot tell it exists. */
  const requireDeliverer = Effect.fn("MobileDeliveryAdmin.requireDeliverer")(function* (
    requestId: string,
    session: MobileDeliveryAdminSession,
  ) {
    const typedRequestId = FactoryRequestId.make(requestId);
    const actor = yield* roles.resolveActor(session).pipe(Effect.mapError(unavailable));
    const project = yield* roles
      .getProjectForRequest(typedRequestId)
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(actor) || Option.isNone(project)) return yield* notFound();
    const member = yield* roles
      .canAccessRequest(actor.value.actorId, typedRequestId, "read_request")
      .pipe(Effect.mapError(unavailable));
    if (!member) return yield* notFound();
    const held = actor.value.rolesByProject[project.value] ?? [];
    if (!held.includes("owner") && !held.includes("gate_approver")) {
      return yield* fail(
        "not_permitted",
        "Only an owner or gate approver of this project can deliver builds to devices.",
      );
    }
    return actor.value.actorId;
  });

  const requireVerified = Effect.fn("MobileDeliveryAdmin.requireVerified")(function* (
    requestId: string,
    easBuildId: string,
    viewerActorId: string,
  ) {
    const artifact = yield* artifacts.getBuilt(easBuildId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(artifact)) {
      return yield* fail("invalid_input", `Build ${easBuildId} has no finished artifact.`);
    }
    const candidate = yield* proof.candidateRevision(requestId);
    if (Option.isNone(candidate) || candidate.value !== artifact.value.revision) {
      return yield* fail(
        "not_verified",
        `Build ${easBuildId} is not the request's current verified candidate.`,
      );
    }
    const verdict = yield* proof.currentVerdict({
      requestId,
      artifact: artifact.value,
      viewerActorId,
    });
    if (!verdict.verified) {
      return yield* fail("not_verified", `Build ${easBuildId} is not verified: ${verdict.reason}`);
    }
    return artifact.value;
  });

  /** The device session's project actor, if that person may read the request. */
  const deviceOwnerActor = Effect.fn("MobileDeliveryAdmin.deviceOwnerActor")(function* (
    sessionId: AuthSessionId,
    device: { readonly subject: string; readonly scopes: ReadonlyArray<AuthEnvironmentScope> },
    requestId: string,
  ) {
    const deviceSession = { sessionId, subject: device.subject, scopes: device.scopes };
    const actor = yield* roles.resolveActor(deviceSession).pipe(
      Effect.catchTags({
        ProjectRoleError: (error) =>
          error.reason === "not_permitted" ? Effect.succeedNone : Effect.fail(unavailable()),
      }),
    );
    if (Option.isNone(actor)) return Option.none<string>();
    const member = yield* roles
      .canAccessRequest(actor.value.actorId, FactoryRequestId.make(requestId), "read_request")
      .pipe(Effect.mapError(unavailable));
    return member ? Option.some<string>(actor.value.actorId) : Option.none<string>();
  });

  const boundDelivery = Effect.fn("MobileDeliveryAdmin.boundDelivery")(function* (
    deliveryId: string,
  ) {
    const delivery = yield* deliveries.getDelivery(deliveryId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(delivery) || delivery.value.binding === undefined) {
      return yield* notFound();
    }
    return { ...delivery.value, binding: delivery.value.binding };
  });

  const createDelivery = Effect.fn("MobileDeliveryAdmin.createDelivery")(function* (
    input: Parameters<MobileDeliveryAdmin["Service"]["createDelivery"]>[0],
    session: MobileDeliveryAdminSession,
  ) {
    if (!validId(input.deliveryId) || !validId(input.requestId) || !validId(input.easBuildId)) {
      return yield* fail("invalid_input", "A delivery needs its id, request and EAS build.");
    }
    const actorId = yield* requireDeliverer(input.requestId, session);
    if (input.route !== "build") {
      return yield* fail(
        "invalid_input",
        "Updates cannot be delivered yet: nothing ties an update to a verified build. Deliver the build instead.",
      );
    }
    const device = yield* devices.lookup(input.deviceSessionId);
    if (Option.isNone(device) || !device.value.mobile) {
      return yield* fail(
        "invalid_input",
        "Choose a phone or tablet that is signed in to this server as the device.",
      );
    }
    const deviceMember = yield* deviceOwnerActor(
      input.deviceSessionId,
      device.value,
      input.requestId,
    );
    if (Option.isNone(deviceMember)) {
      return yield* fail(
        "invalid_input",
        "The device's owner is not a member of this project, so builds cannot be delivered to it.",
      );
    }
    const artifact = yield* requireVerified(input.requestId, input.easBuildId, actorId);
    const delivery: MobileDeliveryInput = {
      deliveryId: input.deliveryId,
      route: "build",
      platform: artifact.platform,
      deviceId: input.deviceSessionId,
      revision: artifact.revision,
      easBuildId: artifact.easBuildId,
      expectedUpdateId: null,
      binding: {
        requestId: input.requestId,
        createdByActorId: actorId,
        deviceSubject: device.value.subject,
        deviceActorId: deviceMember.value,
      },
    };
    yield* deliveries
      .createDelivery(delivery)
      .pipe(
        Effect.mapError((error) =>
          error.reason === "store" ? unavailable() : fail("invalid_input", error.message),
        ),
      );
  });

  const issueLink = Effect.fn("MobileDeliveryAdmin.issueLink")(function* (
    input: { readonly deliveryId: string; readonly ttlMs: number },
    session: MobileDeliveryAdminSession,
  ) {
    const delivery = yield* boundDelivery(input.deliveryId);
    const actorId = yield* requireDeliverer(delivery.binding.requestId, session);
    yield* requireVerified(delivery.binding.requestId, delivery.easBuildId, actorId);
    const link = yield* links
      .issue({ deliveryId: delivery.deliveryId, ttlMs: input.ttlMs })
      .pipe(Effect.mapError(fromLinkError));
    return { ...link, notice: INSTALL_LINK_REUSE_NOTICE };
  });

  const revokeLink = Effect.fn("MobileDeliveryAdmin.revokeLink")(function* (
    input: { readonly linkId: string },
    session: MobileDeliveryAdminSession,
  ) {
    const link = yield* links.view(input.linkId).pipe(Effect.mapError(fromLinkError));
    const delivery = yield* boundDelivery(link.deliveryId);
    yield* requireDeliverer(delivery.binding.requestId, session);
    yield* links.revoke(link.linkId).pipe(Effect.mapError(fromLinkError));
    return { notice: INSTALL_LINK_REUSE_NOTICE };
  });

  const deliveryStatus = Effect.fn("MobileDeliveryAdmin.deliveryStatus")(function* (
    input: { readonly deliveryId: string },
    session: MobileDeliveryAdminSession,
  ) {
    const delivery = yield* deliveries
      .getDelivery(input.deliveryId)
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(delivery)) return yield* notFound();
    const { deviceId, binding } = delivery.value;
    const allowed =
      deviceId === session.sessionId ||
      (binding !== undefined && binding.deviceSubject === session.subject) ||
      (binding !== undefined &&
        (yield* canReadRequest(binding.requestId, session).pipe(Effect.mapError(unavailable))));
    if (!allowed) return yield* notFound();
    return toWireStatus(
      yield* deliveries.status(delivery.value.deliveryId).pipe(Effect.mapError(unavailable)),
    );
  });

  const canReadRequest = Effect.fn("MobileDeliveryAdmin.canReadRequest")(function* (
    requestId: string,
    session: MobileDeliveryAdminSession,
  ) {
    const actor = yield* roles.resolveActor(session);
    if (Option.isNone(actor)) return false;
    return yield* roles.canAccessRequest(
      SteeringAuthorId.make(actor.value.actorId),
      FactoryRequestId.make(requestId),
      "read_request",
    );
  });

  return MobileDeliveryAdmin.of({ createDelivery, issueLink, revokeLink, deliveryStatus });
});

export const layer: Layer.Layer<
  MobileDeliveryAdmin,
  never,
  | ProjectRolePort
  | MobileDeliveryProof
  | MobileDeviceDirectory
  | MobileArtifactStore
  | MobileDeliveryStore
  | MobileInstallLinks
> = Layer.effect(MobileDeliveryAdmin, make);
