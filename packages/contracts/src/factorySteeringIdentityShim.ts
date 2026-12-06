// Placeholder factory identities until the coordinator's `factory.ts` lands, with its names and
// brands. Integration deletes this file and its index export; `factorySteering.ts` then imports
// from `./factory.ts`.
import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** The PM's thread. */
export const FactoryRequestId = ThreadId;
export type FactoryRequestId = typeof FactoryRequestId.Type;
export const FactoryStepId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryStepId"));
export type FactoryStepId = typeof FactoryStepId.Type;
export const FactoryAttemptId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryAttemptId"));
export type FactoryAttemptId = typeof FactoryAttemptId.Type;
export const FactoryIntentRevision = NonNegativeInt.pipe(Schema.brand("FactoryIntentRevision"));
export type FactoryIntentRevision = typeof FactoryIntentRevision.Type;
export const FactoryEmitterId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryEmitterId"));
export type FactoryEmitterId = typeof FactoryEmitterId.Type;
export const FactoryEmitterEpoch = PositiveInt.pipe(Schema.brand("FactoryEmitterEpoch"));
export type FactoryEmitterEpoch = typeof FactoryEmitterEpoch.Type;
export const FactoryTurnEpoch = PositiveInt.pipe(Schema.brand("FactoryTurnEpoch"));
export type FactoryTurnEpoch = typeof FactoryTurnEpoch.Type;
export const FactoryLeaseFence = PositiveInt.pipe(Schema.brand("FactoryLeaseFence"));
export type FactoryLeaseFence = typeof FactoryLeaseFence.Type;
