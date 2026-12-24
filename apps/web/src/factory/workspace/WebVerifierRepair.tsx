import { TechnicalDetails } from "../TechnicalDetails";
import { RegistryContext } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PLAIN_SITE, WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts/factoryRoles";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import { createConnectionsQuery, saveConnection } from "./connectionRpc";
import { factoryLocation } from "./factoryLocation";
import { offeredWebRecipe, PlainWebsiteProblem, recipeLabel } from "./PlainWebsite";

type Setup = NonNullable<FactoryRolesListProjectMembersResult["readiness"]>;
interface Props {
  environmentId: EnvironmentId;
  setup: Setup;
  refresh: (saved?: boolean) => void;
}

const isWebPreset = Schema.is(WebVerifierPresetConfig);
/** All of them, so a project can go back too. A choice that does not fit is explained once saved. */
export const webRecipes = [
  "node build.mjs",
  "npm run build",
  "npm ci && npm run build",
  PLAIN_SITE,
];
const defaultUrl = "http://127.0.0.1:4173/";
export function webPreset(buildCommand: string, targetUrl = defaultUrl) {
  return {
    schemaVersion: 1,
    platform: "web",
    presetId: "web",
    buildCommand,
    previewCommand: "vite preview --host 127.0.0.1 --port 4173 --strictPort",
    targetUrl,
    accountProvider: { mode: "none" },
    login: { mode: "none" },
  };
}

export function WebReviewLink({ environmentId, setup }: Omit<Props, "refresh">) {
  const gt = useGT();
  return (
    <Link
      {...factoryLocation(environmentId, setup.projectId)}
      hash="factory-web-verifier"
      className="underline"
    >
      {gt`Review link for the project owner`}
    </Link>
  );
}

export function WebVerifierRepair({ environmentId, setup, refresh }: Props) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [list] = useState(createConnectionsQuery);
  const { projectId, webBuildIssue: issue } = setup;
  const query = useEnvironmentQuery(
    list({ environmentId, input: { projectId, kind: "verifier" } }),
  );
  const [editing, setEditing] = useState(false);
  const [command, setCommand] = useState("");
  const [url, setUrl] = useState(defaultUrl);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const plugin = query.data?.plugins.find(
    (p) => p.name === "factory.verifier.web" && p.kind === "verifier",
  );
  const binding = query.data?.bindings.find(
    (b) => b.projectId === projectId && b.pluginName === plugin?.name,
  );
  function reload(saved?: boolean) {
    query.refresh();
    refresh(saved);
  }
  if (query.error || !binding || !plugin || binding.updatedAtMs !== setup.webBindingUpdatedAtMs)
    return query.isPending ? (
      gt`Checking web preset…`
    ) : (
      <>
        {gt`Could not check the web preset. Refresh or contact the server administrator.`}
        <Button size="xs" variant="outline" onClick={() => reload()}>{gt`Refresh`}</Button>
      </>
    );

  const review = setup.webBuild === "review";
  const repairCommand = issue === "command" || issue === "preset" || !!setup.webToolProblem;
  const repairUrl = issue === "url" || issue === "preset";
  const replacePreset: boolean = issue === "preset" && !isWebPreset(binding.config);
  const buildCommand = command || (setup.webToolProblem ? "" : offeredWebRecipe(setup)) || "";
  const savedRecipe = webRecipes.find((recipe) => recipe === binding.config.buildCommand);
  const parsed = URL.parse(url);
  const ready =
    (!repairCommand || buildCommand) &&
    (!repairUrl || parsed?.protocol === "http:" || parsed?.protocol === "https:");
  const busy = status === "saving" || status === "saved";
  const save = async () => {
    if (!ready || busy || (issue && !editing)) return;
    setStatus("saving");
    const config = replacePreset
      ? webPreset(buildCommand, url.trim())
      : {
          ...binding.config,
          ...(repairCommand ? { buildCommand } : {}),
          ...(repairUrl ? { targetUrl: url.trim() } : {}),
        };
    try {
      const result = await saveConnection(registry, environmentId, {
        projectId,
        pluginName: binding.pluginName,
        enabled: true,
        expectedUpdatedAtMs: binding.updatedAtMs,
        secretBindings: binding.secretBindings,
        config,
      });
      const saved = AsyncResult.isSuccess(result) && result.value.binding;
      if (
        saved &&
        saved.projectId === projectId &&
        saved.pluginName === binding.pluginName &&
        saved.enabled &&
        saved.updatedAtMs > binding.updatedAtMs
      ) {
        setStatus("saved");
        reload(true);
        return;
      }
    } catch {
      // The write may still have landed.
    }
    setStatus("failed");
    reload(false);
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <TechnicalDetails>
        <code>{plugin.name}</code>
      </TechnicalDetails>
      {!repairCommand &&
        (savedRecipe ? <code>{recipeLabel(savedRecipe, gt)}</code> : gt`Custom build command`)}
      {binding.config.buildCommand === PLAIN_SITE && (
        <PlainWebsiteProblem refusal={setup.plainSiteRefusal} />
      )}
      {review && (
        <>
          <span>{gt`Project owner review required`}</span>
          <code className="break-all">
            v{plugin.version} {plugin.capabilities.join(", ")}
          </code>
        </>
      )}
      {replacePreset ? (
        <span>{gt`Invalid web preset. Saving replaces custom settings with the standard web preset without login.`}</span>
      ) : (
        <>
          {repairCommand && !setup.webToolProblem && (
            <span>{gt`Unsupported build command. Select a replacement.`}</span>
          )}
          {repairUrl && <span>{gt`The preview URL must use HTTP or HTTPS.`}</span>}
        </>
      )}
      {issue && !editing ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() => setEditing(true)}
        >{gt`Repair web preset`}</Button>
      ) : (
        <>
          {repairCommand && (
            <label>
              {gt`Web build command`}
              <select
                className="mx-1 rounded border bg-background p-1"
                value={buildCommand}
                disabled={busy}
                onChange={(e) => setCommand(e.target.value)}
              >
                {!buildCommand && <option value="">{gt`Select a build command`}</option>}
                {webRecipes.map((recipe) => (
                  <option key={recipe} value={recipe}>
                    {recipeLabel(recipe, gt)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {repairUrl && (
            <label>
              {gt`Web preview URL`}
              <Input
                type="url"
                disabled={busy}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          )}
          <Button size="xs" variant="outline" disabled={!ready || busy} onClick={save}>
            {review
              ? gt`Approve and enable`
              : issue
                ? gt`Save and enable`
                : gt`Turn on the browser check`}
          </Button>
          {issue && (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setCommand("");
                setUrl(defaultUrl);
                setStatus("idle");
              }}
            >{gt`Cancel`}</Button>
          )}
        </>
      )}
      {status === "failed" && (
        <span role="alert">{gt`Save unconfirmed. Refresh and check the connection before retrying.`}</span>
      )}
    </div>
  );
}
