import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_CHECKS,
  projectCommand,
  projectScripts,
  type PluginProjectBinding,
  type FactoryCheckScript,
} from "@t3tools/contracts/factoryPlugins";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import { connectionQueries, createConnectionsQuery, saveConnection } from "./connectionRpc";

export function RequiredProjectChecks({
  environmentId,
  projectId,
  refresh,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  refresh: () => void;
}) {
  const gt = useGT();
  const [list] = useState(createConnectionsQuery);
  const query = useEnvironmentQuery(list({ environmentId, input: { projectId, kind: "harness" } }));
  if (query.isPending && !query.data) return <p role="status">{gt`Loading project checks…`}</p>;
  if (query.error || !query.data?.projectScripts)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2">
        <p>{gt`Couldn’t load project checks.`}</p>
        <Button size="compact" variant="outline" onClick={query.refresh}>{gt`Refresh`}</Button>
      </div>
    );
  return (
    <ProjectChecks
      required
      environmentId={environmentId}
      projectId={projectId}
      available={query.data.projectScripts}
      needsLock={!!query.data.projectChecksNeedLock}
      binding={query.data.bindings.find(
        (b) => b.projectId === projectId && b.pluginName === PROJECT_CHECKS,
      )}
      reload={() => {
        query.refresh();
        refresh();
      }}
    />
  );
}

export function ProjectChecks({
  required = false,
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
  required?: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(connectionQueries.save.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const active = (name: FactoryCheckScript) => binding?.enabled && binding.config[name] === true;
  const names = projectScripts.filter(
    (name) =>
      (required || (name !== "check" && name !== "build")) &&
      (available.includes(name) || active(name)),
  );
  if (!names.length && !needsLock)
    return required ? (
      <div>
        <p>{gt`Add a test, check, lint, build or typecheck script to package.json. Commit it and package-lock.json on the base branch, then refresh.`}</p>
        <Button size="compact" variant="outline" onClick={reload}>{gt`Refresh`}</Button>
      </div>
    ) : null;
  const labels = {
    test: gt`Run your tests`,
    check: gt`Check the project`,
    build: gt`Build the project`,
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
      {!required && <h4 className="font-medium">{gt`Project checks`}</h4>}
      <p className="text-muted-foreground">
        {needsLock
          ? gt`Project checks currently need npm with a committed package-lock.json.`
          : required
            ? gt`Turn on at least one command. Every selected command must pass before a person can approve the build.`
            : gt`Runs code from each build on this computer. Results are for information only.`}
      </p>
      {names.map((name) => (
        <div key={name} className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p>{labels[name]}</p>
            <code className="text-xs">{projectCommand(name)}</code>
            {!available.includes(name) && !needsLock && (
              <p>{gt`Restore the missing script in package.json.`}</p>
            )}
          </div>
          <Button
            size="compact"
            variant="outline"
            aria-label={labels[name]}
            aria-pressed={!!active(name)}
            disabled={busy || !allowed || (!active(name) && !available.includes(name))}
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
