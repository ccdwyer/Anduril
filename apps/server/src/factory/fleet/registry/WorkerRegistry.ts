// oxlint-disable-next-line effecttsgo/node-builtin-import -- HMAC-SHA256 signed worker tokens, SHA-256 credential digests, and timing-safe comparison.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Persists generated worker signing key to stateDir with mode 0600 across restarts.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves signing key path under stateDir.
import * as NodePath from "node:path";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  WorkerCapability,
  WorkerCredentialId,
  WorkerId,
  type WorkerDescriptor,
  type WorkerIsolationMode,
  type WorkerOs,
  type WorkerStatus,
} from "@t3tools/contracts/factoryFleet";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  WorkerRegistryError,
  WorkerRegistryPort,
  effectiveWorkerProjects,
  workerPoolHealth,
  type IssuedWorkerCredential,
  type WorkerWorkspaceWipeRecord,
} from "./WorkerRegistryPort.ts";

/**
 * Explicit honest revocation guarantee stored in `factory_fleet_revocations.audit_note`
 * and returned by `revoke`: bytes already downloaded prior to revocation cannot be
 * cryptographically recalled; coordinator queues a signed teardown/wipe directive.
 */
export const WORKER_REVOCATION_AUDIT_NOTE =
  "Worker revoked immediately: future check-ins, leases, credential minting, and artifact/checkpoint reads are denied. Bytes already downloaded to the host prior to revocation cannot be cryptographically recalled; workspace teardown/wipe directive has been recorded.";

const DEFAULT_SHORT_LIVED_TTL_MS = 300_000;
const SETUP_TTL_MS = 5 * 60_000;
const newSetupCode = () => "fws1_" + NodeCrypto.randomBytes(32).toString("base64url");
const DEFAULT_ENROLLMENT_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const TOKEN_VERSION_PREFIX = "fwt1";

const labelsJsonSchema = Schema.fromJsonString(Schema.Record(Schema.String, TrimmedNonEmptyString));
const allowedProjectsJsonSchema = Schema.fromJsonString(Schema.Array(ProjectId));
const capabilitiesJsonSchema = Schema.fromJsonString(Schema.Array(WorkerCapability));

const encodeLabelsJson = Schema.encodeSync(labelsJsonSchema);
const decodeLabelsJson = Schema.decodeSync(labelsJsonSchema);
const encodeAllowedProjectsJson = Schema.encodeSync(allowedProjectsJsonSchema);
const decodeAllowedProjectsJson = Schema.decodeSync(allowedProjectsJsonSchema);
const encodeCapabilitiesJson = Schema.encodeSync(capabilitiesJsonSchema);
const decodeCapabilitiesJson = Schema.decodeSync(capabilitiesJsonSchema);

const SignedTokenPayload = Schema.Struct({
  wid: WorkerId,
  cid: WorkerCredentialId,
  kind: Schema.Literals(["enrollment", "short_lived"]),
  kid: TrimmedNonEmptyString,
  pid: Schema.optional(ProjectId),
  iat: Schema.Number,
  exp: Schema.optional(Schema.Number),
  nonce: TrimmedNonEmptyString,
});
type SignedTokenPayload = typeof SignedTokenPayload.Type;

const decodeSignedTokenPayload = Schema.decodeUnknownSync(SignedTokenPayload);
const isWorkerRegistryError = Schema.is(WorkerRegistryError);
// Distributed workers send their queue identity as a single URL path segment.
const decodeDistributedWorkerId = Schema.decodeUnknownEffect(
  WorkerId.check(Schema.isMaxLength(512), Schema.isPattern(/^(?!\.{1,2}$)[^\p{Cc}\s\\/]+$/u)),
);

export interface WorkerRegistryOptions {
  /** Optional HMAC-SHA256 signing secret for enrollment & short-lived worker tokens. */
  readonly signingSecret?: string;
  /** Optional state directory where a generated signing secret is persisted (mode 0600) across restarts. */
  readonly stateDir?: string;
  /** Optional key identifier embedded in signed tokens. */
  readonly keyId?: string;
  /** Optional enrollment credential TTL in ms (defaults to 30 days). */
  readonly enrollmentTtlMs?: number;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

export interface RotatedWorkerCredential {
  readonly worker: WorkerDescriptor;
  readonly enrollmentToken: string;
  readonly credentialId: WorkerCredentialId;
}

export interface ConfirmWorkspaceWipeInput {
  readonly workerId: WorkerId;
  readonly bearerToken: string;
  readonly verifiedClean: boolean;
  readonly note?: string | null;
  readonly wipedAtMs?: number;
}

/**
 * Extended worker lifecycle & wipe-confirmation admin service (R2-S2-10 & R2-S2-01).
 * Exposes `reactivateWorker`, `rotateWorkerCredential`, and `confirmWorkspaceWipe`
 * (allowing revoked workers to authenticate with their revoked enrollment token solely to confirm wipe).
 */
export class WorkerRegistryAdmin extends Context.Service<
  WorkerRegistryAdmin,
  {
    readonly exchangeSetupCode: (
      workerId: WorkerId,
      projectId: ProjectId,
      code: string,
    ) => Effect.Effect<RotatedWorkerCredential, WorkerRegistryError>;
    /** Validates a setup code without spending it. */
    readonly checkSetupCode: (
      workerId: WorkerId,
      projectId: ProjectId,
      code: string,
    ) => Effect.Effect<WorkerDescriptor, WorkerRegistryError>;
    /** Replaces an unspent setup code, so a lost command needs no new worker. */
    readonly reissueSetupCode: (workerId: WorkerId) => Effect.Effect<
      {
        readonly worker: WorkerDescriptor;
        readonly enrollmentToken: string;
        readonly credentialId: WorkerCredentialId;
        readonly setupExpiresAtMs: number;
      },
      WorkerRegistryError
    >;
    readonly reactivateWorker: (
      workerId: WorkerId,
      options?: { readonly onlyDraining: boolean },
    ) => Effect.Effect<WorkerDescriptor, WorkerRegistryError>;
    readonly rotateWorkerCredential: (
      workerId: WorkerId,
      options?: { readonly nowMs?: number; readonly ttlMs?: number; readonly sliding?: boolean },
    ) => Effect.Effect<RotatedWorkerCredential, WorkerRegistryError>;
    readonly authorizeWorkspaceWipe: (
      workerId: WorkerId,
      bearerToken: string,
    ) => Effect.Effect<void, WorkerRegistryError>;
    readonly confirmWorkspaceWipe: (
      input: ConfirmWorkspaceWipeInput,
    ) => Effect.Effect<WorkerWorkspaceWipeRecord, WorkerRegistryError>;
  }
>()("t3/factory/fleet/registry/WorkerRegistry/WorkerRegistryAdmin") {}

const adminHandleByPort = new WeakMap<
  WorkerRegistryPort["Service"],
  WorkerRegistryAdmin["Service"]
>();

/** Resolves the companion `WorkerRegistryAdmin` service attached to a `WorkerRegistryPort` implementation. */
export const getWorkerRegistryAdmin = (
  port: WorkerRegistryPort["Service"],
): WorkerRegistryAdmin["Service"] | null => adminHandleByPort.get(port) ?? null;

export const WORKER_SIGNING_KEY_FILENAME = "factory-worker-signing.key";

const loadOrPersistSigningSecret = (stateDir: string): string => {
  const keyPath = NodePath.join(stateDir, WORKER_SIGNING_KEY_FILENAME);
  try {
    const existing = NodeFS.readFileSync(keyPath, "utf8").trim();
    if (existing.length > 0) return existing;
  } catch {
    // Key does not exist yet; create atomically with mode 0600 below.
  }
  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const generated = NodeCrypto.randomBytes(32).toString("hex");
  try {
    NodeFS.writeFileSync(keyPath, `${generated}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    NodeFS.chmodSync(keyPath, 0o600);
    return generated;
  } catch {
    const raced = NodeFS.readFileSync(keyPath, "utf8").trim();
    if (raced.length > 0) return raced;
    NodeFS.writeFileSync(keyPath, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
    NodeFS.chmodSync(keyPath, 0o600);
    return generated;
  }
};

interface WorkerRow {
  readonly worker_id: string;
  readonly host_name: string;
  readonly os: WorkerOs;
  readonly labels_json: string;
  readonly allowed_project_ids_json: string | null;
  readonly capabilities_json: string;
  readonly interactive_slots_total: number;
  readonly headless_slots_total: number;
  readonly status: WorkerStatus;
  readonly isolation_mode: WorkerIsolationMode;
  readonly enrolled_at_ms: number;
  readonly last_check_in_at_ms: number | null;
  readonly clock_offset_ms: number | null;
  readonly clock_uncertainty_ms: number | null;
  readonly health_note: string | null;
  readonly setup_expires_at_ms?: number | null;
  readonly setup_used_at_ms?: number | null;
  readonly wipe_requested_at_ms?: number | null;
  readonly wipe_confirmed_at_ms?: number | null;
  readonly wipe_verified_clean?: number | null;
  readonly last_lease_at_ms?: number | null;
}

interface CredentialRow {
  readonly credential_id: string;
  readonly worker_id: string;
  readonly kind: "enrollment" | "short_lived";
  readonly project_id: string | null;
  readonly token_sha256: string;
  readonly issued_at_ms: number;
  readonly expires_at_ms: number | null;
  readonly revoked_at_ms: number | null;
}

interface RevocationRow {
  readonly worker_id: string;
  readonly wipe_confirmed_at_ms: number | null;
  readonly wipe_verified_clean: number | null;
}

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

const timingSafeEqualString = (left: string, right: string): boolean => {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
};

const hmacBase64Url = (secret: string, signingInput: string): string =>
  NodeCrypto.createHmac("sha256", secret).update(signingInput, "utf8").digest("base64url");

export const signWorkerToken = (payload: SignedTokenPayload, signingSecret: string): string => {
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${TOKEN_VERSION_PREFIX}.${encodedPayload}`;
  const signature = hmacBase64Url(signingSecret, signingInput);
  return `${signingInput}.${signature}`;
};

export const parseSignedWorkerToken = (
  token: string,
): {
  readonly payload: SignedTokenPayload;
  readonly signingInput: string;
  readonly signature: string;
} | null => {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION_PREFIX) return null;
  const encodedPayload = parts[1];
  const signature = parts[2];
  if (
    encodedPayload === undefined ||
    signature === undefined ||
    encodedPayload.length === 0 ||
    signature.length === 0
  ) {
    return null;
  }
  try {
    const rawJson = Buffer.from(encodedPayload, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(rawJson);
    const payload = decodeSignedTokenPayload(parsed);
    return {
      payload,
      signingInput: `${TOKEN_VERSION_PREFIX}.${encodedPayload}`,
      signature,
    };
  } catch {
    return null;
  }
};

export const verifySignedWorkerTokenSignature = (
  token: string,
  signingSecret: string,
): SignedTokenPayload | null => {
  const parsed = parseSignedWorkerToken(token);
  if (parsed === null) return null;
  const expectedSig = hmacBase64Url(signingSecret, parsed.signingInput);
  if (!timingSafeEqualString(parsed.signature, expectedSig)) return null;
  return parsed.payload;
};

const descriptorOfRow = (row: WorkerRow): WorkerDescriptor => ({
  workerId: WorkerId.make(row.worker_id),
  hostName: TrimmedNonEmptyString.make(row.host_name),
  os: row.os,
  labels: decodeLabelsJson(row.labels_json),
  allowedProjectIds: effectiveWorkerProjects(
    row.isolation_mode,
    row.allowed_project_ids_json === null
      ? null
      : decodeAllowedProjectsJson(row.allowed_project_ids_json),
  ),
  capabilities: decodeCapabilitiesJson(row.capabilities_json),
  interactiveSlotsTotal: row.interactive_slots_total,
  headlessSlotsTotal: row.headless_slots_total,
  status: row.status,
  isolationMode: row.isolation_mode,
  enrolledAtMs: row.enrolled_at_ms,
  lastCheckInAtMs: row.last_check_in_at_ms,
  ...(row.last_lease_at_ms == null ? {} : { lastLeaseAtMs: row.last_lease_at_ms }),
  clockOffsetMs: row.clock_offset_ms,
  clockUncertaintyMs: row.clock_uncertainty_ms,
  ...workerPoolHealth(row.health_note),
  ...(row.status !== "revoked" && row.setup_expires_at_ms != null
    ? { setup: { expiresAtMs: row.setup_expires_at_ms, used: row.setup_used_at_ms != null } }
    : {}),
  ...(row.status === "revoked" && row.wipe_requested_at_ms != null
    ? {
        workspaceWipe: {
          requestedAtMs: row.wipe_requested_at_ms,
          verifiedClean: row.wipe_confirmed_at_ms == null ? null : row.wipe_verified_clean === 1,
          ...(row.setup_expires_at_ms != null ? { setupCancelled: true } : {}),
        },
      }
    : {}),
});

function validCapabilities(os: WorkerOs, tags: readonly string[]) {
  return (
    tags.length <= 64 &&
    new Set(tags).size === tags.length &&
    tags.every(
      (tag) =>
        /^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,95}$/.test(tag) &&
        (!tag.startsWith("os.") || tag === `os.${os}`) &&
        (os === "macos" || (tag !== "ios.simulator" && tag !== "xcode.build")) &&
        (os !== "windows" || ["os.windows", "node.build", "browser.chromium"].includes(tag)),
    )
  );
}

const sanitizeLabels = (
  labels: Readonly<Record<string, string>> | undefined,
  workerId: string,
): Effect.Effect<Record<string, string>, WorkerRegistryError> =>
  Effect.try({
    try: () => {
      const sanitized: Record<string, string> = {};
      if (labels === undefined) return sanitized;
      for (const [key, value] of Object.entries(labels)) {
        const trimmedKey = key.trim();
        const trimmedValue = value.trim();
        if (
          trimmedKey.length === 0 ||
          trimmedValue.length === 0 ||
          Object.hasOwn(sanitized, trimmedKey) ||
          Object.hasOwn(Object.prototype, trimmedKey) ||
          /[,=]/.test(trimmedKey) ||
          trimmedValue.includes(",")
        ) {
          throw new WorkerRegistryError({
            reason: "invalid_input",
            workerId,
            message: "Use unique, nonempty key=value labels without commas.",
          });
        }
        sanitized[trimmedKey] = TrimmedNonEmptyString.make(trimmedValue);
      }
      return sanitized;
    },
    catch: (cause) =>
      isWorkerRegistryError(cause)
        ? cause
        : new WorkerRegistryError({
            reason: "invalid_input",
            workerId,
            message: `Invalid worker labels: ${String(cause)}`,
          }),
  });

const mapStoreError =
  (operation: string, workerId?: string) =>
  (cause: unknown): WorkerRegistryError =>
    isWorkerRegistryError(cause)
      ? cause
      : new WorkerRegistryError({
          reason: "store",
          ...(workerId === undefined ? {} : { workerId }),
          message: `${operation} failed: ${String(cause)}`,
        });

const make = Effect.fn("WorkerRegistry.make")(function* (options: WorkerRegistryOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const envSecretOpt = yield* Config.Redacted("FACTORY_WORKER_SIGNING_SECRET").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<Redacted.Redacted>()),
  );
  const configuredSecret =
    options.signingSecret ??
    (Option.isSome(envSecretOpt) ? Redacted.value(envSecretOpt.value).trim() : undefined);
  const signingSecret =
    configuredSecret !== undefined && configuredSecret.length > 0
      ? configuredSecret
      : options.stateDir !== undefined && options.stateDir.trim().length > 0
        ? loadOrPersistSigningSecret(options.stateDir.trim())
        : NodeCrypto.randomBytes(32).toString("hex");
  const keyId = TrimmedNonEmptyString.make(
    options.keyId ?? `wk:${sha256Hex(signingSecret).slice(0, 12)}`,
  );
  const enrollmentTtlMs =
    options.enrollmentTtlMs !== undefined &&
    Number.isFinite(options.enrollmentTtlMs) &&
    options.enrollmentTtlMs > 0
      ? Math.trunc(options.enrollmentTtlMs)
      : DEFAULT_ENROLLMENT_TTL_MS;

  const serverTimeMs = (): Effect.Effect<number> =>
    options.now !== undefined ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined ? Effect.succeed(override) : serverTimeMs();

  const selectWorkerRow = (workerId: WorkerId) =>
    sql<WorkerRow>`
        SELECT
          worker_id, host_name, os, labels_json, allowed_project_ids_json, capabilities_json,
          interactive_slots_total, headless_slots_total, status, isolation_mode,
          enrolled_at_ms, last_check_in_at_ms, clock_offset_ms, clock_uncertainty_ms, health_note
        FROM factory_fleet_workers
        WHERE worker_id = ${workerId}
      `.pipe(Effect.map((rows) => rows[0]));

  const verifyCredentialInDb = Effect.fn("WorkerRegistry.verifyCredentialInDb")(function* (
    workerId: WorkerId,
    bearerToken: string,
    scope?: {
      readonly requiredKind?: "enrollment" | "short_lived";
      readonly projectId?: ProjectId;
      readonly allowRevoked?: boolean;
    },
  ) {
    const trimmedToken = bearerToken.trim();
    const row = yield* selectWorkerRow(workerId).pipe(
      Effect.mapError(mapStoreError("Lookup worker", workerId)),
    );
    if (row === undefined) {
      return yield* new WorkerRegistryError({
        reason: "not_found",
        workerId,
        message: `Worker ${workerId} not found.`,
      });
    }
    if (row.status === "revoked" && scope?.allowRevoked !== true) {
      return yield* new WorkerRegistryError({
        reason: "worker_revoked",
        workerId,
        message: `Worker ${workerId} has been revoked.`,
      });
    }
    if (trimmedToken.length === 0) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Missing bearer token for worker ${workerId}.`,
      });
    }
    const parsed = parseSignedWorkerToken(trimmedToken);
    if (parsed === null || parsed.payload.wid !== workerId) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Malformed or mismatched bearer token for worker ${workerId}.`,
      });
    }
    // Always verify signing key ID and HMAC-SHA256 signature (no unsigned fallback).
    if (parsed.payload.kid !== keyId) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Unknown signing key ID "${parsed.payload.kid}" for worker ${workerId}.`,
      });
    }
    const expectedSig = hmacBase64Url(signingSecret, parsed.signingInput);
    if (!timingSafeEqualString(parsed.signature, expectedSig)) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Invalid bearer token signature for worker ${workerId}.`,
      });
    }
    const tokenHash = sha256Hex(trimmedToken);
    const creds = yield* sql<CredentialRow>`
          SELECT
            credential_id, worker_id, kind, project_id, token_sha256,
            issued_at_ms, expires_at_ms, revoked_at_ms
          FROM factory_fleet_worker_credentials
          WHERE worker_id = ${workerId}
            AND credential_id = ${parsed.payload.cid}
        `.pipe(Effect.mapError(mapStoreError("Lookup worker credential", workerId)));
    const cred = creds[0];
    const credRevokedAllowed =
      scope?.allowRevoked === true &&
      row.status === "revoked" &&
      (yield* sql`SELECT 1 FROM factory_fleet_wipe_credentials
        WHERE worker_id = ${workerId} AND credential_id = ${parsed.payload.cid}`.pipe(
        Effect.mapError(mapStoreError("Lookup wipe credential", workerId)),
      )).length === 1;
    if (
      cred === undefined ||
      (cred.revoked_at_ms !== null && !credRevokedAllowed) ||
      !timingSafeEqualString(cred.token_sha256, tokenHash)
    ) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Invalid or revoked bearer token for worker ${workerId}.`,
      });
    }
    if (cred.kind !== parsed.payload.kind) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Credential kind mismatch for worker ${workerId}.`,
      });
    }
    if ((cred.project_id ?? undefined) !== parsed.payload.pid) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Credential project scope mismatch for worker ${workerId}.`,
      });
    }
    const atMs = yield* serverTimeMs();
    if (
      (parsed.payload.exp !== undefined && parsed.payload.exp <= atMs) ||
      (cred.expires_at_ms !== null && cred.expires_at_ms <= atMs)
    ) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Credential ${cred.credential_id} for worker ${workerId} has expired.`,
      });
    }
    if (scope?.requiredKind !== undefined && cred.kind !== scope.requiredKind) {
      return yield* new WorkerRegistryError({
        reason: "invalid_token",
        workerId,
        message: `Credential ${cred.credential_id} of kind "${cred.kind}" cannot be used where "${scope.requiredKind}" is required.`,
      });
    }
    if (cred.kind === "short_lived") {
      if (cred.project_id === null) {
        return yield* new WorkerRegistryError({
          reason: "invalid_token",
          workerId,
          message: `Short-lived credential ${cred.credential_id} is missing project scope.`,
        });
      }
      if (scope?.projectId !== undefined && cred.project_id !== scope.projectId) {
        return yield* new WorkerRegistryError({
          reason: "invalid_token",
          workerId,
          message: `Short-lived credential ${cred.credential_id} is scoped to project ${cred.project_id}, not ${scope.projectId}.`,
        });
      }
    }
    const descriptor = descriptorOfRow(row);
    if (cred.kind === "short_lived" && cred.project_id !== null) {
      const scopedProjectId = ProjectId.make(cred.project_id);
      if (
        descriptor.allowedProjectIds !== null &&
        !descriptor.allowedProjectIds.includes(scopedProjectId)
      ) {
        return yield* new WorkerRegistryError({
          reason: "invalid_token",
          workerId,
          message: `Worker ${workerId} is no longer permitted to access project ${scopedProjectId}.`,
        });
      }
      return {
        ...descriptor,
        allowedProjectIds: [scopedProjectId],
      };
    }
    return descriptor;
  });

  const enroll: WorkerRegistryPort["Service"]["enroll"] = Effect.fn("WorkerRegistry.enroll")(
    function* (input) {
      const hostName = input.hostName.trim();
      if (
        hostName.length === 0 ||
        hostName.length > 253 ||
        input.interactiveSlotsTotal + input.headlessSlotsTotal > 1024 ||
        input.interactiveSlotsTotal + input.headlessSlotsTotal === 0 ||
        !Number.isInteger(input.interactiveSlotsTotal) ||
        input.interactiveSlotsTotal < 0 ||
        !Number.isInteger(input.headlessSlotsTotal) ||
        input.headlessSlotsTotal < 0
      ) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
          message: "Use a host name up to 253 characters and 1–1024 total slots in whole numbers.",
        });
      }
      const workerId = input.workerId ?? WorkerId.make(`worker:${NodeCrypto.randomUUID()}`);
      const labels = yield* sanitizeLabels(input.labels, workerId);
      if (labels.dispatch === "distributed") {
        yield* decodeDistributedWorkerId(workerId).pipe(
          Effect.mapError(
            (error) =>
              new WorkerRegistryError({
                reason: "invalid_input",
                workerId,
                message: error.message,
              }),
          ),
        );
      }
      if (labels.dispatch === "distributed" && input.headlessSlotsTotal < 1) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: "Distributed checks require at least one headless slot.",
        });
      }
      if (input.oneTimeSetup && input.allowedProjectIds?.length !== 1) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: "Worker setup requires one project.",
        });
      }
      const enrolledAtMs = yield* currentTimeMs(
        input.oneTimeSetup ? undefined : input.enrolledAtMs,
      );
      const isolationMode: WorkerIsolationMode =
        input.isolationMode ?? "os_user_and_exclusive_slot";
      const allowedProjectIds =
        input.allowedProjectIds === undefined ? null : input.allowedProjectIds;
      if (isolationMode === "one_worker_per_project" && allowedProjectIds?.length !== 1) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: "One worker per project",
        });
      }
      if (!validCapabilities(input.os, input.capabilities)) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: "Invalid or incompatible worker capabilities.",
        });
      }
      const capabilities = [...input.capabilities];

      const credentialId = WorkerCredentialId.make(`wcred:${NodeCrypto.randomUUID()}`);
      const enrollmentExpiresAtMs =
        enrolledAtMs + (input.oneTimeSetup ? SETUP_TTL_MS : enrollmentTtlMs);
      // Setup codes are opaque and cannot pass the signed credential check on worker routes.
      const enrollmentToken = input.oneTimeSetup
        ? newSetupCode()
        : signWorkerToken(
            {
              wid: workerId,
              cid: credentialId,
              kind: "enrollment",
              kid: keyId,
              iat: enrolledAtMs,
              exp: enrollmentExpiresAtMs,
              nonce: TrimmedNonEmptyString.make(NodeCrypto.randomBytes(16).toString("hex")),
            },
            signingSecret,
          );
      const tokenHash = sha256Hex(enrollmentToken);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectWorkerRow(workerId);
            if (existing !== undefined) {
              return yield* new WorkerRegistryError({
                reason: "already_exists",
                workerId,
                message: `Worker ${workerId} is already enrolled.`,
              });
            }

            const labelsJson = encodeLabelsJson(labels);
            const allowedProjectsJson =
              allowedProjectIds === null ? null : encodeAllowedProjectsJson(allowedProjectIds);
            const capabilitiesJson = encodeCapabilitiesJson(capabilities);

            yield* sql`
                INSERT INTO factory_fleet_workers (
                  worker_id, host_name, os, labels_json, allowed_project_ids_json,
                  capabilities_json, interactive_slots_total, headless_slots_total,
                  status, isolation_mode, enrolled_at_ms
                ) VALUES (
                  ${workerId}, ${hostName}, ${input.os}, ${labelsJson}, ${allowedProjectsJson},
                  ${capabilitiesJson}, ${input.interactiveSlotsTotal}, ${input.headlessSlotsTotal},
                  ${"active"}, ${isolationMode}, ${enrolledAtMs}
                )
              `;

            yield* sql`
                INSERT INTO factory_fleet_worker_credentials (
                  credential_id, worker_id, kind, project_id, token_sha256,
                  issued_at_ms, expires_at_ms, revoked_at_ms
                ) VALUES (
                  ${credentialId}, ${workerId}, ${"enrollment"}, ${input.oneTimeSetup ? (allowedProjectIds?.[0] ?? null) : null}, ${tokenHash},
                  ${enrolledAtMs}, ${enrollmentExpiresAtMs}, ${null}
                )
              `;

            const worker: WorkerDescriptor = {
              workerId,
              hostName: TrimmedNonEmptyString.make(hostName),
              os: input.os,
              labels,
              allowedProjectIds: allowedProjectIds === null ? null : [...allowedProjectIds],
              capabilities,
              interactiveSlotsTotal: input.interactiveSlotsTotal,
              headlessSlotsTotal: input.headlessSlotsTotal,
              status: "active",
              isolationMode,
              enrolledAtMs,
              lastCheckInAtMs: null,
              clockOffsetMs: null,
              clockUncertaintyMs: null,
            };
            return {
              worker,
              enrollmentToken,
              credentialId,
              ...(input.oneTimeSetup ? { setupExpiresAtMs: enrollmentExpiresAtMs } : {}),
            };
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Enroll worker", workerId)));
    },
  );

  const checkIn: WorkerRegistryPort["Service"]["checkIn"] = Effect.fn("WorkerRegistry.checkIn")(
    function* (input) {
      // Always use server clock for check-in timestamps and serverTimeMs (never trust worker clock).
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const authenticated = yield* verifyCredentialInDb(input.workerId, input.bearerToken, {
              requiredKind: "enrollment",
            });
            const checkedInAtMs = yield* serverTimeMs();
            const token = parseSignedWorkerToken(input.bearerToken.trim());
            if (token !== null && token.payload.exp === undefined) {
              yield* sql`UPDATE factory_fleet_worker_credentials
                SET expires_at_ms = ${checkedInAtMs + enrollmentTtlMs}
                WHERE credential_id = ${token.payload.cid} AND expires_at_ms IS NOT NULL`;
            }

            // Operator-set capabilities are authoritative; worker check-ins cannot overwrite them.
            const nextClockOffset =
              input.clockOffsetMs !== undefined ? input.clockOffsetMs : authenticated.clockOffsetMs;
            const nextClockUncertainty =
              input.clockUncertaintyMs !== undefined
                ? input.clockUncertaintyMs
                : authenticated.clockUncertaintyMs;

            yield* sql`
                UPDATE factory_fleet_workers
                SET
                  last_check_in_at_ms = ${checkedInAtMs},
                  clock_offset_ms = ${nextClockOffset},
                  clock_uncertainty_ms = ${nextClockUncertainty},
                  health_note = ${input.healthNote === undefined ? sql`health_note` : sql`${input.healthNote}`}
                WHERE worker_id = ${input.workerId}
              `;

            const revocations = yield* sql<RevocationRow>`
                SELECT worker_id, wipe_confirmed_at_ms, wipe_verified_clean
                FROM factory_fleet_revocations
                WHERE worker_id = ${input.workerId}
              `;
            const revocation = revocations[0];
            const wipePending =
              revocation !== undefined &&
              (revocation.wipe_confirmed_at_ms === null || revocation.wipe_verified_clean !== 1);

            const updatedRow = yield* selectWorkerRow(input.workerId);
            const worker: WorkerDescriptor =
              updatedRow !== undefined
                ? descriptorOfRow(updatedRow)
                : {
                    ...authenticated,
                    lastCheckInAtMs: checkedInAtMs,
                    clockOffsetMs: nextClockOffset,
                    clockUncertaintyMs: nextClockUncertainty,
                  };

            return {
              worker,
              wipePending,
              serverTimeMs: checkedInAtMs,
            };
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Worker check-in", input.workerId)));
    },
  );

  const updateLabels: WorkerRegistryPort["Service"]["updateLabels"] = Effect.fn(
    "WorkerRegistry.updateLabels",
  )(function* (input) {
    const sanitizedLabels = yield* sanitizeLabels(input.labels, input.workerId);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* selectWorkerRow(input.workerId);
          if (existing === undefined) {
            return yield* new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `Worker ${input.workerId} not found.`,
            });
          }
          if (existing.status === "revoked") {
            return yield* new WorkerRegistryError({
              reason: "worker_revoked",
              workerId: input.workerId,
              message: `Cannot update labels on revoked worker ${input.workerId}.`,
            });
          }
          // A live lease in either scheduler must never become capacity in the other.
          if (
            (decodeLabelsJson(existing.labels_json).dispatch === "distributed") !==
            (sanitizedLabels.dispatch === "distributed")
          ) {
            return yield* new WorkerRegistryError({
              reason: "invalid_input",
              workerId: input.workerId,
              message: "Changing distributed dispatch requires a new worker enrollment.",
            });
          }
          if (
            input.capabilities !== undefined &&
            !validCapabilities(existing.os, input.capabilities)
          ) {
            return yield* new WorkerRegistryError({
              reason: "invalid_input",
              workerId: input.workerId,
              message: "Invalid or incompatible worker capabilities.",
            });
          }
          if (
            existing.isolation_mode === "one_worker_per_project" &&
            input.allowedProjectIds !== undefined
          ) {
            const pinned = descriptorOfRow(existing).allowedProjectIds;
            if (
              input.allowedProjectIds?.length !== 1 ||
              input.allowedProjectIds[0] !== pinned?.[0]
            ) {
              return yield* new WorkerRegistryError({
                reason: "invalid_input",
                workerId: input.workerId,
                message: "One worker per project",
              });
            }
          }
          const nextAllowedJson =
            input.allowedProjectIds === undefined
              ? existing.allowed_project_ids_json
              : input.allowedProjectIds === null
                ? null
                : encodeAllowedProjectsJson(input.allowedProjectIds);
          const nextCapabilitiesJson =
            input.capabilities === undefined
              ? existing.capabilities_json
              : encodeCapabilitiesJson(input.capabilities);

          yield* sql`
              UPDATE factory_fleet_workers
              SET
                labels_json = ${encodeLabelsJson(sanitizedLabels)},
                allowed_project_ids_json = ${nextAllowedJson},
                capabilities_json = ${nextCapabilitiesJson}
              WHERE worker_id = ${input.workerId}
            `;

          // A later grant must not restore a lease that lost its project access.
          if (nextAllowedJson !== null && nextAllowedJson !== existing.allowed_project_ids_json) {
            const revokedAtMs = yield* serverTimeMs();
            yield* sql`
              UPDATE factory_fleet_leases SET active = 0, revoked_at_ms = ${revokedAtMs}
              WHERE worker_id = ${input.workerId} AND active = 1
                AND project_id NOT IN (SELECT value FROM json_each(${nextAllowedJson}))
            `;
            // A placement can lose its scope before a lease is attached, leaving no lease to reap.
            const [slots] = yield* sql`
              SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_scheduler_slots'
            `;
            if (slots) {
              yield* sql`
                UPDATE factory_scheduler_slots
                SET occupied_by_request_id = NULL, occupied_by_run_id = NULL,
                    occupied_by_step_id = NULL, occupied_by_project_id = NULL,
                    occupied_lease_id = NULL, assigned_at_ms = NULL
                WHERE worker_id = ${input.workerId} AND occupied_by_request_id IS NOT NULL
                  AND occupied_by_project_id NOT IN (SELECT value FROM json_each(${nextAllowedJson}))
              `;
            }
          }
          const updated = yield* selectWorkerRow(input.workerId);
          return descriptorOfRow(updated ?? existing);
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Update worker labels", input.workerId)));
  });

  const drain: WorkerRegistryPort["Service"]["drain"] = Effect.fn("WorkerRegistry.drain")(
    function* (workerId, reason) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectWorkerRow(workerId);
            if (existing === undefined) {
              return yield* new WorkerRegistryError({
                reason: "not_found",
                workerId,
                message: `Worker ${workerId} not found.`,
              });
            }
            if (existing.status === "revoked") {
              return yield* new WorkerRegistryError({
                reason: "worker_revoked",
                workerId,
                message: `Revoked worker ${workerId} cannot be drained.`,
              });
            }
            if (existing.status === "offline") {
              return yield* new WorkerRegistryError({
                reason: "invalid_input",
                workerId,
                message: "An offline worker cannot be drained.",
              });
            }
            yield* sql`
                UPDATE factory_fleet_workers
                SET status = ${"draining"}, drain_reason = ${reason ?? null}
                WHERE worker_id = ${workerId}
              `;
            const updated = yield* selectWorkerRow(workerId);
            return descriptorOfRow(updated ?? { ...existing, status: "draining" });
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Drain worker", workerId)));
    },
  );

  const revoke: WorkerRegistryPort["Service"]["revoke"] = Effect.fn("WorkerRegistry.revoke")(
    function* (workerId, reason) {
      const trimmedReason = reason.trim();
      if (trimmedReason.length === 0) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: "Revocation reason must be non-empty.",
        });
      }
      const atMs = yield* currentTimeMs();

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectWorkerRow(workerId);
            if (existing === undefined) {
              return yield* new WorkerRegistryError({
                reason: "not_found",
                workerId,
                message: `Worker ${workerId} not found.`,
              });
            }

            if (existing.status === "revoked") {
              return yield* new WorkerRegistryError({
                reason: "worker_revoked",
                workerId,
                message: "Worker already revoked.",
              });
            }
            yield* sql`INSERT INTO factory_fleet_wipe_credentials (worker_id, credential_id)
              SELECT worker_id, credential_id FROM factory_fleet_worker_credentials
              WHERE worker_id = ${workerId} AND kind = 'enrollment' AND revoked_at_ms IS NULL`;
            yield* sql`
                UPDATE factory_fleet_workers
                SET status = ${"revoked"}
                WHERE worker_id = ${workerId}
              `;

            yield* sql`
                UPDATE factory_fleet_worker_credentials
                SET revoked_at_ms = COALESCE(revoked_at_ms, ${atMs})
                WHERE worker_id = ${workerId}
              `;

            yield* sql`
                INSERT INTO factory_fleet_revocations (
                  worker_id, reason, audit_note, revoked_at_ms, wipe_requested_at_ms
                ) VALUES (
                  ${workerId}, ${trimmedReason}, ${WORKER_REVOCATION_AUDIT_NOTE}, ${atMs}, ${atMs}
                )
              `;

            const updated = yield* selectWorkerRow(workerId);
            return {
              worker: descriptorOfRow(updated ?? { ...existing, status: "revoked" }),
              wipeRequested: true,
              auditNote: WORKER_REVOCATION_AUDIT_NOTE,
            };
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Revoke worker", workerId)));
    },
  );

  const recordWorkspaceWipe: WorkerRegistryPort["Service"]["recordWorkspaceWipe"] = Effect.fn(
    "WorkerRegistry.recordWorkspaceWipe",
  )(function* (input) {
    const wipedAtMs = yield* currentTimeMs(input.wipedAtMs);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* selectWorkerRow(input.workerId);
          if (existing === undefined) {
            return yield* new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `Worker ${input.workerId} not found.`,
            });
          }

          const updatedRows = yield* sql<{ readonly worker_id: string }>`
              UPDATE factory_fleet_revocations
              SET
                wipe_confirmed_at_ms = ${wipedAtMs},
                wipe_verified_clean = ${input.verifiedClean ? 1 : 0},
                wipe_note = ${input.note ?? null}
              WHERE worker_id = ${input.workerId}
              RETURNING worker_id
            `;
          if (updatedRows.length === 0) {
            return yield* new WorkerRegistryError({
              reason: "not_found",
              workerId: input.workerId,
              message: `No revocation record found for worker ${input.workerId}.`,
            });
          }

          const record: WorkerWorkspaceWipeRecord = {
            workerId: input.workerId,
            wipedAtMs,
            verifiedClean: input.verifiedClean,
            note: input.note ?? null,
          };
          return record;
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Record workspace wipe", input.workerId)));
  });

  const getWorker: WorkerRegistryPort["Service"]["getWorker"] = Effect.fn(
    "WorkerRegistry.getWorker",
  )(function* (workerId) {
    const row = yield* selectWorkerRow(workerId).pipe(
      Effect.mapError(mapStoreError("Get worker", workerId)),
    );
    return row === undefined ? Option.none() : Option.some(descriptorOfRow(row));
  });

  const listWorkers: WorkerRegistryPort["Service"]["listWorkers"] = Effect.fn(
    "WorkerRegistry.listWorkers",
  )(function* (filter) {
    const rows = yield* sql<WorkerRow>`
        SELECT
          factory_fleet_workers.worker_id, host_name, os, labels_json, allowed_project_ids_json, capabilities_json,
          interactive_slots_total, headless_slots_total, status, isolation_mode,
          enrolled_at_ms, last_check_in_at_ms, clock_offset_ms, clock_uncertainty_ms, health_note,
          wipe_requested_at_ms, wipe_confirmed_at_ms, wipe_verified_clean,
          setup.expires_at_ms AS setup_expires_at_ms, setup.revoked_at_ms AS setup_used_at_ms,
          (SELECT MAX(acquired_at_ms) FROM factory_fleet_leases lease
            WHERE lease.worker_id = factory_fleet_workers.worker_id) AS last_lease_at_ms
        FROM factory_fleet_workers LEFT JOIN factory_fleet_revocations USING (worker_id)
        LEFT JOIN factory_fleet_worker_credentials setup
          ON setup.worker_id = factory_fleet_workers.worker_id
          AND last_check_in_at_ms IS NULL
          AND setup.kind = 'enrollment' AND setup.project_id IS NOT NULL
          AND (status <> 'revoked' OR NOT EXISTS (
            SELECT 1 FROM factory_fleet_worker_credentials issued
            WHERE issued.worker_id = setup.worker_id AND issued.credential_id <> setup.credential_id
          ))
        ORDER BY enrolled_at_ms ASC, factory_fleet_workers.worker_id ASC
      `.pipe(Effect.mapError(mapStoreError("List workers")));

    return rows.map(descriptorOfRow).filter((worker) => {
      if (filter?.status !== undefined && worker.status !== filter.status) return false;
      if (filter?.os !== undefined && worker.os !== filter.os) return false;
      if (
        filter?.projectId !== undefined &&
        worker.allowedProjectIds !== null &&
        !worker.allowedProjectIds.includes(filter.projectId)
      ) {
        return false;
      }
      return true;
    });
  });

  const issueShortLivedCredential: WorkerRegistryPort["Service"]["issueShortLivedCredential"] =
    Effect.fn("WorkerRegistry.issueShortLivedCredential")(function* (input) {
      const ttlMs = input.ttlMs ?? DEFAULT_SHORT_LIVED_TTL_MS;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId: input.workerId,
          message: `Short-lived credential ttlMs must be positive (got ${ttlMs}).`,
        });
      }
      const issuedAtMs = yield* currentTimeMs(input.nowMs);
      const expiresAtMs = issuedAtMs + Math.trunc(ttlMs);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* selectWorkerRow(input.workerId);
            if (row === undefined) {
              return yield* new WorkerRegistryError({
                reason: "not_found",
                workerId: input.workerId,
                message: `Worker ${input.workerId} not found.`,
              });
            }
            if (row.status === "revoked") {
              return yield* new WorkerRegistryError({
                reason: "worker_revoked",
                workerId: input.workerId,
                message: `Refusing to mint short-lived credential for revoked worker ${input.workerId}.`,
              });
            }
            const worker = descriptorOfRow(row);
            if (
              worker.allowedProjectIds !== null &&
              !worker.allowedProjectIds.includes(input.projectId)
            ) {
              return yield* new WorkerRegistryError({
                reason: "invalid_input",
                workerId: input.workerId,
                message: `Worker ${input.workerId} is not allowed to access project ${input.projectId}.`,
              });
            }

            const credentialId = WorkerCredentialId.make(`projcred:${NodeCrypto.randomUUID()}`);
            const token = signWorkerToken(
              {
                wid: input.workerId,
                cid: credentialId,
                kind: "short_lived",
                kid: keyId,
                pid: input.projectId,
                iat: issuedAtMs,
                exp: expiresAtMs,
                nonce: TrimmedNonEmptyString.make(NodeCrypto.randomBytes(16).toString("hex")),
              },
              signingSecret,
            );
            const tokenHash = sha256Hex(token);

            yield* sql`
                INSERT INTO factory_fleet_worker_credentials (
                  credential_id, worker_id, kind, project_id, token_sha256,
                  issued_at_ms, expires_at_ms, revoked_at_ms
                ) VALUES (
                  ${credentialId}, ${input.workerId}, ${"short_lived"}, ${input.projectId},
                  ${tokenHash}, ${issuedAtMs}, ${expiresAtMs}, ${null}
                )
              `;

            const issued: IssuedWorkerCredential = {
              credentialId,
              workerId: input.workerId,
              projectId: input.projectId,
              token,
              issuedAtMs,
              expiresAtMs,
            };
            return issued;
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Issue short-lived credential", input.workerId)));
    });

  const authenticateWorkerToken: WorkerRegistryPort["Service"]["authenticateWorkerToken"] =
    Effect.fn("WorkerRegistry.authenticateWorkerToken")(function* (workerId, bearerToken, scope) {
      return yield* verifyCredentialInDb(workerId, bearerToken, scope);
    });

  const reactivateWorker: WorkerRegistryAdmin["Service"]["reactivateWorker"] = Effect.fn(
    "WorkerRegistry.reactivateWorker",
  )(function* (workerId, options) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* selectWorkerRow(workerId);
          if (existing === undefined) {
            return yield* new WorkerRegistryError({
              reason: "not_found",
              workerId,
              message: `Worker ${workerId} not found.`,
            });
          }
          if (existing.status === "revoked") {
            return yield* new WorkerRegistryError({
              reason: "worker_revoked",
              workerId,
              message: `Revoked worker ${workerId} cannot be reactivated.`,
            });
          }
          if (options?.onlyDraining && existing.status !== "draining") {
            return yield* new WorkerRegistryError({
              reason: "invalid_input",
              workerId,
              message: "Only a paused worker can resume.",
            });
          }
          yield* sql`
              UPDATE factory_fleet_workers
              SET status = ${"active"}, drain_reason = ${null}
              WHERE worker_id = ${workerId}
            `;
          const updated = yield* selectWorkerRow(workerId);
          return descriptorOfRow(updated ?? { ...existing, status: "active" });
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Reactivate worker", workerId)));
  });

  const rotateWorkerCredential: WorkerRegistryAdmin["Service"]["rotateWorkerCredential"] =
    Effect.fn("WorkerRegistry.rotateWorkerCredential")(function* (workerId, rotateOptions) {
      const ttlMs = rotateOptions?.ttlMs ?? enrollmentTtlMs;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: `Enrollment credential ttlMs must be positive (got ${ttlMs}).`,
        });
      }
      const issuedAtMs = yield* currentTimeMs(rotateOptions?.nowMs);
      const expiresAtMs = issuedAtMs + Math.trunc(ttlMs);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* selectWorkerRow(workerId);
            if (existing === undefined) {
              return yield* new WorkerRegistryError({
                reason: "not_found",
                workerId,
                message: `Worker ${workerId} not found.`,
              });
            }
            if (existing.status === "revoked") {
              return yield* new WorkerRegistryError({
                reason: "worker_revoked",
                workerId,
                message: `Cannot rotate credentials for revoked worker ${workerId}.`,
              });
            }

            yield* sql`
                UPDATE factory_fleet_worker_credentials
                SET revoked_at_ms = COALESCE(revoked_at_ms, ${issuedAtMs})
                WHERE worker_id = ${workerId}
                  AND kind = ${"enrollment"}
                  AND revoked_at_ms IS NULL
              `;

            const credentialId = WorkerCredentialId.make(`wcred:${NodeCrypto.randomUUID()}`);
            const enrollmentToken = signWorkerToken(
              {
                wid: workerId,
                cid: credentialId,
                kind: "enrollment",
                kid: keyId,
                iat: issuedAtMs,
                // A sliding credential's expiry lives only in SQLite so check-ins can extend it.
                ...(rotateOptions?.sliding ? {} : { exp: expiresAtMs }),
                nonce: TrimmedNonEmptyString.make(NodeCrypto.randomBytes(16).toString("hex")),
              },
              signingSecret,
            );
            const tokenHash = sha256Hex(enrollmentToken);

            yield* sql`
                INSERT INTO factory_fleet_worker_credentials (
                  credential_id, worker_id, kind, project_id, token_sha256,
                  issued_at_ms, expires_at_ms, revoked_at_ms
                ) VALUES (
                  ${credentialId}, ${workerId}, ${"enrollment"}, ${null}, ${tokenHash},
                  ${issuedAtMs}, ${expiresAtMs}, ${null}
                )
              `;

            return {
              worker: descriptorOfRow(existing),
              enrollmentToken,
              credentialId,
            } satisfies RotatedWorkerCredential;
          }),
        )
        .pipe(Effect.mapError(mapStoreError("Rotate worker credential", workerId)));
    });

  const exchangeSetupCode: WorkerRegistryAdmin["Service"]["exchangeSetupCode"] = Effect.fn(
    "WorkerRegistry.exchangeSetupCode",
  )(function* (workerId, projectId, code) {
    const invalid = new WorkerRegistryError({
      reason: "invalid_token",
      workerId,
      message: "Worker setup is no longer valid.",
    });
    if (!/^fws1_[A-Za-z0-9_-]{43}$/.test(code)) return yield* invalid;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Claim the digest before issuing a bearer. A failed exchange rolls both writes back.
          const claimed = yield* sql<{ readonly expires_at_ms: number }>`
          UPDATE factory_fleet_worker_credentials SET revoked_at_ms = ${yield* serverTimeMs()}
          WHERE worker_id = ${workerId} AND project_id = ${projectId}
            AND kind = 'enrollment' AND token_sha256 = ${sha256Hex(code)}
            AND revoked_at_ms IS NULL AND expires_at_ms IS NOT NULL
          RETURNING expires_at_ms
        `;
          if (!claimed[0] || claimed[0].expires_at_ms <= (yield* serverTimeMs()))
            return yield* invalid;
          const row = yield* selectWorkerRow(workerId);
          if (!row || row.status === "revoked") return yield* invalid;
          const worker = descriptorOfRow(row);
          if (worker.allowedProjectIds?.length !== 1 || worker.allowedProjectIds[0] !== projectId)
            return yield* invalid;
          return yield* rotateWorkerCredential(workerId, { sliding: true });
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Exchange worker setup code", workerId)));
  });

  const checkSetupCode: WorkerRegistryAdmin["Service"]["checkSetupCode"] = Effect.fn(
    "WorkerRegistry.checkSetupCode",
  )(function* (workerId, projectId, code) {
    const invalid = new WorkerRegistryError({
      reason: "invalid_token",
      workerId,
      message: "Worker setup is no longer valid.",
    });
    if (!/^fws1_[A-Za-z0-9_-]{43}$/.test(code)) return yield* invalid;
    const now = yield* serverTimeMs();
    const [unspent] = yield* sql<{ readonly worker_id: string }>`
      SELECT worker_id FROM factory_fleet_worker_credentials
      WHERE worker_id = ${workerId} AND project_id = ${projectId}
        AND kind = 'enrollment' AND token_sha256 = ${sha256Hex(code)}
        AND revoked_at_ms IS NULL AND expires_at_ms IS NOT NULL AND expires_at_ms > ${now}
    `.pipe(Effect.mapError(mapStoreError("Check worker setup code", workerId)));
    const row = unspent
      ? yield* selectWorkerRow(workerId).pipe(
          Effect.mapError(mapStoreError("Check worker setup code", workerId)),
        )
      : undefined;
    if (!row || row.status === "revoked") return yield* invalid;
    return descriptorOfRow(row);
  });

  const reissueSetupCode: WorkerRegistryAdmin["Service"]["reissueSetupCode"] = Effect.fn(
    "WorkerRegistry.reissueSetupCode",
  )(function* (workerId) {
    const enrollmentToken = newSetupCode();
    const issuedAtMs = yield* serverTimeMs();
    const setupExpiresAtMs = issuedAtMs + SETUP_TTL_MS;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          // Rewriting the one setup row keeps the worker listed once and makes the old code miss.
          const [updated] = yield* sql<{ readonly credential_id: string }>`
          UPDATE factory_fleet_worker_credentials
          SET token_sha256 = ${sha256Hex(enrollmentToken)}, issued_at_ms = ${issuedAtMs},
            expires_at_ms = ${setupExpiresAtMs}
          WHERE worker_id = ${workerId} AND kind = 'enrollment' AND project_id IS NOT NULL
            AND revoked_at_ms IS NULL
            AND EXISTS (
              SELECT 1 FROM factory_fleet_workers
              WHERE worker_id = ${workerId} AND status <> 'revoked' AND last_check_in_at_ms IS NULL
            )
          RETURNING credential_id
        `;
          const row = updated ? yield* selectWorkerRow(workerId) : undefined;
          if (!updated || !row)
            return yield* new WorkerRegistryError({
              reason: "invalid_input",
              workerId,
              message:
                "Only a worker that has not used its setup command can get a new one. Remove it and add it again.",
            });
          const credentialId = WorkerCredentialId.make(updated.credential_id);
          return { worker: descriptorOfRow(row), enrollmentToken, credentialId, setupExpiresAtMs };
        }),
      )
      .pipe(Effect.mapError(mapStoreError("Reissue worker setup code", workerId)));
  });

  // Only the enrollment credential held at removal can receive or acknowledge a wipe.
  const authorizeWorkspaceWipe: WorkerRegistryAdmin["Service"]["authorizeWorkspaceWipe"] =
    Effect.fn("WorkerRegistry.authorizeWorkspaceWipe")(function* (workerId, bearerToken) {
      const worker = yield* verifyCredentialInDb(workerId, bearerToken, {
        requiredKind: "enrollment",
        allowRevoked: true,
      });
      if (worker.status !== "revoked") {
        return yield* new WorkerRegistryError({
          reason: "invalid_input",
          workerId,
          message: "No wipe requested.",
        });
      }
    });

  const confirmWorkspaceWipe: WorkerRegistryAdmin["Service"]["confirmWorkspaceWipe"] = Effect.fn(
    "WorkerRegistry.confirmWorkspaceWipe",
  )(function* (input) {
    yield* authorizeWorkspaceWipe(input.workerId, input.bearerToken);
    return yield* recordWorkspaceWipe({
      workerId: input.workerId,
      verifiedClean: input.verifiedClean,
      ...(input.note === undefined ? {} : { note: input.note }),
      wipedAtMs: yield* serverTimeMs(),
    });
  });

  const portService = WorkerRegistryPort.of({
    enroll,
    checkIn,
    updateLabels,
    drain,
    revoke,
    recordWorkspaceWipe,
    getWorker,
    listWorkers,
    issueShortLivedCredential,
    authenticateWorkerToken,
  });

  const adminService = WorkerRegistryAdmin.of({
    exchangeSetupCode,
    checkSetupCode,
    reissueSetupCode,
    reactivateWorker,
    rotateWorkerCredential,
    authorizeWorkspaceWipe,
    confirmWorkspaceWipe,
  });

  adminHandleByPort.set(portService, adminService);
  return { portService, adminService };
});

export const layerWith = (
  options?: WorkerRegistryOptions,
): Layer.Layer<WorkerRegistryPort, never, SqlClient.SqlClient> =>
  Layer.effect(
    WorkerRegistryPort,
    make(options).pipe(Effect.map(({ portService }) => portService)),
  );

export const layerWithAdmin = (
  options?: WorkerRegistryOptions,
): Layer.Layer<WorkerRegistryPort | WorkerRegistryAdmin, never, SqlClient.SqlClient> => {
  const portLayer = layerWith(options);
  const adminOnlyLayer = Layer.effect(
    WorkerRegistryAdmin,
    Effect.gen(function* () {
      const port = yield* WorkerRegistryPort;
      const admin = getWorkerRegistryAdmin(port);
      if (admin === null) {
        return yield* Effect.die("WorkerRegistryAdmin missing on WorkerRegistryPort instance");
      }
      return admin;
    }),
  );
  return Layer.provideMerge(adminOnlyLayer, portLayer);
};

export const layer: Layer.Layer<WorkerRegistryPort, never, SqlClient.SqlClient> = layerWith();
