import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  PreviewCard,
  PreviewCardId,
  PreviewEdgeState,
} from "@t3tools/contracts/factoryPreview";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class PreviewStoreError extends Schema.TaggedError<PreviewStoreError>()(
  "PreviewStoreError",
  {
    reason: Schema.Literals(["not_found", "invalid_card", "store"]),
    message: Schema.String,
  },
) {}

export interface MarkPreviewEdgeStateInput {
  readonly cardId: PreviewCardId;
  readonly state: PreviewEdgeState;
  readonly detail: string | null;
  readonly remoteRef?: string | null;
  readonly previewUrl?: string | null;
  readonly expiresAtMs?: number | null;
  readonly updatedAtMs?: number;
}

/** B2-9 / B2-10 port: durable preview card store with explicit edge-state transitions. */
export class PreviewStorePort extends Context.Service<
  PreviewStorePort,
  {
    readonly upsertCard: (card: PreviewCard) => Effect.Effect<PreviewCard, PreviewStoreError>;
    readonly listByRequest: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<ReadonlyArray<PreviewCard>, PreviewStoreError>;
    readonly getCard: (
      cardId: PreviewCardId,
    ) => Effect.Effect<Option.Option<PreviewCard>, PreviewStoreError>;
    readonly markEdgeState: (
      input: MarkPreviewEdgeStateInput,
    ) => Effect.Effect<PreviewCard, PreviewStoreError>;
  }
>()("t3/factory/preview/PreviewStorePort") {}
