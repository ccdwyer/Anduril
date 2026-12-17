import { RegistryContext } from "@effect/atom-react";
import {
  FACTORY_BUILDS_PLUGIN,
  type EnvironmentId,
  type FactoryRolesListProjectMembersResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useId, useState } from "react";
import { Switch } from "../../components/ui/switch";
import { saveConnection } from "./connectionRpc";

type Setup = NonNullable<FactoryRolesListProjectMembersResult["readiness"]>;

/** The project owner's switch for builds. A server setting, when present, decides instead. */
export function BuildsSetup({
  environmentId,
  setup,
  owner,
  serverAdmin,
  refresh,
}: {
  environmentId: EnvironmentId;
  setup: Setup;
  owner: boolean;
  serverAdmin: boolean;
  refresh: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const switchId = useId();
  const on = setup.execution;

  const toggle = async (enabled: boolean) => {
    if (status === "saving") return;
    setStatus("saving");
    let saved = false;
    try {
      const result = await saveConnection(registry, environmentId, {
        projectId: setup.projectId,
        pluginName: FACTORY_BUILDS_PLUGIN,
        enabled,
        expectedUpdatedAtMs: setup.executionUpdatedAtMs ?? null,
        secretBindings: {},
        config: {},
      });
      const binding = AsyncResult.isSuccess(result) && result.value.binding;
      saved =
        !!binding &&
        binding.projectId === setup.projectId &&
        binding.pluginName === FACTORY_BUILDS_PLUGIN &&
        binding.enabled === enabled;
    } catch {
      // Reported below; the refresh shows whatever was saved.
    }
    setStatus(saved ? "idle" : "failed");
    refresh();
  };

  if (setup.executionPinned)
    return (
      <span>
        {on
          ? gt`Switched on for every project by the server setting`
          : gt`Switched off for every project by the server setting`}{" "}
        <code>ANDURIL_FACTORY_EXECUTION_ENABLED</code>
        {serverAdmin ? gt`. Remove it to let each project owner decide.` : "."}
      </span>
    );
  if (!owner) return <span>{on ? gt`On` : gt`Ask a project owner to switch builds on.`}</span>;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center gap-2">
        <Switch
          id={switchId}
          size="sm"
          checked={on}
          disabled={status === "saving"}
          onCheckedChange={(checked) => void toggle(checked)}
        />
        <label htmlFor={switchId}>{on ? gt`On` : gt`Off`}</label>
      </div>
      {status === "failed" && (
        <span role="alert">{gt`Couldn't change the switch. Someone may have just changed it. Check it above and try again.`}</span>
      )}
    </div>
  );
}
