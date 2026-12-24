import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryVerifierHold } from "@t3tools/contracts/factoryRoles";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { createConnectionsQuery, saveConnection } from "./connectionRpc";
import { VerifierSecretsStatus } from "./VerifierSecretsStatus";

type Platform = "ios" | "android";
type Hold = typeof FactoryVerifierHold.Type;

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** Lets a project owner create, review, change or turn off a mobile verifier preset. */
export function MobileVerifierSettings({
  environmentId,
  projectId,
  platform,
  hold,
  suggest = false,
  refresh,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  platform: Platform;
  hold: Hold | null;
  suggest?: boolean;
  refresh: (saved?: boolean) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const hostOs = useEnvironment(environmentId)?.serverConfig?.environment.platform.os;
  const [list] = useState(createConnectionsQuery);
  const [mode, setMode] = useState<"view" | "edit" | "off">(hold === null ? "view" : "edit");
  const query = useEnvironmentQuery(
    list({
      environmentId,
      input: {
        projectId,
        kind: "verifier",
        ...(suggest && mode === "edit" ? { phoneSetup: platform } : {}),
      },
    }),
  );
  const pluginName = "factory.verifier." + platform;
  const ios = platform === "ios";
  const name = ios ? gt`iOS` : gt`Android`;
  const [advancedOpen, setAdvancedOpen] = useState<boolean>();
  const [previous, setPrevious] = useState<{ version: number; command: string }>();
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const reload = (saved?: boolean) => {
    query.refresh();
    refresh(saved);
  };
  if (query.error || !query.data)
    return query.isPending ? (
      gt`Checking the ${{ platform: name }} settings…`
    ) : (
      <>
        {gt`Could not check the ${{ platform: name }} settings. Refresh or contact the server administrator.`}
        <Button size="xs" variant="outline" onClick={() => reload()}>{gt`Refresh`}</Button>
      </>
    );
  const binding = query.data.bindings.find(
    (b) => b.projectId === projectId && b.pluginName === pluginName,
  );
  if ((hold === "server" || hold === "unavailable") && !binding) return null;
  const saved = binding?.config ?? {};
  // An older server's verifier definition refuses keys it does not declare.
  const schema = query.data.plugins.find((p) => p.name === pluginName)?.configSchema;
  const foldersSettable =
    typeof schema?.properties === "object" &&
    schema.properties !== null &&
    "sourcePaths" in schema.properties;
  const idKey = ios ? "bundleId" : "packageName";
  const deviceKey = ios ? "simulatorUdid" : "emulatorSerial";
  const pathKey = ios ? "appPath" : "apkPath";
  // The verifier's own fallback when no build path is set.
  const defaultPath = ios
    ? `${text(saved.derivedDataDir) || "ios/build"}/Build/Products/Release-iphonesimulator/App.app`
    : "android/app/build/outputs/apk/release/app-release.apk";
  const savedFolders = Array.isArray(saved.sourcePaths)
    ? saved.sourcePaths.filter((s): s is string => typeof s === "string").join(", ")
    : "";
  const savedSchemes = Array.isArray(saved.appLinkSchemes)
    ? saved.appLinkSchemes.filter((s): s is string => typeof s === "string").join(", ")
    : "";
  const detected = query.data.phoneSetup;
  const options = (key: string) =>
    (key === "buildCommand" && !saved.buildRecipe
      ? detected?.commands
      : key === idKey
        ? detected?.identifiers
        : key === deviceKey
          ? detected?.devices
          : undefined) ?? [];
  const initial = (key: string, fallback: string) =>
    fallback || (options(key).length === 1 ? options(key)[0]!.value : "");
  const value = (key: string, fallback: string) => (edits[key] ?? initial(key, fallback)).trim();
  const buildCommand = value("buildCommand", text(saved.buildCommand));
  // A preset may build with the verifier's Expo recipe instead of a command; a command typed here replaces it.
  const recipe =
    !buildCommand && typeof saved.buildRecipe === "object" && saved.buildRecipe !== null;
  const hostXcode =
    ios &&
    hostOs === "darwin" &&
    (recipe || buildCommand.split(/\s+&&\s+/).some((step) => /^xcodebuild(?:\s|$)/.test(step)));
  const appId = value(idKey, text(saved[idKey]));
  const savedDevice = text(saved[deviceKey]) || (ios ? "" : text(saved.deviceId));
  const device = value(deviceKey, savedDevice);
  const savedPort = typeof saved.wdaPort === "number" ? String(saved.wdaPort) : "";
  const port = value("wdaPort", savedPort);
  const portOk =
    !ios || !port || (/^\d+$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535);
  const schemes = value("appLinkSchemes", savedSchemes)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const launchUrl = value("launchUrl", text(saved.launchUrl));
  const launchScheme = URL.parse(launchUrl)?.protocol.slice(0, -1).toLowerCase();
  const launchOk =
    !launchUrl || (!!launchScheme && schemes.some((s) => s.toLowerCase() === launchScheme));
  const inside = (path: string) => {
    const normal = path.replaceAll("\\", "/");
    // The merge gate reads a "." or ".." segment as "every change touches the app".
    return (
      !/^([a-z]:)?\//i.test(normal) &&
      !normal.split("/").some((segment) => segment === "." || segment === "..")
    );
  };
  const buildPath = value(pathKey, text(saved[pathKey]));
  // The gate takes the app folder from before the platform segment; none above it means every change.
  const atRoot = !!buildPath && buildPath.replaceAll("\\", "/").split("/").indexOf(platform) <= 0;
  const pathInside = !buildPath || inside(buildPath);
  const folders = value("sourcePaths", savedFolders)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const foldersOk = !foldersSettable || folders.every(inside);
  // The simulator driver installs only a .app bundle.
  const pathOk = pathInside && (!ios || !buildPath || /\.app\/?$/.test(buildPath));
  // The production simulator driver refuses to pick a simulator itself.
  const ready =
    (!!buildCommand || recipe) && !!appId && !!device && portOk && launchOk && pathOk && foldersOk;
  const busy = status === "saving";
  const buildLabel = gt`${{ platform: name }} build command`;
  const idLabel = ios ? gt`Bundle ID` : gt`Package name`;
  const deviceLabel = ios ? gt`Simulator UDID` : gt`Emulator serial`;
  const missing = [
    !buildCommand && !recipe && buildLabel,
    !appId && idLabel,
    !device && deviceLabel,
  ]
    .filter(Boolean)
    .join(", ");
  const field = (key: string, label: string, fallback: string) => {
    const choices = options(key);
    const current = edits[key] ?? initial(key, fallback);
    const found = choices.find((c) => c.value === current);
    const source = found?.source;
    const hint =
      current && fallback === current ? gt`Saved settings` : source && gt`From ${{ source }}`;
    return (
      <div className="min-w-0 basis-full space-y-1">
        <label className="flex flex-col gap-1">
          {label}
          <Input
            disabled={busy}
            value={current}
            onChange={(e) => setEdits({ ...edits, [key]: e.target.value })}
          />
        </label>
        {hint && <span className="block wrap-anywhere text-xs text-muted-foreground">{hint}</span>}
        {choices.length > 1 && (
          <div className="flex flex-wrap gap-1">
            {choices.map((choice) => (
              <Button
                type="button"
                key={choice.value}
                size="sm-multiline"
                variant="outline"
                disabled={busy}
                onClick={() => setEdits({ ...edits, [key]: choice.value })}
              >
                <span className="max-w-60 whitespace-normal wrap-anywhere">
                  {ios && key === deviceKey
                    ? choice.source + " · " + choice.value
                    : choice.value + " · " + choice.source}
                </span>
              </Button>
            ))}
          </div>
        )}
      </div>
    );
  };
  const save = async (enabled: boolean, restore?: string) => {
    if (busy || (enabled && !ready)) return;
    setStatus("saving");
    const config: Record<string, Schema.Json> = enabled
      ? {
          ...saved,
          schemaVersion: 1,
          presetId: text(saved.presetId) || "custom-" + platform,
          platform,
          [idKey]: appId,
          appLinkSchemes: schemes,
          accountProvider: saved.accountProvider ?? { mode: "none" },
          login: saved.login ?? { mode: "none" },
        }
      : { ...saved };
    if (enabled) {
      if (recipe) delete config.buildCommand;
      else {
        config.buildCommand = restore ?? buildCommand;
        delete config.buildRecipe;
      }
      if (device) config[deviceKey] = device;
      else delete config[deviceKey];
      if (ios && edits.wdaPort !== undefined) {
        if (port) config.wdaPort = Number(port);
        else delete config.wdaPort;
      }
      if (launchUrl) config.launchUrl = launchUrl;
      else delete config.launchUrl;
      if (buildPath) config[pathKey] = buildPath;
      else delete config[pathKey];
      if (foldersSettable) {
        if (folders.length) config.sourcePaths = folders;
        else delete config.sourcePaths;
      }
    }
    try {
      const result = await saveConnection(registry, environmentId, {
        projectId,
        pluginName,
        enabled,
        expectedUpdatedAtMs: binding?.updatedAtMs ?? null,
        ...(binding?.secretBindings ? { secretBindings: binding.secretBindings } : {}),
        config,
      });
      if (AsyncResult.isSuccess(result) && result.value.binding.enabled === enabled) {
        const oldCommand = text(saved.buildCommand);
        setPrevious(
          enabled && !restore && oldCommand && oldCommand !== buildCommand
            ? { version: result.value.binding.updatedAtMs, command: oldCommand }
            : undefined,
        );
        setEdits({});
        setStatus("idle");
        setMode("view");
        reload(true);
        return;
      }
    } catch {
      // Reported below; the write may still have landed, so the refresh shows what is saved.
    }
    setStatus("failed");
    reload(false);
  };
  const cancel = () => {
    setEdits({});
    setStatus("idle");
    setMode(hold === null ? "view" : "edit");
  };
  const state =
    hold === "server" || hold === "unavailable"
      ? gt`Saved settings`
      : hold === "review"
        ? gt`Project owner review required`
        : hold === "invalid"
          ? gt`Check the saved settings for missing or incorrect details.`
          : hold === "disabled"
            ? gt`Turned off`
            : hold === "missing"
              ? gt`Not set up`
              : gt`Configured`;
  return (
    <div className="flex min-w-0 flex-wrap items-end gap-2">
      <span>{state}</span>
      {mode === "view" && (
        <>
          {previous && previous.version === binding?.updatedAtMs && (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !ready}
              onClick={() => save(true, previous.command)}
            >
              {gt`Restore previous command`}
            </Button>
          )}
          <Button size="xs" variant="outline" disabled={busy} onClick={() => setMode("edit")}>
            {gt`Change ${{ platform: name }} verification settings`}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => setMode("off")}>
            {gt`Turn off ${{ platform: name }} verification`}
          </Button>
        </>
      )}
      {hostXcode && mode !== "off" && (
        <p
          role="status"
          className="basis-full rounded-md border border-warning/32 bg-warning-surface px-3 py-2 text-warning-foreground"
        >
          {gt`The Xcode step of an iPhone build has full access to the files and network available to the account running it on this Mac. Only build projects whose code and builders you trust, or use a computer that holds nothing private.`}
        </p>
      )}
      {mode === "edit" && (
        <form
          className="flex basis-full flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save(true);
          }}
        >
          {field("buildCommand", buildLabel, text(saved.buildCommand))}
          {field(idKey, idLabel, text(saved[idKey]))}
          {field(deviceKey, deviceLabel, savedDevice)}
          {ios && field("wdaPort", gt`WebDriverAgent port (optional)`, savedPort)}
          {!portOk && <span>{gt`Use a port from 1024 to 65535.`}</span>}
          <details
            className="basis-full min-w-0 space-y-2"
            open={!launchOk || !foldersOk || !pathOk || (advancedOpen ?? (!!binding || !detected))}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
          >
            <summary className="cursor-pointer text-muted-foreground">{gt`Advanced`}</summary>
            {field("appLinkSchemes", gt`App link schemes`, savedSchemes)}
            {field("launchUrl", gt`Launch URL (optional)`, text(saved.launchUrl))}
            {!launchOk && <span>{gt`The launch URL must use one of the app link schemes.`}</span>}
            {field(pathKey, gt`App build path (optional)`, text(saved[pathKey]))}
            <span className="basis-full text-muted-foreground">
              {gt`Relative to the repository. If it is empty, the verifier uses ${{ path: defaultPath }}, and every change in the project counts as touching the app.`}
            </span>
            {!pathInside && <span>{gt`Use a path inside the repository, without . or ..`}</span>}
            {pathInside && !pathOk && <span>{gt`The iOS build path must end in .app.`}</span>}
            {pathOk && atRoot && (
              <span>{gt`This app is at the repository root, so every change counts as touching the app.`}</span>
            )}
            {foldersSettable && (
              <>
                {field("sourcePaths", gt`Shared source folders (optional)`, savedFolders)}
                <span className="basis-full text-muted-foreground">
                  {gt`Changes under these folders also count as touching the app.`}
                </span>
                {!foldersOk && (
                  <span>{gt`Use folders inside the repository, without . or ..`}</span>
                )}
              </>
            )}
          </details>
          {missing && (
            <p className="basis-full text-muted-foreground">{gt`To save, fill in ${{ fields: missing }}.`}</p>
          )}
          <Button type="submit" size="xs" variant="outline" disabled={!ready || busy}>
            {hold === "review"
              ? gt`Approve and enable ${{ platform: name }} verification`
              : gt`Save and enable ${{ platform: name }} verification`}
          </Button>
          {hold === null && (
            <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={cancel}>
              {gt`Cancel`}
            </Button>
          )}
        </form>
      )}
      {mode === "off" && (
        <>
          <p className="basis-full">{gt`New builds will not be verified on ${{ platform: name }} until it is turned back on.`}</p>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => save(false)}>
            {gt`Turn off`}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={cancel}>{gt`Cancel`}</Button>
        </>
      )}
      <VerifierSecretsStatus
        platform={platform}
        config={saved}
        secrets={(query.data.verifierSecrets ?? []).filter((s) => s.pluginName === pluginName)}
      />
      {status === "failed" && (
        <span role="alert">{gt`Save unconfirmed. Refresh and check the connection before retrying.`}</span>
      )}
    </div>
  );
}
