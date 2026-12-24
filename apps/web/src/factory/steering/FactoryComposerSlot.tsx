import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { FactoryComposerSnapshot } from "./factoryComposerModel";
import { FactorySteeringComposer, type FactorySteeringTransport } from "./FactorySteeringComposer";

/** The server's composer state for one request, with the RPCs that act on it. */
export interface FactoryComposerConnection {
  readonly requestId?: FactoryRequestId;
  readonly snapshot: FactoryComposerSnapshot;
  /** The id the server stamps on this caller's Sends; null when this caller cannot send. */
  readonly author: SteeringAuthorId | null;
  readonly transport: FactorySteeringTransport;
  readonly formatServerTime: (serverMs: number) => string;
  /** The server's time as recorded, with the date and seconds, for entries that outlast the run. */
  readonly formatServerDateTime: (serverMs: number) => string;
}

/**
 * Fable, 2026-12-06: while the request has an active factory run, the factory composer takes the
 * stock composer's place on the request's root and child threads, so no Send skips the receipt
 * and hold. Otherwise the stock composer renders exactly as it would without the factory.
 */
export const usesFactoryComposer = (
  connection: FactoryComposerConnection | "checking" | null,
): connection is FactoryComposerConnection =>
  connection !== null && connection !== "checking" && connection.snapshot.active;

export function FactoryComposerSlot(props: {
  readonly connection: FactoryComposerConnection;
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly viewedThreadId: ThreadId;
  readonly draftTarget: ComposerThreadTarget;
  readonly offline: boolean;
}) {
  const { connection } = props;
  return (
    <FactorySteeringComposer
      // Reviewed actions belong to one caller in one thread.
      key={JSON.stringify([
        props.environmentId,
        props.requestId,
        props.viewedThreadId,
        connection.author,
      ])}
      environmentId={props.environmentId}
      requestId={props.requestId}
      viewedThreadId={props.viewedThreadId}
      draftTarget={props.draftTarget}
      snapshot={connection.snapshot}
      author={connection.author}
      offline={props.offline}
      transport={connection.transport}
      formatServerTime={connection.formatServerTime}
      formatServerDateTime={connection.formatServerDateTime}
    />
  );
}
