import { assert, it } from "@effect/vitest";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { MobileArtifactStore } from "./MobileArtifactStore.ts";
import {
  layer as adminLayer,
  INSTALL_LINK_REUSE_NOTICE,
  MobileDeliveryAdmin,
  type MobileDeliveryAdminSession,
} from "./MobileDeliveryAdmin.ts";
import {
  MobileDeliveryProof,
  MobileDeviceDirectory,
  type MobileBuildVerdict,
} from "./MobileDeliveryPorts.ts";
import { withMobileDelivery } from "./MobileDelivery.testFixtures.ts";
import { MobileDeliveryGateway } from "./MobileDeliveryRuntime.ts";
import { MobileInstallLinks } from "./MobileInstallLinks.ts";

const REVISION = "5".repeat(40);
const OLD_REVISION = "6".repeat(40);
const PROJECT = ProjectId.make("project-1");
const HOUR = 60 * 60 * 1_000;

const session = (sessionId: string, subject: string): MobileDeliveryAdminSession => ({
  sessionId: AuthSessionId.make(sessionId),
  subject,
  scopes: [],
});
const owner = session("s-owner", "olive");
const approver = session("s-approver", "gina");
const developer = session("s-developer", "dev");
const outsider = session("s-outsider", "otto");
// Known to the server as the owner of another project, with no access to this request.
const stranger = session("s-stranger", "stranger");
const OTHER_PROJECT = ProjectId.make("project-2");
const phone = session("s-phone", "alex");
const alexDesktop = session("s-alex-desktop", "alex");

const INITIAL_MEMBERS: Record<string, ReadonlyArray<FactoryProjectRole>> = {
  olive: ["owner"],
  gina: ["gate_approver"],
  dev: ["developer"],
  alex: ["pm"],
};
// Tests change membership mid-test; withAdmin resets it.
const MEMBERS: Record<string, ReadonlyArray<FactoryProjectRole>> = { ...INITIAL_MEMBERS };

// The fake keys actors by subject: each test person signs in as their own actor.
const principalFor = (actorId: string) =>
  actorId === stranger.subject
    ? Option.some({
        actorId: SteeringAuthorId.make(actorId),
        displayName: actorId,
        rolesByProject: { [OTHER_PROJECT]: ["owner"] },
        globalOperator: false,
      })
    : Option.fromNullishOr(MEMBERS[actorId]).pipe(
        Option.map((roles) => ({
          actorId: SteeringAuthorId.make(actorId),
          displayName: actorId,
          rolesByProject: { [PROJECT]: [...roles] },
          globalOperator: false,
        })),
      );

const layerRoles = Layer.succeed(ProjectRolePort, {
  resolveActor: (who: { readonly subject: string }) => Effect.sync(() => principalFor(who.subject)),
  getProjectForRequest: (requestId: string) =>
    Effect.succeed(requestId === "request-1" ? Option.some(PROJECT) : Option.none()),
  canAccessRequest: (actorId: string, requestId: string) =>
    Effect.sync(() => requestId === "request-1" && MEMBERS[actorId] !== undefined),
} as unknown as ProjectRolePort["Service"]);

const proofState: { verdict: MobileBuildVerdict } = { verdict: { verified: true } };
const layerProof = Layer.succeed(
  MobileDeliveryProof,
  MobileDeliveryProof.of({
    candidateRevision: (requestId) =>
      Effect.succeed(requestId === "request-1" ? Option.some(REVISION) : Option.none()),
    currentVerdict: () => Effect.sync(() => proofState.verdict),
  }),
);

const layerDevices = Layer.succeed(
  MobileDeviceDirectory,
  MobileDeviceDirectory.of({
    lookup: (sessionId) =>
      Effect.succeed(
        sessionId === phone.sessionId
          ? Option.some({ subject: "alex", scopes: [], mobile: true })
          : sessionId === alexDesktop.sessionId
            ? Option.some({ subject: "alex", scopes: [], mobile: false })
            : Option.none(),
      ),
  }),
);

const withAdmin = <A, E>(
  body: Effect.Effect<
    A,
    E,
    MobileDeliveryAdmin | MobileDeliveryGateway | MobileInstallLinks | MobileArtifactStore
  >,
) => {
  proofState.verdict = { verified: true };
  for (const key of Object.keys(MEMBERS)) delete MEMBERS[key];
  Object.assign(MEMBERS, INITIAL_MEMBERS);
  const ports = Layer.mergeAll(layerRoles, layerProof, layerDevices);
  return withMobileDelivery(
    body.pipe(Effect.provide(adminLayer.pipe(Layer.provide(ports)))),
    layerProof,
  );
};

const builtArtifact = (easBuildId: string, revision: string, appBuildVersion: string) =>
  MobileArtifactStore.use((artifacts) =>
    Effect.gen(function* () {
      yield* artifacts.recordSubmittedBuild({
        platform: "android",
        candidateBuildId: `build:${revision.slice(0, 12)}:abcdefabcdef`,
        revision,
        easBuildId,
        profile: "development",
      });
      yield* artifacts.completeBuild({
        easBuildId,
        buildEntry: {
          id: easBuildId,
          status: "FINISHED",
          platform: "ANDROID",
          appBuildVersion,
          message: `factory-effect-0123456789abcdef01234567 ${revision}`,
          artifacts: { buildUrl: `https://expo.dev/artifacts/eas/${easBuildId}.apk` },
        },
        artifactBytes: new TextEncoder().encode(easBuildId),
      });
    }),
  );

const deliveryTo = (
  deliveryId: string,
  device = phone.sessionId,
  easBuildId = "eas-android-5",
) => ({
  deliveryId,
  requestId: "request-1",
  easBuildId,
  route: "build" as const,
  expectedUpdateId: null,
  deviceSessionId: device,
});

it.effect(
  "only an owner or gate approver of the request's project can deliver; outsiders cannot tell it exists",
  () =>
    withAdmin(
      Effect.gen(function* () {
        yield* builtArtifact("eas-android-5", REVISION, "75");
        const admin = yield* MobileDeliveryAdmin;
        yield* admin.createDelivery(deliveryTo("delivery-a"), approver);
        yield* admin.createDelivery(deliveryTo("delivery-b"), owner);
        const refused = yield* admin
          .createDelivery(deliveryTo("delivery-c"), developer)
          .pipe(Effect.flip);
        assert.strictEqual(refused.reason, "not_permitted");
        const hidden = yield* admin
          .createDelivery(deliveryTo("delivery-d"), outsider)
          .pipe(Effect.flip);
        const unknown = yield* admin
          .createDelivery({ ...deliveryTo("delivery-e"), requestId: "request-unknown" }, outsider)
          .pipe(Effect.flip);
        assert.strictEqual(hidden.reason, "not_found");
        assert.strictEqual(hidden.message, unknown.message);
        const strangerCreate = yield* admin
          .createDelivery(deliveryTo("delivery-f"), stranger)
          .pipe(Effect.flip);
        assert.strictEqual(strangerCreate.reason, "not_found");
        assert.strictEqual(strangerCreate.message, unknown.message);
      }),
    ),
);

it.effect(
  "a delivery needs the request's current candidate, with proof that reads verified now",
  () =>
    withAdmin(
      Effect.gen(function* () {
        yield* builtArtifact("eas-android-5", REVISION, "75");
        yield* builtArtifact("eas-android-old", OLD_REVISION, "74");
        const admin = yield* MobileDeliveryAdmin;
        proofState.verdict = {
          verified: false,
          reason: "web verification was invalidated by a steer",
        };
        const unverified = yield* admin
          .createDelivery(deliveryTo("delivery-a"), approver)
          .pipe(Effect.flip);
        assert.strictEqual(unverified.reason, "not_verified");
        assert.include(unverified.message, "invalidated by a steer");

        proofState.verdict = { verified: true };
        const stale = yield* admin
          .createDelivery(deliveryTo("delivery-b", phone.sessionId, "eas-android-old"), approver)
          .pipe(Effect.flip);
        assert.strictEqual(stale.reason, "not_verified");

        const desktop = yield* admin
          .createDelivery(deliveryTo("delivery-c", alexDesktop.sessionId), approver)
          .pipe(Effect.flip);
        assert.strictEqual(desktop.reason, "invalid_input");
      }),
    ),
);

it.effect(
  "a link is issued only while the proof still reads verified, and can always be revoked",
  () =>
    withAdmin(
      Effect.gen(function* () {
        yield* builtArtifact("eas-android-5", REVISION, "75");
        const admin = yield* MobileDeliveryAdmin;
        yield* admin.createDelivery(deliveryTo("delivery-a"), approver);
        const first = yield* admin.issueLink({ deliveryId: "delivery-a", ttlMs: HOUR }, approver);
        assert.strictEqual(first.notice, INSTALL_LINK_REUSE_NOTICE);
        assert.include(
          first.notice,
          "Anyone who already opened this link can download the build again",
        );

        proofState.verdict = { verified: false, reason: "the build's evidence expired" };
        const refused = yield* admin
          .issueLink({ deliveryId: "delivery-a", ttlMs: HOUR }, approver)
          .pipe(Effect.flip);
        assert.strictEqual(refused.reason, "not_verified");

        const notAllowed = yield* admin
          .revokeLink({ linkId: first.linkId }, developer)
          .pipe(Effect.flip);
        assert.strictEqual(notAllowed.reason, "not_permitted");
        const revoked = yield* admin.revokeLink({ linkId: first.linkId }, approver);
        assert.strictEqual(revoked.notice, INSTALL_LINK_REUSE_NOTICE);
        const opened = yield* MobileInstallLinks.use((links) => links.resolve(first.token));
        assert.strictEqual(opened._tag, "Gone");
      }),
    ),
);

it.effect("the project view reads installed only from the intended device's receipt", () =>
  withAdmin(
    Effect.gen(function* () {
      yield* builtArtifact("eas-android-5", REVISION, "75");
      const admin = yield* MobileDeliveryAdmin;
      yield* admin.createDelivery(deliveryTo("delivery-a"), approver);
      const link = yield* admin.issueLink({ deliveryId: "delivery-a", ttlMs: HOUR }, approver);
      yield* MobileInstallLinks.use((links) => links.resolve(link.token));
      assert.strictEqual(
        (yield* admin.deliveryStatus({ deliveryId: "delivery-a" }, developer)).state,
        "not_installed_yet",
      );

      yield* MobileDeliveryGateway.use((gateway) =>
        gateway.recordDeviceReceipt(
          {
            deliveryId: "delivery-a",
            receiptId: "receipt-a",
            platform: "android",
            runningRevision: null,
            nativeBuildVersion: "75",
            runtimeVersion: null,
            updateId: null,
            reportedAtMs: 1,
          },
          phone,
        ),
      );
      assert.strictEqual(
        (yield* admin.deliveryStatus({ deliveryId: "delivery-a" }, developer)).state,
        "installed",
      );

      const hidden = yield* admin
        .deliveryStatus({ deliveryId: "delivery-a" }, outsider)
        .pipe(Effect.flip);
      const unknown = yield* admin
        .deliveryStatus({ deliveryId: "delivery-unknown" }, outsider)
        .pipe(Effect.flip);
      assert.strictEqual(hidden.reason, "not_found");
      assert.strictEqual(hidden.message, unknown.message);
      const strangerView = yield* admin
        .deliveryStatus({ deliveryId: "delivery-a" }, stranger)
        .pipe(Effect.flip);
      assert.strictEqual(strangerView.reason, "not_found");
      assert.strictEqual(strangerView.message, unknown.message);
    }),
  ),
);

it.effect("the device owner's other sessions see the delivery; another person's do not", () =>
  withAdmin(
    Effect.gen(function* () {
      yield* builtArtifact("eas-android-5", REVISION, "75");
      const admin = yield* MobileDeliveryAdmin;
      yield* admin.createDelivery(deliveryTo("delivery-a"), approver);
      assert.strictEqual(
        (yield* admin.deliveryStatus({ deliveryId: "delivery-a" }, alexDesktop)).state,
        "not_installed_yet",
      );
      const other = yield* admin
        .deliveryStatus({ deliveryId: "delivery-a" }, outsider)
        .pipe(Effect.flip);
      const unknown = yield* admin
        .deliveryStatus({ deliveryId: "delivery-unknown" }, outsider)
        .pipe(Effect.flip);
      assert.strictEqual(other.reason, "not_found");
      assert.strictEqual(other.message, unknown.message);
    }),
  ),
);

it.effect(
  "a link opened after its build stops reading verified gets the revoked answer, and the reason is kept",
  () =>
    withAdmin(
      Effect.gen(function* () {
        yield* builtArtifact("eas-android-5", REVISION, "75");
        const admin = yield* MobileDeliveryAdmin;
        const gateway = yield* MobileDeliveryGateway;
        const links = yield* MobileInstallLinks;
        yield* admin.createDelivery(deliveryTo("delivery-a"), approver);
        const live = yield* admin.issueLink({ deliveryId: "delivery-a", ttlMs: HOUR }, approver);
        const revoked = yield* admin.issueLink({ deliveryId: "delivery-a", ttlMs: HOUR }, approver);
        yield* admin.revokeLink({ linkId: revoked.linkId }, approver);

        assert.strictEqual((yield* gateway.openInstallLink(live.token)).status, 302);
        proofState.verdict = {
          verified: false,
          reason: "web verification was invalidated by a steer",
        };
        const refused = yield* gateway.openInstallLink(live.token);
        assert.strictEqual(refused.status, 404);
        assert.deepStrictEqual(refused, yield* gateway.openInstallLink(revoked.token));

        const view = yield* links.view(live.linkId);
        assert.include(view.refusedReason ?? "", "invalidated by a steer");
        assert.strictEqual(view.openedCount, 1);

        proofState.verdict = { verified: true };
        assert.strictEqual((yield* gateway.openInstallLink(live.token)).status, 302);
      }),
    ),
);

it.effect("a delivery goes only to the phone of someone in the project", () =>
  withAdmin(
    Effect.gen(function* () {
      yield* builtArtifact("eas-android-5", REVISION, "75");
      const admin = yield* MobileDeliveryAdmin;
      delete MEMBERS.alex;
      const refused = yield* admin
        .createDelivery(deliveryTo("delivery-a"), approver)
        .pipe(Effect.flip);
      assert.strictEqual(refused.reason, "invalid_input");
      assert.include(refused.message, "not a member of this project");
    }),
  ),
);
