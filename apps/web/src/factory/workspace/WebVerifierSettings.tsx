import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PLAIN_SITE } from "@t3tools/contracts/factoryPlugins";
import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts/factoryRoles";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import { createConnectionsQuery, saveConnection } from "./connectionRpc";
import { VerifierSecretsStatus } from "./VerifierSecretsStatus";
import { PlainWebsiteProblem, recipeLabel } from "./PlainWebsite";
import { webRecipes } from "./WebVerifierRepair";

type Setup = NonNullable<FactoryRolesListProjectMembersResult["readiness"]>;

const insideRepository = (dir: string) =>
  !dir.startsWith("/") && !dir.startsWith("\\") && !dir.split(/[/\\]/).includes("..");

type Props = {
  environmentId: EnvironmentId;
  setup: Setup;
  refresh: (saved?: boolean) => void;
};
type PreviousCommand = { command: string; version: number };

export function WebVerifierSettings(props: Props) {
  const [previous, setPrevious] = useState<PreviousCommand>();
  return (
    <WebSettingsEditor
      key={props.setup.webBindingUpdatedAtMs}
      {...props}
      previous={previous}
      setPrevious={setPrevious}
    />
  );
}

function WebSettingsEditor({
  environmentId,
  setup,
  refresh,
  previous,
  setPrevious,
}: Props & {
  previous: PreviousCommand | undefined;
  setPrevious: (value: PreviousCommand | undefined) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [list] = useState(createConnectionsQuery);
  const { projectId } = setup;
  const query = useEnvironmentQuery(
    list({ environmentId, input: { projectId, kind: "verifier" } }),
  );
  const [mode, setMode] = useState<"view" | "edit" | "off">("view");
  const [command, setCommand] = useState<string | null>(null);
  const [outputDir, setOutputDir] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const binding = query.data?.bindings.find(
    (b) => b.projectId === projectId && b.pluginName === "factory.verifier.web",
  );
  // A server whose stored definition predates the setting refuses it; keep the rest editable.
  const schema = query.data?.plugins.find((p) => p.name === "factory.verifier.web")?.configSchema;
  const outputSettable =
    typeof schema?.properties === "object" &&
    schema.properties !== null &&
    "buildOutputDir" in schema.properties;
  const reload = (saved?: boolean) => {
    query.refresh();
    refresh(saved);
  };
  if (query.error || !binding || binding.updatedAtMs !== setup.webBindingUpdatedAtMs)
    return query.isPending ? (
      gt`Checking web preset…`
    ) : (
      <>
        {gt`Could not check the web preset. Refresh or contact the server administrator.`}
        <Button size="xs" variant="outline" onClick={() => reload()}>{gt`Refresh`}</Button>
      </>
    );

  const { config: saved, pluginName, updatedAtMs } = binding;
  const { secretBindings } = binding;
  const savedCommand = typeof saved.buildCommand === "string" ? saved.buildCommand : "";
  const savedOutput = typeof saved.buildOutputDir === "string" ? saved.buildOutputDir : "";
  const nextCommand = command ?? savedCommand;
  const plain = nextCommand === PLAIN_SITE;
  const nextOutput = plain ? "" : (outputDir ?? savedOutput).trim();
  const buildScript = savedCommand === PLAIN_SITE ? setup.webBuildCommand : undefined;
  const busy = status === "saving";
  const changed = nextCommand !== savedCommand || nextOutput !== savedOutput;
  const ready = !!nextCommand && insideRepository(nextOutput) && changed;
  const consequence = gt`Builds already verified but not yet approved will need Verify again. Approved builds are not affected.`;
  const cancel = () => {
    setMode("view");
    setCommand(null);
    setOutputDir(null);
    setStatus("idle");
  };
  const save = async (enabled: boolean, restore?: string) => {
    if (busy || (enabled && !restore && !ready)) return;
    setStatus("saving");
    const { buildOutputDir: _previous, ...rest } = saved;
    const config = enabled
      ? {
          ...rest,
          buildCommand: restore ?? nextCommand,
          ...(nextOutput ? { buildOutputDir: nextOutput } : {}),
        }
      : saved;
    try {
      const result = await saveConnection(registry, environmentId, {
        projectId,
        pluginName,
        enabled,
        expectedUpdatedAtMs: updatedAtMs,
        secretBindings,
        config,
      });
      const next = AsyncResult.isSuccess(result) && result.value.binding;
      if (
        next &&
        next.projectId === projectId &&
        next.pluginName === pluginName &&
        next.enabled === enabled &&
        next.updatedAtMs > updatedAtMs
      ) {
        setPrevious(
          enabled && !restore && savedCommand && savedCommand !== nextCommand
            ? { command: savedCommand, version: next.updatedAtMs }
            : undefined,
        );
        cancel();
        reload(true);
        return;
      }
    } catch {
      // Reported below; the write may still have landed, so the refresh shows what is saved.
    }
    setStatus("failed");
    reload(false);
  };
  const savedRecipe = webRecipes.find((recipe) => recipe === savedCommand);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span>
        {setup.webToolProblem || setup.browserReady === false ? gt`Saved settings` : gt`Configured`}
      </span>
      {savedRecipe ? <code>{recipeLabel(savedRecipe, gt)}</code> : gt`Custom build command`}
      {savedOutput && <code>{savedOutput}</code>}
      {mode === "view" && (
        <>
          {previous?.version === updatedAtMs && setup.webToolProblem && (
            <>
              <span className="basis-full">{consequence}</span>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => save(true, previous.command)}
              >
                {gt`Restore previous command`}
              </Button>
            </>
          )}
          {savedCommand === PLAIN_SITE && <PlainWebsiteProblem refusal={setup.plainSiteRefusal} />}
          {buildScript && (
            <>
              <span className="basis-full">
                {gt`This project has a build script now, so opening its files as they are no longer works.`}{" "}
                {consequence}
              </span>
              <Button size="xs" disabled={busy} onClick={() => save(true, buildScript)}>
                {gt`Use this build command: ${{ command: buildScript }}`}
              </Button>
            </>
          )}
          <Button
            disabled={busy}
            size="xs"
            variant="outline"
            onClick={() => setMode("edit")}
          >{gt`Change browser check settings`}</Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => setMode("off")}
          >{gt`Turn off the browser check`}</Button>
        </>
      )}
      {mode === "edit" && (
        <>
          <label>
            {gt`Web build command`}
            <select
              className="mx-1 rounded border bg-background p-1"
              value={nextCommand}
              disabled={busy}
              onChange={(e) => setCommand(e.target.value)}
            >
              {!savedRecipe && savedCommand && (
                <option value={savedCommand}>{gt`Custom build command`}</option>
              )}
              {webRecipes.map((recipe) => (
                <option key={recipe} value={recipe}>
                  {recipeLabel(recipe, gt)}
                </option>
              ))}
            </select>
          </label>
          {plain ? null : outputSettable ? (
            <label>
              {gt`Build output directory`}
              <Input
                disabled={busy}
                placeholder="dist"
                value={outputDir ?? savedOutput}
                onChange={(e) => setOutputDir(e.target.value)}
              />
            </label>
          ) : (
            <span>{gt`This server’s web verifier definition is older than the build output setting, so builds use the dist folder.`}</span>
          )}
          {!insideRepository(nextOutput) && (
            <span>{gt`Use a folder inside the repository, such as dist.`}</span>
          )}
          <p className="basis-full">{consequence}</p>
          <Button size="xs" variant="outline" disabled={!ready || busy} onClick={() => save(true)}>
            {gt`Save settings`}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={cancel}>{gt`Cancel`}</Button>
        </>
      )}
      {mode === "off" && (
        <>
          <p className="basis-full">
            {gt`New builds will not be verified until it is turned back on.`} {consequence}
          </p>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => save(false)}>
            {gt`Turn off`}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={cancel}>{gt`Cancel`}</Button>
        </>
      )}
      <VerifierSecretsStatus
        platform="web"
        secrets={(query.data?.verifierSecrets ?? []).filter((s) => s.pluginName === pluginName)}
      />
      {status === "failed" && (
        <span role="alert">{gt`Save unconfirmed. Refresh and check the connection before retrying.`}</span>
      )}
    </div>
  );
}
