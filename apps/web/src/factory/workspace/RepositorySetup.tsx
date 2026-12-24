import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { restoredFolder } from "@t3tools/shared/path";
import { useProject } from "../../state/entities";
import { environmentThreadShells } from "../../state/threads";
import { canMoveThreadWorkspaceAtom, openThreadWorkspaceDialog } from "../../state/threadWorkspace";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_REPOSITORY_PLUGIN,
  PLAIN_SITE,
  PROJECT_CHECKS,
  FactoryPluginError,
  type FactoryRepositorySetup,
} from "@t3tools/contracts/factoryPlugins";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { type ReactNode, type Ref, useContext, useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironmentQuery } from "../../state/query";
import { connectionQueries, createConnectionsQuery, saveConnection } from "./connectionRpc";
import { ChooseAnotherFolder, FirstVersion, LargerProject } from "./FirstVersion";
import { ProjectChecks } from "./ProjectCheckSettings";
import { type PlainSiteFiles, PlainWebsiteNote } from "./PlainWebsite";
import { webPreset } from "./WebVerifierRepair";

interface Props {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  actorId: string;
  canManage: boolean;
  requiredChecks?: boolean;
  simplified?: boolean;
  refresh: (saved?: boolean) => void;
  /** A detected web build command, offered with the repository while web verification is off. */
  webBuildCommand?: string | undefined;
  plainSite?: PlainSiteFiles | undefined;
  /** Publishes the recommended workflow right after the repository is confirmed. The caller shows its error. */
  publishWorkflow?: (() => Promise<unknown>) | undefined;
}

const isPluginError = Schema.is(FactoryPluginError);

function repositoryFix(
  issue: NonNullable<FactoryPluginError["repositoryIssue"]>,
  gt: ReturnType<typeof useGT>,
) {
  switch (issue) {
    case "checkout":
      return gt`Use the Git checkout at the current project folder.`;
    case "branch":
      return gt`Choose a local base branch with a commit.`;
    case "worktree":
      return gt`Choose a writable absolute worktree directory outside all Git checkouts.`;
    case "origin":
      return gt`Use a single origin push URL matching the repository.`;
    case "managed":
      return gt`The server administrator manages this repository binding.`;
  }
}

export function RepositorySetup(props: Props) {
  const project = useProject(scopeProjectRef(props.environmentId, props.projectId));
  const recorded = restoredFolder(project?.workspaceRoot);
  if (props.canManage && recorded) return <Reconnect {...props} folder={recorded.folder} />;
  return props.canManage ? (
    <OwnerSetup
      key={JSON.stringify([props.environmentId, props.projectId, props.actorId])}
      {...props}
    />
  ) : null;
}

function Reconnect({ environmentId, projectId, folder }: Props & { folder: string }) {
  const gt = useGT();
  const threads = useAtomValue(
    environmentThreadShells.threadShellsForProjectRefsAtom([
      scopeProjectRef(environmentId, projectId),
    ]),
  );
  const canMove = useAtomValue(canMoveThreadWorkspaceAtom(environmentId));
  const thread = threads.find(
    (t) =>
      t.archivedAt === null && !t.worktreePath && t.lineage.relationshipToParent !== "subagent",
  );
  return (
    <div className="space-y-2">
      <p>{gt`Recorded folder: ${{ folder }}`}</p>
      {thread && canMove ? (
        <Button
          size="compact"
          onClick={() =>
            openThreadWorkspaceDialog(scopeThreadRef(environmentId, thread.id), "project-directory")
          }
        >{gt`Change project folder`}</Button>
      ) : (
        <p>{gt`Open a chat for this project and try again.`}</p>
      )}
    </div>
  );
}

function OwnerSetup({
  requiredChecks,
  environmentId,
  projectId,
  refresh,
  webBuildCommand,
  plainSite,
  simplified,
  publishWorkflow,
}: Props) {
  const gt = useGT();
  const [list] = useState(createConnectionsQuery);
  const query = useEnvironmentQuery(list({ environmentId, input: { projectId, kind: "harness" } }));
  const setup = query.data?.repositorySetup;
  const saved = useRef<string | null>(null);
  const [firstSaved, setFirstSaved] = useState<string | null>(null);
  const nextControl = useRef<HTMLButtonElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Saving a first version replaces the focused button after the folder is rechecked.
  useEffect(() => {
    if (!saved.current || query.isPending || !setup) return;
    if (setup.status === "not_git" || setup.status === "no_commit") return;
    const path = saved.current;
    saved.current = null;
    if (path === setup.repoPath && document.activeElement === document.body)
      nextControl.current?.focus();
  }, [setup, query.isPending]);
  const reload = (saved?: boolean) => {
    query.refresh();
    refresh(saved);
  };
  const failure = query.error && isPluginError(query.failure) ? query.failure : null;
  const changed = failure?.reason === "invalid_config" && !failure.repositoryIssue;
  const fallback = query.isPending ? (
    <p>{gt`Checking repository…`}</p>
  ) : failure?.outerFolder ? (
    <LargerProject environmentId={environmentId} folder={failure.outerFolder} />
  ) : (
    <div>
      <p role="alert">
        {failure?.repositoryIssue
          ? repositoryFix(failure.repositoryIssue, gt)
          : failure?.reason === "not_permitted"
            ? gt`Ask a project owner to check the project folder and refresh.`
            : changed
              ? gt`Repository settings changed. Refresh and review them before saving.`
              : gt`Could not confirm the repository. Check project access and refresh.`}
      </p>
      <Button size="compact" variant="outline" onClick={() => reload()}>{gt`Refresh`}</Button>
    </div>
  );
  if (!setup || setup.projectId !== projectId || (failure && !changed)) return fallback;
  const versionless = setup.status === "not_git" || setup.status === "no_commit";
  if (versionless && query.error) return fallback;
  if (versionless)
    return setup.status === "not_git" && setup.managed ? (
      <div className="space-y-2">
        <p>{gt`This folder is not a Git checkout.`}</p>
        <code className="break-all">{setup.repoPath}</code>
        <p>{gt`The server administrator manages this repository binding.`}</p>
        <Button
          size="compact"
          variant="outline"
          disabled={query.isPending}
          onClick={() => reload()}
        >{gt`Refresh`}</Button>
      </div>
    ) : (
      <FirstVersion
        key={setup.repoPath}
        environmentId={environmentId}
        projectId={projectId}
        cwd={setup.repoPath}
        disabled={query.isPending}
        onSaved={() => {
          saved.current = setup.repoPath;
          setFirstSaved(setup.repoPath);
        }}
        reload={reload}
      />
    );
  return (
    <>
      {firstSaved === setup.repoPath && setup.status !== "configured" && (
        <p role="status" className="flex items-center gap-1.5">
          <CheckIcon aria-hidden className="size-3.5 text-success" />
          {gt`First version saved.`}
        </p>
      )}
      <RepositoryForm
        key={JSON.stringify([setup.repoPath, setup.status === "managed"])}
        setup={setup}
        nextControl={nextControl}
        unavailableView={query.error ? fallback : null}
        environmentId={environmentId}
        reload={reload}
        disabled={query.isPending}
        webBuildCommand={webBuildCommand}
        plainSite={plainSite}
        simplified={!!simplified}
        publishWorkflow={publishWorkflow}
      />
      {!requiredChecks && query.data?.projectScripts && !query.error && (
        <ProjectChecks
          environmentId={environmentId}
          projectId={projectId}
          available={query.data.projectScripts}
          needsLock={!!query.data.projectChecksNeedLock}
          binding={query.data.bindings.find(
            (b) => b.pluginName === PROJECT_CHECKS && b.projectId === projectId,
          )}
          reload={reload}
        />
      )}
    </>
  );
}

type Checkout = Exclude<FactoryRepositorySetup, { status: "not_git" | "no_commit" }>;
function RepositoryForm({
  environmentId,
  setup,
  nextControl,
  unavailableView,
  reload,
  disabled,
  webBuildCommand,
  plainSite,
  simplified,
  publishWorkflow,
}: {
  environmentId: EnvironmentId;
  setup: Checkout;
  nextControl: Ref<HTMLButtonElement>;
  unavailableView: ReactNode;
  reload: (saved?: boolean) => void;
  disabled: boolean;
  webBuildCommand: string | undefined;
  plainSite: PlainSiteFiles | undefined;
  simplified: boolean;
  publishWorkflow: Props["publishWorkflow"];
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(connectionQueries.save.permissionAtom(environmentId));
  const [edit, setEdit] = useState<Checkout | null>(null);
  const [receipt, setReceipt] = useState<{ source: Checkout; saved: Checkout } | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveError, setMessage] = useState<string | null>(null);
  const submitting = useRef<HTMLButtonElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A refused binding keeps its draft without a roster refresh. Restore the button once it is enabled.
  useEffect(() => {
    if (busy) return;
    if (saveError && document.activeElement === document.body) submitting.current?.focus();
    submitting.current = null;
  }, [busy, saveError]);
  if (unavailableView) return unavailableView;
  const managed = setup.status === "managed";
  // A fresh read after a restore can legitimately have an earlier binding timestamp.
  const current = receipt?.source === setup ? receipt.saved : setup;
  const fields = [
    ["repo", gt`Repository`],
    ["baseBranch", gt`Base branch`],
    ["worktreeRoot", gt`Folder for build copies`],
  ] as const;
  const updated = edit && edit.expectedUpdatedAtMs !== current.expectedUpdatedAtMs;
  const configured =
    current.status === "configured" &&
    (!edit || fields.every(([key]) => edit[key].trim() === current[key]));
  if (updated && configured) {
    setEdit(null);
    setMessage(null);
  }
  const conflict = updated && !configured;
  const draft = edit ?? current;
  const unavailable = disabled || busy || managed || !allowed || !!conflict;
  const changed = gt`Repository settings changed. Refresh and review them before saving.`;
  const message = conflict ? changed : saveError;
  const offerWeb = !!webBuildCommand && current.status !== "configured";
  const plain = webBuildCommand === PLAIN_SITE;
  const enableWeb = async (command: string) => {
    try {
      const result = await saveConnection(registry, environmentId, {
        projectId: draft.projectId,
        pluginName: TrimmedNonEmptyString.make("factory.verifier.web"),
        enabled: true,
        expectedUpdatedAtMs: null,
        secretBindings: {},
        config: webPreset(command),
      });
      if (AsyncResult.isSuccess(result) && result.value.binding.enabled) return true;
    } catch {
      // Reported below; the Browser check row can enable it on its own.
    }
    setMessage(
      gt`Repository saved. The browser check is not on yet. Turn it on under Browser check.`,
    );
    return false;
  };
  const save = async (verify: boolean) => {
    if (unavailable) return;
    submitting.current =
      document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    const { projectId, expectedUpdatedAtMs, repoPath } = draft;
    const config = {
      repoPath,
      repo: draft.repo.trim(),
      baseBranch: draft.baseBranch.trim(),
      worktreeRoot: draft.worktreeRoot.trim(),
    };
    setBusy(true);
    setMessage(null);
    const handled = await (async () => {
      const result = await saveConnection(registry, environmentId, {
        projectId,
        pluginName: FACTORY_REPOSITORY_PLUGIN,
        expectedUpdatedAtMs,
        config,
      });
      if (AsyncResult.isSuccess(result)) {
        const binding = result.value.binding;
        if (
          binding.projectId === projectId &&
          binding.pluginName === FACTORY_REPOSITORY_PLUGIN &&
          binding.enabled &&
          binding.updatedAtMs > (expectedUpdatedAtMs ?? -1) &&
          Object.entries(config).every(([key, value]) => binding.config[key] === value)
        ) {
          setReceipt({
            source: setup,
            saved: {
              ...config,
              projectId,
              expectedUpdatedAtMs: binding.updatedAtMs,
              status: "configured",
            },
          });
          setEdit(null);
          // The recommended workflow cannot run without the check it asks for.
          const checked = !webBuildCommand || (verify && (await enableWeb(webBuildCommand)));
          if (checked) await publishWorkflow?.();
          reload(true);
          return true;
        }
      }
      const error = AsyncResult.isFailure(result)
        ? Option.getOrNull(Cause.findErrorOption(result.cause))
        : null;
      if (isPluginError(error)) {
        if (error.repositoryIssue) {
          setMessage(repositoryFix(error.repositoryIssue, gt));
          return true;
        }
        if (error.reason === "invalid_config") {
          setEdit(draft);
          setMessage(changed);
          reload(false);
          return true;
        }
      }
    })().catch(() => {
      // The write may have succeeded before the connection closed.
    });
    setBusy(false);
    if (handled) return;
    setEdit(draft);
    setMessage(gt`Could not confirm the repository. Check project access and refresh.`);
    reload(false);
  };
  const saveDisabled =
    unavailable || configured || !draft.baseBranch.trim() || !draft.worktreeRoot.trim();
  const compact =
    simplified &&
    current.status === "unbound" &&
    !message &&
    !!current.baseBranch.trim() &&
    !!current.worktreeRoot.trim();
  const moreActions = (
    <>
      {!managed && offerWeb && (
        <Button
          type="button"
          size="xs-multiline"
          variant="outline"
          disabled={saveDisabled}
          onClick={() => save(false)}
        >{gt`Use this repository without the browser check`}</Button>
      )}
      <Button
        type="button"
        size="compact"
        variant="outline"
        ref={saveDisabled ? nextControl : undefined}
        disabled={busy || disabled}
        onClick={() => {
          setEdit(null);
          setMessage(null);
          reload();
        }}
      >{gt`Refresh`}</Button>
    </>
  );
  const advanced = (
    <>
      {fields.map(([key, label]) => (
        <label key={key} className="block space-y-1">
          <span>{label}</span>
          <Input
            size="compact"
            value={draft[key]}
            disabled={unavailable}
            onChange={(event) => {
              const next = { ...draft, [key]: event.currentTarget.value };
              setEdit(fields.every(([field]) => next[field] === current[field]) ? null : next);
              setMessage(null);
            }}
          />
        </label>
      ))}
    </>
  );
  return (
    <div className="min-w-0 space-y-2 text-xs">
      <code className="break-all">{draft.repoPath}</code>
      {configured && <p role="status">{gt`Configured`}</p>}
      {managed && <p>{repositoryFix("managed", gt)}</p>}
      {!managed && !allowed && (
        <p>{gt`This is a read-only connection. Ask the administrator for permission to operate.`}</p>
      )}
      {current.status === "invalid_origin" && !message && <p>{repositoryFix("origin", gt)}</p>}
      {current.status === "invalid_branch" && !message && <p>{repositoryFix("branch", gt)}</p>}
      {current.status === "invalid_worktree" && !message && <p>{repositoryFix("worktree", gt)}</p>}
      {compact ? (
        <>
          <p>{gt`Builds start from ${{ branch: draft.baseBranch }}`}</p>
          {offerWeb && (
            <p>
              {gt`Browser check`} ·{" "}
              {plain ? <PlainWebsiteNote site={plainSite} /> : <code>{webBuildCommand}</code>}
            </p>
          )}
          <details>
            <summary className="cursor-pointer text-muted-foreground">{gt`Advanced`}</summary>
            <div className="mt-2 space-y-2">
              {advanced}
              <div className="flex flex-wrap items-center gap-2">{moreActions}</div>
            </div>
          </details>
        </>
      ) : (
        <>
          {advanced}
          {offerWeb && plain && (
            <p>
              <PlainWebsiteNote site={plainSite} />
            </p>
          )}
        </>
      )}
      {message && (
        <p role="alert" className="text-destructive">
          {message}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!managed && (
          <Button
            type="button"
            size="sm-multiline"
            ref={saveDisabled ? undefined : nextControl}
            disabled={saveDisabled}
            onClick={() => save(offerWeb)}
          >
            {offerWeb
              ? compact || plain
                ? gt`Use this folder and check builds`
                : gt`Use this repository and verify web builds with ${{ command: webBuildCommand }}`
              : gt`Use this repository`}
          </Button>
        )}
        {!compact && moreActions}
        {!managed && current.status !== "configured" && (
          <ChooseAnotherFolder environmentId={environmentId} disabled={busy || disabled} />
        )}
        {publishWorkflow && !configured && (
          <span className="basis-full text-muted-foreground">{gt`Also turns on the recommended build steps. You can change them later.`}</span>
        )}
      </div>
    </div>
  );
}
