import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryFleetCheckAfterBuild,
  WorkerDescriptor,
} from "@t3tools/contracts/factoryFleet";
import { useId, useState } from "react";
import { useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import { factoryAuthoringEnvironment } from "../authoring/authoringRpc";
import { factoryFleetEnvironment } from "./fleetRpc";

export type PendingCheck = {
  readonly actionId: string;
  readonly version: number;
  readonly contentSha256: string;
};

// Typed paths outlive the panel, so a trip to the Board to confirm the repository keeps them.
const draftPaths = new Map<string, string>();

/** Registers a routed check from the project checkout. The server pins the committed bytes. */
export function RegisterChecks(props: {
  readonly projectId?: ProjectId | undefined;
  readonly pending: ReadonlyArray<PendingCheck>;
  readonly disabled: boolean;
  readonly repositoryConfirmed?: boolean | undefined;
  readonly onRegister: (check: PendingCheck, scriptRelPath: string) => Promise<string | null>;
}) {
  const gt = useGT();
  const draft = (key: string) => `${props.projectId ?? ""}:${key}`;
  const [paths, setPaths] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      props.pending.flatMap((check) => {
        const key = `${check.actionId}@${check.version}`;
        const path = draftPaths.get(draft(key));
        return path === undefined ? [] : [[key, path]];
      }),
    ),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ key: string; detail: string } | null>(null);
  return (
    <div className="space-y-2">
      {props.repositoryConfirmed === false ? (
        <p className="text-warning-foreground">
          {gt`First confirm the repository and base branch on the Board with Use this repository. Registering reads the committed script from that checkout.`}
        </p>
      ) : null}
      {props.pending.map((check) => {
        const key = `${check.actionId}@${check.version}`;
        const path = (paths[key] ?? "").trim();
        const register = async () => {
          setBusy(key);
          setFailure(null);
          const detail = await props.onRegister(check, path);
          setBusy(null);
          if (detail !== null) setFailure({ key, detail });
          else draftPaths.delete(draft(key));
        };
        return (
          <form
            key={key}
            className="space-y-1"
            onSubmit={(event) => {
              event.preventDefault();
              if (path && !props.disabled && busy === null) void register();
            }}
          >
            <label className="block space-y-1">
              <span className="block text-2xs text-muted-foreground">
                {gt`Script path in the project checkout for ${key}`}{" "}
                <code className="break-all">{check.contentSha256.slice(0, 12)}</code>
              </span>
              <Input
                value={paths[key] ?? ""}
                onChange={(event) => {
                  draftPaths.set(draft(key), event.target.value);
                  setPaths({ ...paths, [key]: event.target.value });
                }}
                placeholder="scripts/check"
              />
            </label>
            <Button size="sm" type="submit" disabled={!path || props.disabled || busy !== null}>
              {busy === key ? gt`Registering…` : gt`Register check`}
            </Button>
            {failure?.key === key ? (
              <p role="alert" className="text-destructive">
                {gt`Not registered. Workers only run the committed, executable file whose SHA-256 matches the route.`}{" "}
                {failure.detail}
              </p>
            ) : null}
          </form>
        );
      })}
    </div>
  );
}

export type RouteCheckInput = {
  readonly actionId: string;
  /** Present for a new check: registered from the project checkout in the same change. */
  readonly scriptRelPath?: string;
  /** Null runs the check on this server. */
  readonly capability: string | null;
  readonly syncFromCoordinator?: boolean;
  readonly afterBuild?: boolean;
};

export type RouteCheckOutcome =
  | { readonly failure: string }
  | {
      readonly overriddenBySetting: boolean;
      readonly afterBuild?: FactoryFleetCheckAfterBuild | undefined;
    };

const OTHER = "\u0000other";
/** A check's name from its script, such as `checks/verify.sh` → `checks-verify`. */
const nameFromScript = (path: string) =>
  path
    .replace(/\.[A-Za-z0-9]+$/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|-+$/g, "");

/** Adds a check from the project's scripts, or changes where a registered one runs. No restart. */
export function RouteCheck(props: {
  readonly connected: readonly WorkerDescriptor[] | undefined;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly disabled: boolean;
  readonly collapsed: boolean;
  readonly repositoryConfirmed?: boolean | undefined;
  readonly onRoute: (input: RouteCheckInput) => Promise<RouteCheckOutcome>;
}) {
  const gt = useGT();
  const checks = useEnvironmentQuery(
    factoryAuthoringEnvironment.listTrustedActions({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const scripts = useEnvironmentQuery(
    factoryFleetEnvironment.listCheckScripts({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const latest = new Map<string, { label: string; version: number }>();
  for (const action of checks.data?.actions ?? []) {
    if (action.actionId === "review.codex" || action.actionId === "build.codex") continue;
    if ((latest.get(action.actionId)?.version ?? 0) >= action.version) continue;
    latest.set(action.actionId, { label: action.scriptRelPath, version: action.version });
  }
  const found = scripts.data?.scripts ?? [];
  const draft = (field: string) => `${props.projectId}:new-check:${field}`;
  const [open, setOpen] = useState(!props.collapsed);
  const [selected, setSelected] = useState("");
  const [picked, setPicked] = useState(() => draftPaths.get(draft("path")) ?? "");
  const [typed, setTyped] = useState(() => draftPaths.get(draft("typed")) ?? "");
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const setOnWorker = (value: boolean) => setChoices((prev) => new Map(prev).set(selected, value));
  const [afterBuild, setAfterBuild] = useState(true);
  const [capability, setCapability] = useState("node.build");
  const [snapshot, setSnapshot] = useState(true);
  const snapshotHelp = useId();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{
    failed: boolean;
    capability?: string | null;
    text?: string;
    overridden?: boolean;
    afterBuild?: FactoryFleetCheckAfterBuild | undefined;
  } | null>(null);
  const isNew = selected === "";
  const typing = picked === OTHER || !found.length;
  const script = (typing ? typed : picked || (found[0] ?? "")).trim();
  const routed = capability.trim();
  const eligible = (capability: string) =>
    props.connected?.some(
      (worker) =>
        worker.headlessSlotsTotal > 0 &&
        !worker.blockedPools?.includes("headless") &&
        worker.capabilities.some((tag) => tag === capability),
    );
  const onWorker = choices.get(selected) ?? (!isNew || eligible(routed) === true);
  const ready = (!onWorker || !!routed) && (!isNew || !!nameFromScript(script));
  const run = async (input: RouteCheckInput) => {
    setBusy(true);
    setOutcome(null);
    const result = await props.onRoute(input);
    setBusy(false);
    if ("failure" in result) return setOutcome({ failed: true, text: result.failure });
    setOutcome({
      failed: false,
      capability: input.capability,
      overridden: result.overriddenBySetting,
      afterBuild: result.afterBuild,
    });
    if (input.scriptRelPath === undefined) return;
    draftPaths.delete(draft("path"));
    draftPaths.delete(draft("typed"));
    checks.refresh();
  };
  const route = onWorker
    ? { capability: routed, ...(snapshot ? { syncFromCoordinator: true } : {}) }
    : { capability: null };
  const where = () => {
    if (!outcome || outcome.failed || outcome.overridden) return null;
    if (outcome.capability === null) return gt`Check saved for this computer.`;
    if (!props.connected) return gt`Check saved. Refresh to see which computers are connected.`;
    if (!outcome.capability || !eligible(outcome.capability))
      return gt`Check saved. No connected computer is ready for it. Connect one or choose “This machine” for this check.`;
    return gt`Check saved. A connected computer has the right tools. Make sure it has approved this check.`;
  };
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{gt`Add a check`}</summary>
      <form
        className="mt-2 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready || props.disabled || busy) return;
          void run(
            isNew
              ? { actionId: nameFromScript(script), scriptRelPath: script, ...route, afterBuild }
              : { actionId: selected, ...route },
          );
        }}
      >
        <p className="text-muted-foreground">
          {gt`A check is a script in your project that tests each change, such as one that runs its tests. A change passes when the script finishes without an error.`}
        </p>
        {latest.size ? (
          <label className="block space-y-1">
            <span className="block text-2xs text-muted-foreground">{gt`Check`}</span>
            <select
              data-testid="route-check-select"
              value={selected}
              onChange={(event) => {
                setSelected(event.currentTarget.value);
                setOutcome(null);
              }}
              className="w-full rounded border border-border bg-background p-1"
            >
              <option value="">{gt`A new check`}</option>
              {[...latest].map(([actionId, { label }]) => (
                <option key={actionId} value={actionId}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {isNew ? (
          <>
            {props.repositoryConfirmed === false ? (
              <p className="text-warning-foreground">
                {gt`First confirm the repository on the Board with Use this repository. Factory reads the check from there.`}
              </p>
            ) : null}
            {found.length ? (
              <label className="block space-y-1">
                <span className="block text-2xs text-muted-foreground">
                  {gt`Which script checks a change?`}
                </span>
                <select
                  data-testid="check-script-select"
                  value={picked || found[0]}
                  onChange={(event) => {
                    draftPaths.set(draft("path"), event.currentTarget.value);
                    setPicked(event.currentTarget.value);
                  }}
                  className="w-full rounded border border-border bg-background p-1"
                >
                  {found.map((path) => (
                    <option key={path} value={path}>
                      {path}
                    </option>
                  ))}
                  <option value={OTHER}>{gt`Another file…`}</option>
                </select>
              </label>
            ) : scripts.isPending ? (
              <p className="text-muted-foreground">{gt`Looking for scripts in the project…`}</p>
            ) : scripts.error || props.repositoryConfirmed === false ? null : (
              <p className="text-muted-foreground">
                {gt`No runnable scripts were found in the project. Commit one and make it executable, then reopen this, or type its location below.`}
              </p>
            )}
            {typing && !scripts.isPending ? (
              <label className="block space-y-1">
                <span className="block text-2xs text-muted-foreground">
                  {gt`File in the project`}
                </span>
                <Input
                  value={typed}
                  onChange={(event) => {
                    draftPaths.set(draft("typed"), event.target.value);
                    setTyped(event.target.value);
                  }}
                  placeholder="scripts/check"
                />
              </label>
            ) : null}
          </>
        ) : null}
        {props.connected?.length === 0 && (
          <p>{gt`Builds run on this computer. Adding another computer is optional.`}</p>
        )}
        <fieldset className="space-y-1">
          <legend className="text-2xs text-muted-foreground">{gt`Run on`}</legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={`${props.projectId}:run-on`}
              checked={onWorker}
              onChange={() => setOnWorker(true)}
            />
            {gt`Any connected worker`}
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={`${props.projectId}:run-on`}
              checked={!onWorker}
              onChange={() => setOnWorker(false)}
            />
            {gt`This machine`}
          </label>
        </fieldset>
        {isNew ? (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={afterBuild}
              onChange={(event) => setAfterBuild(event.currentTarget.checked)}
            />
            {gt`Run this after every build`}
          </label>
        ) : null}
        {onWorker ? (
          <details>
            <summary className="cursor-pointer text-2xs text-muted-foreground">
              {gt`More options`}
            </summary>
            <div className="mt-2 space-y-2">
              <label className="block space-y-1">
                <span className="block text-2xs text-muted-foreground">
                  {gt`Only workers with this capability`}
                </span>
                <Input
                  value={capability}
                  onChange={(event) => {
                    setOnWorker(true);
                    setCapability(event.target.value);
                  }}
                />
              </label>
              <div className="space-y-0.5">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    aria-describedby={snapshotHelp}
                    checked={snapshot}
                    onChange={(event) => {
                      setOnWorker(true);
                      setSnapshot(event.currentTarget.checked);
                    }}
                  />
                  {gt`Send this server’s snapshot of each revision`}
                </label>
                <p id={snapshotHelp} className="text-2xs text-muted-foreground">
                  {gt`This server sends its copy of the change to the worker, so the worker needs no copy of the project. Turn this off only for workers set up with their own checkout.`}
                </p>
              </div>
            </div>
          </details>
        ) : null}
        <Button size="sm" type="submit" disabled={!ready || props.disabled || busy}>
          {busy ? gt`Saving…` : isNew ? gt`Add check` : gt`Save`}
        </Button>
        {outcome?.failed ? (
          <p role="alert" className="text-destructive">
            {gt`Not changed.`} {outcome.text}
          </p>
        ) : outcome ? (
          <div role="status" className="space-y-1">
            <p className="text-muted-foreground">{where()}</p>
            {outcome.afterBuild?.published.length ? (
              <p className="text-muted-foreground">
                {gt`Added after the build in: ${outcome.afterBuild.published.join(", ")}.`}
              </p>
            ) : null}
            {outcome.afterBuild?.skipped ? (
              <p className="text-warning-foreground">{outcome.afterBuild.skipped}</p>
            ) : null}
            {outcome.overridden ? (
              <p className="text-warning-foreground">
                {gt`The server’s ANDURIL_FACTORY_REMOTE_CHECKS setting also routes this check, and its route stays in effect until it is removed from the setting and the server restarts.`}
              </p>
            ) : null}
          </div>
        ) : null}
      </form>
    </details>
  );
}

export type RegisteredCheck = { readonly actionId: string; readonly contentSha256: string };

/** Lists registered checks with a confirmed removal. Removal applies to every project. */
export function RegisteredChecks(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly disabled: boolean;
  readonly reregister?: ReadonlyArray<RegisteredCheck> | undefined;
  readonly onRemove: (check: RegisteredCheck) => Promise<string | null>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Subscribed while mounted so reopening can refresh a list changed by a registration.
  const checks = useEnvironmentQuery(
    factoryAuthoringEnvironment.listTrustedActions({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const actions = (checks.data?.actions ?? []).filter(
    ({ actionId }) => actionId !== "review.codex" && actionId !== "build.codex",
  );
  return (
    <details
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open) checks.refresh();
      }}
      className="space-y-2"
    >
      <summary className="cursor-pointer font-medium">{gt`Registered checks`}</summary>
      {!open ? null : checks.isPending ? (
        <p>{gt`Loading…`}</p>
      ) : checks.error ? (
        <p role="alert">{gt`Could not load registered checks. Check the connection and refresh.`}</p>
      ) : actions.length === 0 ? (
        <p className="text-muted-foreground">{gt`No checks are registered.`}</p>
      ) : (
        <ul className="space-y-2">
          {actions.map((action) => {
            const key = action.actionId + "@" + action.contentSha256;
            const stale = props.reregister?.some(
              (check) =>
                check.actionId === action.actionId && check.contentSha256 === action.contentSha256,
            );
            const remove = async () => {
              setBusy(true);
              setFailure(null);
              const detail = await props.onRemove(action);
              setBusy(false);
              if (detail === null) {
                setConfirming(null);
                checks.refresh();
              } else setFailure(detail);
            };
            return (
              <li key={key} className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 break-all">
                    {action.displayLabel} · <code>{action.scriptRelPath}</code> · v{action.version}{" "}
                    <code>{action.contentSha256.slice(0, 12)}</code>
                  </span>
                  {stale ? (
                    <span className="font-medium text-warning-foreground">{gt`Register again`}</span>
                  ) : null}
                  {confirming === key ? null : (
                    <Button
                      size="sm"
                      variant="outline"
                      type="button"
                      disabled={props.disabled}
                      onClick={() => {
                        setFailure(null);
                        setConfirming(key);
                      }}
                    >
                      {gt`Remove…`}
                    </Button>
                  )}
                </div>
                {stale ? (
                  <p className="text-muted-foreground">{gt`Registered before Factory recorded the checkout, so routed runs refuse it. Remove it, then register it from the project checkout.`}</p>
                ) : null}
                {confirming === key ? (
                  <div className="space-y-1">
                    <p>{gt`Removing this check cancels its queued jobs in every project. Workers are no longer offered it. Running jobs finish.`}</p>
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="destructive"
                        type="button"
                        disabled={props.disabled || busy}
                        onClick={() => void remove()}
                      >
                        {busy ? gt`Removing…` : gt`Remove check`}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirming(null)}
                      >
                        {gt({
                          context: "button, keeps a registered check instead of removing it",
                        })`Keep`}
                      </Button>
                    </div>
                    {failure ? (
                      <p role="alert" className="text-destructive">
                        {failure}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
