import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import { create } from "zustand";

import type { SteeringComposerSelection } from "./steeringComposer.logic";
import type { SteeringOutbox } from "./steeringOutbox";
import { browserSendStorage, loadPendingSends, syncPendingSends } from "./steeringSendStorage";

/**
 * Who a thread's draft is for. Kept beside the outbox, keyed by the viewed thread like the draft
 * text itself, so leaving and returning to a thread never re-addresses its draft.
 */
export interface SteeringRecipient {
  readonly selection: SteeringComposerSelection | null;
  /** `selection` is the draft's automatic pin rather than the PM's own pick. */
  readonly autoPinned: boolean;
  /** Change or "Choose who receives it" asked for an explicit pick. */
  readonly picking: boolean;
}

export const NO_RECIPIENT: SteeringRecipient = {
  selection: null,
  autoPinned: false,
  picking: false,
};

/**
 * Outboxes live outside the composer, so a Send survives the composer swapping back to the stock
 * one, a thread switch, or a remount. Only Sends with no receipt yet are stored in the browser
 * (S4): after a reload they go again under their own command ids, and everything else comes from
 * the server's records.
 */
interface SteeringOutboxStore {
  readonly outboxes: Readonly<Record<string, SteeringOutbox>>;
  readonly update: (
    key: string,
    change: (outbox: SteeringOutbox) => SteeringOutbox,
    source?: "local" | "storage",
  ) => void;
  readonly recipients: Readonly<Record<string, SteeringRecipient>>;
  readonly setRecipient: (key: string, change: Partial<SteeringRecipient>) => void;
}

const EMPTY: SteeringOutbox = [];

export const steeringOutboxKey = (environmentId: EnvironmentId, requestId: FactoryRequestId) =>
  JSON.stringify([environmentId, requestId]);

export const steeringRecipientKey = (
  environmentId: EnvironmentId,
  requestId: FactoryRequestId,
  viewedThreadId: ThreadId | null,
) => JSON.stringify([environmentId, requestId, viewedThreadId]);

/** The outbox key's environment, so a Send can be retried with no composer mounted. */
export const steeringOutboxEnvironment = (key: string): EnvironmentId =>
  (JSON.parse(key) as [EnvironmentId, FactoryRequestId])[0];

export const useSteeringOutboxStore = create<SteeringOutboxStore>()((set) => ({
  outboxes: loadPendingSends(browserSendStorage()),
  recipients: {},
  setRecipient: (key, change) =>
    set((state) => ({
      recipients: {
        ...state.recipients,
        [key]: { ...(state.recipients[key] ?? NO_RECIPIENT), ...change },
      },
    })),
  update: (key, change, source = "local") =>
    set((state) => {
      const current = state.outboxes[key] ?? EMPTY;
      const next = change(current);
      if (next === current) return state;
      // Mirroring another tab must never write our older copy over its explicit resend.
      if (source === "local")
        syncPendingSends(browserSendStorage(), { [key]: current }, { [key]: next });
      return { outboxes: { ...state.outboxes, [key]: next } };
    }),
}));

export const selectSteeringOutbox =
  (key: string) =>
  (state: SteeringOutboxStore): SteeringOutbox =>
    state.outboxes[key] ?? EMPTY;
