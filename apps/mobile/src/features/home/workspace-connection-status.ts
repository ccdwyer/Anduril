import * as Workspace from "@t3tools/client-runtime/state/workspace";

import { workspaceNeedsUpdate } from "./home-empty-state";
import { mSource } from "gt-react-native";
import type { WorkspaceState } from "../../state/workspaceModel";

export type { WorkspaceConnectionStatusPresentation } from "@t3tools/client-runtime/state/workspace";

export function workspaceConnectionStatusPresentation(
  state: WorkspaceState,
  resolve = mSource,
  syncingRows = false,
  quietSync = false,
) {
  if (workspaceNeedsUpdate(state)) return null;
  return Workspace.workspaceConnectionStatusPresentation(state, resolve, syncingRows, quietSync);
}
