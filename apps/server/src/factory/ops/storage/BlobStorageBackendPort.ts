import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class BlobStorageBackendPortError extends Schema.TaggedError<BlobStorageBackendPortError>()(
  "BlobStorageBackendPortError",
  {
    reason: Schema.Literals(["not_found", "invalid_key", "io_error", "store"]),
    message: Schema.String,
    sha256: Schema.optional(Schema.String),
  },
) {}

/**
 * E-8 / E-10 / E-11 port: pluggable content-addressed blob storage backend (local FS for solo
 * deployments, S3-compatible object store for team deployments).
 */
export class BlobStorageBackendPort extends Context.Service<
  BlobStorageBackendPort,
  {
    readonly putBlob: (
      sha256: Sha256Hex,
      bytes: Uint8Array,
    ) => Effect.Effect<void, BlobStorageBackendPortError>;
    readonly getBlob: (
      sha256: Sha256Hex,
    ) => Effect.Effect<Option.Option<Uint8Array>, BlobStorageBackendPortError>;
    readonly deleteBlob: (sha256: Sha256Hex) => Effect.Effect<boolean, BlobStorageBackendPortError>;
    readonly hasBlob: (sha256: Sha256Hex) => Effect.Effect<boolean, BlobStorageBackendPortError>;
  }
>()("t3/factory/ops/storage/BlobStorageBackendPort") {}
