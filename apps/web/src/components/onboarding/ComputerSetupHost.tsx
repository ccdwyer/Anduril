import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { MonitorCheckIcon } from "lucide-react";
import { lazy, Suspense } from "react";
import { create } from "zustand";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";

type Target = {
  environmentId: EnvironmentId;
  projectId?: ProjectId;
  onClose?: () => void;
  /** Stay hidden, and close, when the check finds nothing left to do. */
  onlyIfNeeded?: boolean;
};
const useSetup = create<{ target: Target | null }>(() => ({ target: null }));
const SetupDialog = lazy(() => import("./ComputerSetupDialog"));
export function openComputerSetup(target: Target) {
  useSetup.setState({ target });
}
export function useCanSetUpComputer(id: EnvironmentId | null) {
  const maintain = useEnvironmentScope(id, AuthEnvironmentMaintainScope);
  const access = useEnvironmentScope(id, AuthAccessWriteScope);
  const read = useEnvironmentScope(id, AuthFilesystemReadScope);
  const write = useEnvironmentScope(id, AuthFilesystemWriteScope);
  const operate = useEnvironmentScope(id, AuthTerminalOperateScope);
  const view = useEnvironmentScope(id, AuthOrchestrationReadScope);
  const change = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  return view && change && maintain && access && read && write && operate;
}
export function ComputerSetupButton(target: Target) {
  const gt = useGT();
  const allowed = useCanSetUpComputer(target.environmentId);
  if (!allowed) return null;
  return (
    <Button variant="outline" size="compact" onClick={() => openComputerSetup(target)}>
      <MonitorCheckIcon aria-hidden />
      {gt`Computer setup`}
    </Button>
  );
}
function SetupForComputer({ target }: { target: Target }) {
  const allowed = useCanSetUpComputer(target.environmentId);
  if (!allowed) return null;
  return (
    <Suspense fallback={null}>
      <SetupDialog
        {...target}
        close={() => {
          useSetup.setState({ target: null });
          target.onClose?.();
        }}
      />
    </Suspense>
  );
}
export function ComputerSetupHost() {
  const target = useSetup((s) => s.target);
  return target ? <SetupForComputer key={JSON.stringify(target)} target={target} /> : null;
}
