import type { EnvironmentId, FactoryRequestId } from "@t3tools/contracts";

import type { FactoryComposerConnection } from "./FactoryComposerSlot";

/**
 * The request's composer state and steering RPCs. Steering owns the server side
 * (`factory.steering.getComposerState`, `send`, `confirm`/`withdraw`/`clarify`, `stop`); until
 * those RPCs are on this base, no request reports an active factory run here and every thread
 * keeps the stock composer.
 */
// oxlint-disable-next-line t3code/no-hookless-use-function -- seam: the RPC query hook replaces this body
export function useFactoryComposerConnection(
  _input: { readonly environmentId: EnvironmentId; readonly requestId: FactoryRequestId } | null,
): FactoryComposerConnection | null {
  return null;
}
