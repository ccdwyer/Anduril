import * as Workspace from "@t3tools/client-runtime/state/workspace";

import { requiresFactoryUpdate, factoryUpdateMessage } from "@t3tools/client-runtime/connection";
import { mSource, msg } from "gt-react-native";
import type { WorkspaceState } from "../../state/workspaceModel";

export type { HomeEmptyState } from "@t3tools/client-runtime/state/workspace";

export function workspaceNeedsUpdate(state: WorkspaceState) {
  return requiresFactoryUpdate({ phase: state.connectionState, error: state.connectionError });
}

export function deriveHomeEmptyState(
  catalogState: WorkspaceState,
  projectCount: number,
  resolve = mSource,
) {
  if (workspaceNeedsUpdate(catalogState)) {
    return {
      title: resolve(msg("Update required")),
      detail: resolve(factoryUpdateMessage),
      loading: false,
      showsAddEnvironment: false,
    };
  }
  return Workspace.deriveHomeEmptyState(catalogState, projectCount, resolve);
}
