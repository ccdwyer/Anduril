// oxlint-disable effecttsgo/node-builtin-import -- Full SHA-256 digests of downloaded build artifacts.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { MobilePlatform } from "./MobileRuntimePreflight.ts";

export class MobileArtifactStoreError extends Schema.TaggedError<MobileArtifactStoreError>()(
  "MobileArtifactStoreError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "unknown_build",
      "build_pending",
      "build_rejected",
      "conflict",
      "store",
    ]),
    message: Schema.String,
  },
) {}

export interface MobileArtifactRecord {
  readonly easBuildId: string;
  readonly platform: MobilePlatform;
  readonly candidateBuildId: string;
  readonly revision: string;
  readonly profile: string;
  /** Full SHA-256 of the artifact bytes we downloaded; never a truncated display id. */
  readonly sha256: string;
  readonly runtimeVersion: string | null;
  readonly nativeFingerprint: string | null;
  /** CFBundleVersion / versionCode EAS gave the binary; what the device itself can report. */
  readonly appBuildVersion: string | null;
  /** Bundle id / application id EAS built the binary as; null when EAS did not say. */
  readonly appIdentifier: string | null;
  readonly artifactUrl: string;
  readonly completedAtMs: number;
}

export interface MobileBuildNumberHolder {
  readonly easBuildId: string;
  readonly revision: string;
  readonly profile: string;
  readonly status: "building" | "built" | "rejected";
  readonly appIdentifier: string | null;
}

export interface SubmittedMobileBuild {
  readonly platform: MobilePlatform;
  readonly candidateBuildId: string;
  readonly revision: string;
  readonly easBuildId: string;
  readonly profile: string;
}

export class MobileArtifactStore extends Context.Service<
  MobileArtifactStore,
  {
    /** Called only by the submit path, after it proved a clean checkout at `revision`. */
    readonly recordSubmittedBuild: (
      input: SubmittedMobileBuild,
    ) => Effect.Effect<void, MobileArtifactStoreError>;
    /** Binds the downloaded bytes of a finished build to its submission. */
    readonly completeBuild: (input: {
      readonly easBuildId: string;
      readonly buildEntry: unknown;
      readonly artifactBytes: Uint8Array;
    }) => Effect.Effect<MobileArtifactRecord, MobileArtifactStoreError>;
    readonly findForVerification: (input: {
      readonly candidateBuildId: string;
      readonly revision: string;
      readonly platform: MobilePlatform;
      readonly sha256: string;
    }) => Effect.Effect<Option.Option<MobileArtifactRecord>, MobileArtifactStoreError>;
    readonly getBuilt: (
      easBuildId: string,
    ) => Effect.Effect<Option.Option<MobileArtifactRecord>, MobileArtifactStoreError>;
    /** Every build of ours with this number, whatever its status: a match only counts if it is the only one. */
    readonly findByBuildVersion: (input: {
      readonly platform: MobilePlatform;
      readonly appBuildVersion: string;
    }) => Effect.Effect<ReadonlyArray<MobileBuildNumberHolder>, MobileArtifactStoreError>;
  }
>()("t3/factory/mobileDelivery/MobileArtifactStore") {}

const REVISION_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ANY_REVISION_RE = /\b[0-9a-f]{40}\b/g;
const LISTED_MESSAGE_RE = /^"([^"]*)" \(.*\)$/s;
const PENDING_STATUSES = new Set(["new", "in_queue", "in_progress", "pending_cancel"]);

const asObject = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const optionalText = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const isMobileArtifactStoreError = Schema.is(MobileArtifactStoreError);

const fail = (reason: MobileArtifactStoreError["reason"], message: string) =>
  Effect.fail(new MobileArtifactStoreError({ reason, message }));

type EntryCheck =
  | { readonly _tag: "pending"; readonly appBuildVersion: string | null }
  | { readonly _tag: "rejected"; readonly reason: string; readonly appBuildVersion: string | null }
  | {
      readonly _tag: "ok";
      readonly runtimeVersion: string | null;
      readonly nativeFingerprint: string | null;
      readonly appBuildVersion: string | null;
      readonly appIdentifier: string | null;
      readonly artifactUrl: string;
    };

/** Checks an EAS build entry against what our own submit path recorded for that build id. */
export function checkEasBuildEntry(entry: unknown, submitted: SubmittedMobileBuild): EntryCheck {
  const build = asObject(entry);
  if (!build || build.id !== submitted.easBuildId) {
    return {
      _tag: "rejected",
      reason: "The EAS response is not the submitted build.",
      appBuildVersion: null,
    };
  }
  const appBuildVersion = optionalText(build.appBuildVersion);
  const reject = (reason: string): EntryCheck => ({ _tag: "rejected", reason, appBuildVersion });
  const status = String(build.status).toLowerCase();
  if (PENDING_STATUSES.has(status)) return { _tag: "pending", appBuildVersion };
  if (status !== "finished") {
    return reject(`The EAS build ended as ${status}, not finished.`);
  }
  const platforms = String(build.platform ?? build.platforms ?? "")
    .toLowerCase()
    .split(/[,\s]+/);
  if (!platforms.includes(submitted.platform)) {
    return reject(`The EAS build is not a ${submitted.platform} build.`);
  }
  if (build.isForIosSimulator === true || build.simulator === true) {
    return reject("A simulator build cannot be delivered to a device.");
  }
  const rawMessage = typeof build.message === "string" ? build.message : "";
  const message = rawMessage.match(LISTED_MESSAGE_RE)?.[1] ?? rawMessage;
  const gitCommit = optionalText(build.gitCommitHash)?.toLowerCase() ?? null;
  const namedRevisions = [...message.toLowerCase().matchAll(ANY_REVISION_RE)].map((m) => m[0]);
  if (
    (gitCommit !== null && gitCommit !== submitted.revision) ||
    namedRevisions.some((named) => named !== submitted.revision)
  ) {
    return reject(`The EAS build names a different revision than ${submitted.revision}.`);
  }
  if (gitCommit !== submitted.revision && !message.endsWith(` ${submitted.revision}`)) {
    return reject(`Nothing on the EAS build names revision ${submitted.revision}.`);
  }
  const artifactUrl = asObject(build.artifacts)?.buildUrl;
  if (
    typeof artifactUrl !== "string" ||
    !URL.canParse(artifactUrl) ||
    new URL(artifactUrl).protocol !== "https:"
  ) {
    return reject("The EAS build has no downloadable HTTPS artifact.");
  }
  return {
    _tag: "ok",
    runtimeVersion: optionalText(build.runtimeVersion ?? build.runtime),
    nativeFingerprint: optionalText(build.fingerprintHash ?? build.nativeFingerprint),
    appBuildVersion,
    appIdentifier: optionalText(build.appIdentifier),
    artifactUrl,
  };
}

interface ArtifactRow {
  readonly eas_build_id: string;
  readonly platform: MobilePlatform;
  readonly candidate_build_id: string;
  readonly revision: string;
  readonly profile: string;
  readonly status: "building" | "built" | "rejected";
  readonly sha256: string | null;
  readonly runtime_version: string | null;
  readonly native_fingerprint: string | null;
  readonly app_build_version: string | null;
  readonly app_identifier: string | null;
  readonly artifact_url: string | null;
  readonly rejected_reason: string | null;
  readonly completed_at_ms: number | null;
}

const toRecord = (row: ArtifactRow): MobileArtifactRecord => ({
  easBuildId: row.eas_build_id,
  platform: row.platform,
  candidateBuildId: row.candidate_build_id,
  revision: row.revision,
  profile: row.profile,
  sha256: row.sha256!,
  runtimeVersion: row.runtime_version,
  nativeFingerprint: row.native_fingerprint,
  appBuildVersion: row.app_build_version,
  appIdentifier: row.app_identifier,
  artifactUrl: row.artifact_url!,
  completedAtMs: row.completed_at_ms!,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const store = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error): error is Exclude<E, MobileArtifactStoreError> =>
          !isMobileArtifactStoreError(error),
        (error) => fail("store", error instanceof Error ? error.message : String(error)),
      ),
    );

  const readRow = (easBuildId: string) =>
    sql<ArtifactRow>`
      SELECT * FROM factory_mobile_artifacts WHERE eas_build_id = ${easBuildId}
    `.pipe(Effect.map((rows) => rows[0]));

  const recordSubmittedBuild = Effect.fn("MobileArtifactStore.recordSubmittedBuild")(function* (
    input: SubmittedMobileBuild,
  ) {
    if (
      !REVISION_RE.test(input.revision) ||
      input.easBuildId.trim() === "" ||
      input.candidateBuildId.trim() === "" ||
      input.profile.trim() === ""
    ) {
      return yield* fail(
        "invalid_input",
        "A submitted build needs its EAS build id, candidate, profile and full 40-character revision.",
      );
    }
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO factory_mobile_artifacts
        (eas_build_id, platform, candidate_build_id, revision, profile, status, submitted_at_ms)
      VALUES (${input.easBuildId}, ${input.platform}, ${input.candidateBuildId}, ${input.revision},
              ${input.profile}, 'building', ${now})
      ON CONFLICT (eas_build_id) DO NOTHING
    `;
    const row = yield* readRow(input.easBuildId);
    if (
      !row ||
      row.platform !== input.platform ||
      row.candidate_build_id !== input.candidateBuildId ||
      row.revision !== input.revision ||
      row.profile !== input.profile
    ) {
      return yield* fail(
        "conflict",
        `EAS build ${input.easBuildId} is already recorded for another platform, candidate or revision.`,
      );
    }
  }, store);

  const completeBuild = Effect.fn("MobileArtifactStore.completeBuild")(function* (input: {
    readonly easBuildId: string;
    readonly buildEntry: unknown;
    readonly artifactBytes: Uint8Array;
  }) {
    if (input.artifactBytes.byteLength === 0) {
      return yield* fail("invalid_input", "The downloaded artifact is empty.");
    }
    const row = yield* readRow(input.easBuildId);
    if (!row) {
      return yield* fail(
        "unknown_build",
        `EAS build ${input.easBuildId} was not submitted from a verified checkout, so it cannot become an artifact.`,
      );
    }
    if (row.status === "rejected") {
      return yield* fail("build_rejected", row.rejected_reason ?? "The build was rejected.");
    }
    const digest = NodeCrypto.createHash("sha256").update(input.artifactBytes).digest("hex");
    if (row.status === "built") {
      if (row.sha256 !== digest) {
        return yield* fail(
          "conflict",
          `EAS build ${input.easBuildId} is already bound to other artifact bytes.`,
        );
      }
      return toRecord(row);
    }
    const checked = checkEasBuildEntry(input.buildEntry, {
      platform: row.platform,
      candidateBuildId: row.candidate_build_id,
      revision: row.revision,
      easBuildId: row.eas_build_id,
      profile: row.profile,
    });
    if (checked._tag === "pending") {
      // EAS numbers a build when it starts; keep the number so a shared one is seen before it finishes.
      yield* sql`
        UPDATE factory_mobile_artifacts
        SET app_build_version = COALESCE(app_build_version, ${checked.appBuildVersion})
        WHERE eas_build_id = ${row.eas_build_id} AND status = 'building'
      `;
      return yield* fail("build_pending", "The EAS build has not finished yet.");
    }
    const now = yield* Clock.currentTimeMillis;
    if (checked._tag === "rejected") {
      yield* sql`
        UPDATE factory_mobile_artifacts
        SET status = 'rejected', rejected_reason = ${checked.reason}, completed_at_ms = ${now},
            app_build_version = COALESCE(app_build_version, ${checked.appBuildVersion})
        WHERE eas_build_id = ${row.eas_build_id} AND status = 'building'
      `;
      return yield* fail("build_rejected", checked.reason);
    }
    yield* sql`
      UPDATE factory_mobile_artifacts
      SET status = 'built', sha256 = ${digest}, runtime_version = ${checked.runtimeVersion},
          native_fingerprint = ${checked.nativeFingerprint},
          app_build_version = ${checked.appBuildVersion}, app_identifier = ${checked.appIdentifier},
          artifact_url = ${checked.artifactUrl},
          completed_at_ms = ${now}
      WHERE eas_build_id = ${row.eas_build_id} AND status = 'building'
    `;
    const built = yield* readRow(row.eas_build_id);
    if (!built || built.status !== "built" || built.sha256 !== digest) {
      return yield* fail(
        "conflict",
        `EAS build ${input.easBuildId} changed while its artifact was being recorded.`,
      );
    }
    return toRecord(built);
  }, store);

  const findForVerification = Effect.fn("MobileArtifactStore.findForVerification")(
    function* (input: {
      readonly candidateBuildId: string;
      readonly revision: string;
      readonly platform: MobilePlatform;
      readonly sha256: string;
    }) {
      if (!SHA256_RE.test(input.sha256) || !REVISION_RE.test(input.revision)) {
        return yield* fail(
          "invalid_input",
          "Look up an artifact by its full 64-character SHA-256 and full 40-character revision.",
        );
      }
      const rows = yield* sql<ArtifactRow>`
      SELECT * FROM factory_mobile_artifacts
      WHERE status = 'built'
        AND revision = ${input.revision}
        AND platform = ${input.platform}
        AND sha256 = ${input.sha256}
        AND candidate_build_id = ${input.candidateBuildId}
      ORDER BY completed_at_ms ASC
      LIMIT 1
    `;
      return Option.map(Option.fromNullishOr(rows[0]), toRecord);
    },
    store,
  );

  const getBuilt = Effect.fn("MobileArtifactStore.getBuilt")(function* (easBuildId: string) {
    const row = yield* readRow(easBuildId);
    return row?.status === "built" ? Option.some(toRecord(row)) : Option.none();
  }, store);

  const findByBuildVersion = Effect.fn("MobileArtifactStore.findByBuildVersion")(function* (input: {
    readonly platform: MobilePlatform;
    readonly appBuildVersion: string;
  }) {
    const rows = yield* sql<ArtifactRow>`
      SELECT * FROM factory_mobile_artifacts
      WHERE platform = ${input.platform} AND app_build_version = ${input.appBuildVersion}
    `;
    return rows.map((row): MobileBuildNumberHolder => ({
      easBuildId: row.eas_build_id,
      revision: row.revision,
      profile: row.profile,
      status: row.status,
      appIdentifier: row.app_identifier,
    }));
  }, store);

  return MobileArtifactStore.of({
    recordSubmittedBuild,
    completeBuild,
    findForVerification,
    getBuilt,
    findByBuildVersion,
  });
});

export const layer: Layer.Layer<MobileArtifactStore, never, SqlClient.SqlClient> = Layer.effect(
  MobileArtifactStore,
  make,
);
