import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { openComputerSetup } from "../../components/onboarding/ComputerSetupHost";
import { Button } from "../../components/ui/button";

/** Opens the computer setup on its agents. Offer it only to someone who may set up the computer. */
export function ConnectAiAccount({
  environmentId,
  projectId,
  onClose,
  size = "sm",
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  onClose?: (() => void) | undefined;
  size?: "sm" | "compact";
}) {
  const gt = useGT();
  return (
    <Button
      size={size}
      onClick={() =>
        openComputerSetup({ environmentId, projectId, ...(onClose ? { onClose } : {}) })
      }
    >{gt`Connect an AI account`}</Button>
  );
}
