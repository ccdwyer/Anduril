import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

import { ArtifactStorePort, type ArtifactStoreError } from "../artifacts/ArtifactStorePort.ts";
import { VerdictPort, type VerdictPortError } from "./VerdictPort.ts";
import { makeRevisionsLeaveSteps } from "../../steering/revisionScope.ts";
import * as SteeringClassification from "../../steering/SteeringClassification.ts";
import type * as SteeringCoordinatorPort from "../../steering/SteeringCoordinatorPort.ts";

export class EvidenceInvalidationError extends Schema.TaggedError<EvidenceInvalidationError>()(
  "EvidenceInvalidationError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface InvalidationSummary {
  readonly invalidatedArtifacts: number;
  readonly invalidatedVerdicts: number;
}

/**
 * B2-2 / B2-3: scope-targeted invalidation on material steer. Uses `revisionScope.ts` so only
 * artifacts and verdicts overlapping affected steps are invalidated; unaffected branches retain
 * their valid proof.
 */
export class EvidenceInvalidation extends Context.Service<
  EvidenceInvalidation,
  {
    readonly invalidateOnMaterialSteer: (input: {
      readonly requestId: FactoryRequestId;
      readonly commandId: CommandId;
      readonly affectedStepIds: ReadonlyArray<FactoryStepId>;
      readonly invalidatedAtMs?: number;
    }) => Effect.Effect<InvalidationSummary, ArtifactStoreError | VerdictPortError>;
    /** True iff every revision since `fromRevision` leaves `stepIds` unaffected per `revisionScope.ts`. */
    readonly isScopeCurrent: (input: {
      readonly requestId: FactoryRequestId;
      readonly fromRevision: FactoryIntentRevision;
      readonly stepIds: ReadonlyArray<FactoryStepId>;
    }) => Effect.Effect<
      boolean,
      SqlError.SqlError | SteeringCoordinatorPort.SteeringCoordinatorError
    >;
  }
>()("t3/factory/evidence/verdicts/EvidenceInvalidation") {}

const make = Effect.gen(function* () {
  const artifacts = yield* ArtifactStorePort;
  const verdicts = yield* VerdictPort;
  const revisionsLeaveSteps = yield* makeRevisionsLeaveSteps;

  const invalidateOnMaterialSteer: EvidenceInvalidation["Service"]["invalidateOnMaterialSteer"] =
    Effect.fn("EvidenceInvalidation.invalidateOnMaterialSteer")(function* ({
      requestId,
      commandId,
      affectedStepIds,
      invalidatedAtMs,
    }) {
      if (affectedStepIds.length === 0) {
        return { invalidatedArtifacts: 0, invalidatedVerdicts: 0 };
      }
      const invalidatedArtifacts = yield* artifacts.invalidateForSteps({
        requestId,
        stepIds: affectedStepIds,
        commandId,
        ...(invalidatedAtMs === undefined ? {} : { invalidatedAtMs }),
      });
      const invalidatedVerdicts = yield* verdicts.invalidateForSteps({
        requestId,
        stepIds: affectedStepIds,
        commandId,
        ...(invalidatedAtMs === undefined ? {} : { invalidatedAtMs }),
      });
      return { invalidatedArtifacts, invalidatedVerdicts };
    });

  const isScopeCurrent: EvidenceInvalidation["Service"]["isScopeCurrent"] = Effect.fn(
    "EvidenceInvalidation.isScopeCurrent",
  )(function* ({ requestId, fromRevision, stepIds }) {
    return yield* revisionsLeaveSteps({
      requestId,
      from: fromRevision,
      stepIds,
    });
  });

  return EvidenceInvalidation.of({
    invalidateOnMaterialSteer,
    isScopeCurrent,
  });
});

export const layer = Layer.effect(EvidenceInvalidation, make);

/**
 * Provides `SteeringClassification.EvidenceInvalidationHook` backed by `EvidenceInvalidation`
 * so Wave 2 can wire material-steer invalidation directly into `SteeringClassification`.
 */
export const invalidationHookLayer = Layer.effect(
  SteeringClassification.EvidenceInvalidationHook,
  Effect.map(EvidenceInvalidation, (invalidation) =>
    SteeringClassification.EvidenceInvalidationHook.of({
      onMaterialRevision: Effect.fn("EvidenceInvalidationHook.onMaterialRevision")((event) =>
        invalidation
          .invalidateOnMaterialSteer({
            requestId: event.requestId,
            commandId: event.commandId,
            affectedStepIds: event.affectedStepIds,
          })
          .pipe(
            Effect.asVoid,
            Effect.tapCause((cause) =>
              Effect.logWarning("factory.evidence.invalidation-hook-failed", {
                requestId: event.requestId,
                commandId: event.commandId,
                cause,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new EvidenceInvalidationError({
                  message: `Evidence invalidation failed for ${event.requestId} (${event.commandId}): ${cause.message}`,
                  cause,
                }),
            ),
          ),
      ),
    }),
  ),
);
