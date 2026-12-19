import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  PROJECT_CHECKS,
  projectCommand,
  projectScripts,
  type EnvironmentId,
  type PluginProjectBinding,
  type ProjectId,
  type FactoryCheckScript,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { connectionQueries, saveConnection } from "./connectionRpc";

export function ProjectChecks({
  environmentId,
  projectId,
  available,
  needsLock,
  binding,
  reload,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  needsLock: boolean;
  available: readonly FactoryCheckScript[];
  binding: PluginProjectBinding | undefined;
  reload: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(connectionQueries.save.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const active = (name: FactoryCheckScript) => binding?.enabled && binding.config[name] === true;
  const names = projectScripts.filter((name) => available.includes(name) || active(name));
  if (!names.length && !needsLock) return null;
  const labels = {
    test: gt`Run your tests`,
    lint: gt`Check code style`,
    typecheck: gt`Check types`,
  };
  async function toggle(script: FactoryCheckScript) {
    setBusy(true);
    setError(false);
    const config = Object.fromEntries(
      names.map((name) => [name, name === script ? !active(name) : !!active(name)]),
    );
    try {
      const saved = await saveConnection(registry, environmentId, {
        projectId,
        pluginName: PROJECT_CHECKS,
        expectedUpdatedAtMs: binding?.updatedAtMs ?? null,
        enabled: Object.values(config).some(Boolean),
        config,
      });
      setError(!AsyncResult.isSuccess(saved));
    } catch {
      setError(true);
    }
    setBusy(false);
    reload();
  }
  return (
    <section className="space-y-2 border-t pt-3 text-sm">
      <h4 className="font-medium">{gt`Project checks`}</h4>
      <p className="text-muted-foreground">
        {needsLock
          ? gt`Project checks currently need npm with a committed package-lock.json.`
          : gt`Runs code from each build on this computer. Results are for information only.`}
      </p>
      {names.map((name) => (
        <div key={name} className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p>{labels[name]}</p>
            <code className="text-xs">{projectCommand(name)}</code>
          </div>
          <Button
            size="compact"
            variant="outline"
            aria-label={labels[name]}
            aria-pressed={!!active(name)}
            disabled={busy || !allowed}
            onClick={() => void toggle(name)}
          >
            {active(name) ? gt`Turn off` : gt`Turn on`}
          </Button>
        </div>
      ))}
      {error && (
        <p role="alert">{gt`Couldn’t save project checks. Refresh project setup and try again.`}</p>
      )}
    </section>
  );
}
