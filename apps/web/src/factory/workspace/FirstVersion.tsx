import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  type EnvironmentId,
  type ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type {
  FactoryFirstVersion,
  FactoryFirstVersionFile,
} from "@t3tools/contracts/factoryPlugins";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, useGT } from "gt-react";
import { memo, useContext, useId, useState } from "react";

import { dispatchCommandPalette } from "../../commandPaletteStore";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { formatBytes } from "../../lib/formatBytes";
import { useProjects } from "../../state/entities";
import { connectionQueries, readFirstVersion, saveFirstVersion } from "./connectionRpc";
import { factoryLocation } from "./factoryLocation";

type Ready = Extract<FactoryFirstVersion, { status: "ready" }>;
type Refused = Extract<FactoryFirstVersion, { status: "refused" }>;
type Problem = "read" | "save" | "changed" | Refused;

/** The control that had the focus is gone or disabled by the time these appear. */
const focusOnMount = (element: HTMLElement | null) => element?.focus();

/** What starts ticked. After a change, choices stay, but a tick never covers a new reason to hold the file. */
const startTicks = (
  files: ReadonlyArray<FactoryFirstVersionFile>,
  previous?: { readonly listing: Ready; readonly ticked: ReadonlySet<string> },
) => {
  const known = new Map(previous?.listing.files.map((file) => [file.path, file.hold]));
  return new Set(
    files.flatMap(({ path, hold }) =>
      (
        previous && known.has(path)
          ? previous.ticked.has(path) && (!hold || known.get(path) === hold)
          : !hold
      )
        ? path
        : [],
    ),
  );
};

/** Lists what is in a folder without a saved version, and saves exactly the ticked files. */
export function FirstVersion({
  environmentId,
  projectId,
  cwd,
  disabled,
  onSaved,
  reload,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  cwd: string;
  disabled: boolean;
  onSaved: () => void;
  reload: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const allowed = useAtomValue(connectionQueries.saveFirstVersion.permissionAtom(environmentId));
  const nameId = useId();
  const [listing, setListing] = useState<Ready | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [cancelled, setCancelled] = useState(false);

  const waiting = busy || disabled;
  const open = async (changed: boolean) => {
    const result = await readFirstVersion(registry, environmentId, { projectId }).catch(() => null);
    if (!result || !AsyncResult.isSuccess(result)) {
      setListing(null);
      setProblem("read");
      // Another window may have saved it, or the project may have moved.
      return reload();
    }
    if (result.value.status === "refused") {
      setListing(null);
      return setProblem(result.value);
    }
    setTicked(startTicks(result.value.files, changed && listing ? { listing, ticked } : undefined));
    setListing(result.value);
    setProblem(changed ? "changed" : null);
  };
  const save = async (from: Ready) => {
    const result = await saveFirstVersion(registry, environmentId, cwd, {
      projectId,
      fingerprint: from.fingerprint,
      paths: [...ticked],
      ...(from.needsName ? { name: TrimmedNonEmptyString.make(name.trim()) } : {}),
    }).catch(() => null);
    if (!result || !AsyncResult.isSuccess(result)) {
      setProblem("save");
      return reload();
    }
    if (result.value.status === "changed") return open(true);
    if (result.value.status === "refused") {
      setListing(null);
      return setProblem(result.value);
    }
    onSaved();
    reload();
  };
  const run = async (work: () => Promise<void>) => {
    if (waiting) return;
    // A new alert, so that the same answer is announced again.
    setProblem(null);
    setBusy(true);
    await work();
    setBusy(false);
  };

  const refused = typeof problem === "object" ? problem : null;
  const alert = refused ? (
    <RefusedNotice refused={refused} />
  ) : problem ? (
    <p role="alert" tabIndex={-1} ref={focusOnMount} className="text-destructive">
      {problem === "read"
        ? gt`Could not read this folder. Refresh and try again.`
        : problem === "save"
          ? gt`Could not confirm the first version. Refresh to check the folder before trying again.`
          : gt`Something in this folder changed. Check the new list and save again.`}
    </p>
  ) : null;
  const refresh = (
    <Button
      type="button"
      size="compact"
      variant="outline"
      disabled={waiting}
      onClick={() => {
        setProblem(null);
        setListing(null);
        reload();
      }}
    >{gt`Refresh`}</Button>
  );

  if (!listing)
    return (
      <div className="space-y-2">
        <p>{gt`This folder has no saved version yet. Each build starts from one, so save one first. You choose the files, and nothing is uploaded.`}</p>
        <code className="break-all">{cwd}</code>
        {!allowed && (
          <p>{gt`Ask the administrator for permission to change source control, then refresh.`}</p>
        )}
        {alert}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="compact"
            ref={cancelled ? focusOnMount : undefined}
            disabled={!allowed}
            // Disabling the pressed button would drop keyboard focus.
            aria-disabled={waiting || undefined}
            onClick={() => run(() => open(false))}
          >{gt`Save a first version`}</Button>
          {refresh}
          <ChooseAnotherFolder environmentId={environmentId} disabled={waiting} />
        </div>
      </div>
    );

  const { files, leftOut, moreLeftOut } = listing;
  const leftOutNames = leftOut.join(", ");
  const secrets = files.filter((file) => file.hold === "secret");
  const large = files.filter((file) => file.hold === "too_large");
  const bytes = files.reduce((sum, file) => sum + (ticked.has(file.path) ? file.bytes : 0), 0);
  return (
    <section
      key={listing.fingerprint}
      aria-label={gt`First version`}
      className="min-w-0 space-y-2 text-xs"
    >
      <h4
        tabIndex={-1}
        // An alert below mounts after this and takes the focus instead.
        ref={focusOnMount}
        className="font-medium text-sm outline-none"
      >{gt`Choose the files to save`}</h4>
      {alert}
      <p role="status">
        {gt`${{ selected: ticked.size }} of ${{ total: files.length }} files`} ·{" "}
        {formatBytes(bytes)}
      </p>
      <div className="max-h-72 overflow-y-auto rounded-md border">
        {[...secrets, ...large, ...files.filter((file) => !file.hold)].map((file) => (
          <FileRow
            key={file.path}
            file={file}
            checked={ticked.has(file.path)}
            disabled={busy}
            setTicked={setTicked}
          />
        ))}
      </div>
      {[...secrets, ...large].some((file) => !ticked.has(file.path) && !file.keptByIgnore) && (
        <p>{gt`Unticked files that may hold a password, and files larger than 10 MB, stay out of later versions too. None of your files change.`}</p>
      )}
      {listing.suggestedIgnore && ticked.has(".gitignore") && (
        <p>{gt`“.gitignore” is a new file. It keeps folders that can be made again, and “.env” files, out of later versions.`}</p>
      )}
      {leftOut.length > 0 && (
        <p className="break-all text-muted-foreground">
          {moreLeftOut
            ? gt`Left out: ${{ folders: leftOutNames }} and ${{ count: moreLeftOut }} more`
            : gt`Left out: ${{ folders: leftOutNames }}`}
        </p>
      )}
      {listing.needsName && (
        <div className="space-y-1">
          <label htmlFor={nameId}>{gt`Your name`}</label>
          <Input
            id={nameId}
            size="compact"
            value={name}
            maxLength={100}
            autoComplete="name"
            disabled={busy}
            aria-describedby={nameId + "-why"}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <p
            id={nameId + "-why"}
            className="text-muted-foreground"
          >{gt`Every version shows who saved it. It is used for this project only.`}</p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm-multiline"
          disabled={!allowed || ticked.size === 0 || (listing.needsName && !name.trim())}
          aria-disabled={waiting || undefined}
          onClick={() => run(() => save(listing))}
        >
          {busy
            ? gt`Saving…`
            : gt`${plural(
                { count: ticked.size },
                {
                  one: part`Save ${{ count: ticked.size }} file`,
                  other: part`Save ${{ count: ticked.size }} files`,
                },
              )}`}
        </Button>
        <Button
          type="button"
          size="compact"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setListing(null);
            setProblem(null);
            setCancelled(true);
          }}
        >{gt`Cancel`}</Button>
        {problem === "save" && refresh}
      </div>
    </section>
  );
}

const FileRow = memo(function FileRow({
  file,
  checked,
  disabled,
  setTicked,
}: {
  file: FactoryFirstVersionFile;
  checked: boolean;
  disabled: boolean;
  setTicked: (update: (previous: ReadonlySet<string>) => ReadonlySet<string>) => void;
}) {
  const gt = useGT();
  return (
    <label className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 [content-visibility:auto] not-last:border-b has-disabled:cursor-not-allowed has-disabled:opacity-64">
      <Checkbox
        checked={checked}
        disabled={disabled || file.hold === "too_large"}
        onCheckedChange={(next) =>
          setTicked((previous) => {
            const paths = new Set(previous);
            if (next) paths.add(file.path);
            else paths.delete(file.path);
            return paths;
          })
        }
      />
      <span className="min-w-0 flex-1">
        <span className="block break-all font-mono">{file.path}</span>
        {file.hold && (
          <span className="block text-muted-foreground">
            {file.hold === "too_large"
              ? gt`Larger than 10 MB`
              : file.keptByIgnore
                ? gt`This may hold a password. Your “.gitignore” file keeps it, so a later version can include it.`
                : gt`This may hold a password`}
          </span>
        )}
      </span>
      <span className="shrink-0 text-muted-foreground tabular-nums">{formatBytes(file.bytes)}</span>
    </label>
  );
});

function RefusedNotice({ refused }: { refused: Refused }) {
  const gt = useGT();
  const folders = refused.folders.join(", ");
  return (
    <p role="alert" tabIndex={-1} ref={focusOnMount} className="break-words">
      {refused.reason === "inside_repository"
        ? gt`This folder is part of a larger project: ${{ folders }}`
        : refused.reason === "contains_repository"
          ? gt`There is another project with its own saved versions in this folder: ${{ folders }}. Choose a folder with one project in it.`
          : refused.reason === "too_many"
            ? gt`There are more than 2,000 files here, most of them in: ${{ folders }}. Name what you do not need in a “.gitignore” file, then try again.`
            : refused.reason === "staged"
              ? gt`Git holds a different, staged copy of: ${{ folders }}. Make the first commit with Git yourself, so that this copy is not lost.`
              : gt`These files are larger than 200 MB together, most of it in: ${{ folders }}. Name what you do not need in a “.gitignore” file, then try again.`}
    </p>
  );
}

export function ChooseAnotherFolder({
  environmentId,
  disabled,
}: {
  environmentId: EnvironmentId;
  disabled?: boolean;
}) {
  const gt = useGT();
  return (
    <Button
      type="button"
      size="compact"
      variant="outline"
      disabled={disabled}
      onClick={() => dispatchCommandPalette({ _tag: "OpenTeamProject", environmentId })}
    >{gt`Choose another folder`}</Button>
  );
}

/** For a project folder that is only a part of a repository. */
export function LargerProject({
  environmentId,
  folder,
}: {
  environmentId: EnvironmentId;
  folder: string;
}) {
  const gt = useGT();
  const project = useProjects().find(
    (item) =>
      item.environmentId === environmentId && item.workspaceRoot === folder && !item.archivedAt,
  );
  return (
    <div className="space-y-2">
      <p role="alert" className="break-words">
        {gt`This folder is part of a larger project: ${{ folders: folder }}`}
      </p>
      <p>{gt`Use the folder of the whole project, or a folder outside it.`}</p>
      <div className="flex flex-wrap items-center gap-2">
        {project && (
          <Button size="compact" render={<Link {...factoryLocation(environmentId, project.id)} />}>
            {gt`Open ${{ project: project.title }}`}
          </Button>
        )}
        <ChooseAnotherFolder environmentId={environmentId} />
      </div>
    </div>
  );
}
