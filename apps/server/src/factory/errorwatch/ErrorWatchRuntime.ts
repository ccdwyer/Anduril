import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import type { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import type { ExecutionRpc } from "../execution/ExecutionRpc.ts";
import * as ErrorWatchDraftBoard from "./ErrorWatchDraftBoard.ts";
import * as ErrorWatchProposals from "./ErrorWatchProposals.ts";
import * as ErrorWatchRpc from "./ErrorWatchRpc.ts";

/**
 * The owner-facing side of error watch: the RPC, proposal decisions and the draft board. It needs
 * Delivery's ExecutionRpc and its ledger, composed after C2Runtime, so the server binds it beside
 * Execution rather than inside either runtime. Recording and blame stay with C2's observers.
 */
export const layer: Layer.Layer<
  | ErrorWatchRpc.ErrorWatchRpc
  | ErrorWatchProposals.ErrorWatchProposals
  | ErrorWatchDraftBoard.ErrorWatchDraftBoard,
  never,
  SqlClient.SqlClient | ProjectRolePort | ExecutionRpc | ExecutionLedgerStore
> = ErrorWatchRpc.layer.pipe(
  Layer.provideMerge(
    ErrorWatchProposals.layer.pipe(Layer.provideMerge(ErrorWatchDraftBoard.layer)),
  ),
);
