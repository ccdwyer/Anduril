import {
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FolderOpenIcon } from "lucide-react";

import { dispatchCommandPalette } from "../../commandPaletteStore";
import { useEnvironmentScope } from "../../state/session";
import { WelcomeTools } from "./ComputerChecks";
import { Button } from "../ui/button";

export function TeamProjectSetup({
  environmentId,
  disabled = false,
}: {
  environmentId: EnvironmentId | null;
  disabled?: boolean;
}) {
  const gt = useGT();
  const admin = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canBrowse = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canAdd = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  if (!environmentId || !admin || !canBrowse || !canAdd) return null;

  return (
    <section className="flex flex-wrap items-center gap-4 rounded-xl border bg-card p-5 text-left">
      <div className="min-w-0 flex-1 basis-60">
        <h2 className="font-semibold text-foreground">{gt`Set up a team project`}</h2>
        <p className="mt-1 text-sm text-pretty text-muted-foreground">
          {gt`Choose a folder to check its dependencies and set up a coding agent.`}
        </p>
      </div>
      <Button
        disabled={disabled}
        onClick={() => dispatchCommandPalette({ _tag: "OpenTeamProject", environmentId })}
      >
        <FolderOpenIcon aria-hidden className="size-4" />
        <T>Choose folder</T>
      </Button>
      <WelcomeTools environmentId={environmentId} />
    </section>
  );
}
