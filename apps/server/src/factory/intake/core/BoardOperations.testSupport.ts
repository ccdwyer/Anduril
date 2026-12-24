import { FactoryKnownBoardStates } from "@t3tools/contracts/factoryIntake";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { readBoardOperations as read } from "./BoardOperations.ts";

const decodeStates = Schema.decodeUnknownEffect(Schema.Array(FactoryKnownBoardStates));
export const checkBoardStates = (operations: readonly unknown[]) =>
  decodeStates(operations).pipe(Effect.orDie);

export const readBoardOperations = (...args: Parameters<typeof read>) =>
  read(...args).pipe(
    Effect.map(({ operations }) => operations),
    Effect.tap(checkBoardStates),
  );
