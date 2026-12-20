import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FolderOpenIcon } from "lucide-react";

import { dispatchCommandPalette } from "../../commandPaletteStore";
import { useCanSetUpComputer } from "./ComputerSetupHost";
import { ToolCheck, useComputerCheck } from "./ComputerChecks";
import { Button } from "../ui/button";

export function TeamProjectSetup({
  environmentId,
  disabled = false,
}: {
  environmentId: EnvironmentId | null;
  disabled?: boolean;
}) {
  const allowed = useCanSetUpComputer(environmentId);
  if (!environmentId || !allowed) return null;

  return <ProjectSteps key={environmentId} environmentId={environmentId} disabled={disabled} />;
}

function ProjectSteps({
  environmentId,
  disabled,
}: {
  environmentId: EnvironmentId;
  disabled: boolean;
}) {
  const gt = useGT();
  const state = useComputerCheck(environmentId);
  return (
    <section className="rounded-xl border bg-card p-5 text-left">
      <h2 className="font-semibold text-foreground">{gt`Set up a team project`}</h2>
      <div className="my-3 space-y-2 border-y py-3">
        <ToolCheck state={state} />
        {(state.restarting || (!state.busy && !state.info?.tools?.git)) && (
          <Button
            size="compact"
            variant="outline"
            disabled={!!state.busy}
            onClick={() => void state.check()}
          >{gt`Check again`}</Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <div className="min-w-0 flex-1 basis-60">
          {state.info?.webChecks?.enabled && !state.restarting && (
            <p className="text-sm font-medium">{gt`3. Choose your project`}</p>
          )}
          <p className="mt-1 text-sm text-pretty text-muted-foreground">
            {gt`Choose a folder to check its dependencies and set up a coding agent.`}
          </p>
        </div>
        <Button
          variant={state.info?.webChecks?.enabled ? "default" : "outline"}
          disabled={disabled || state.restarting}
          onClick={() => dispatchCommandPalette({ _tag: "OpenTeamProject", environmentId })}
        >
          <FolderOpenIcon aria-hidden className="size-4" />
          <T>Choose folder</T>
        </Button>
      </div>
    </section>
  );
}
