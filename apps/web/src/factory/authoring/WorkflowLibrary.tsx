import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowDefinitionV1, WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { Input } from "../../components/ui/input";
import { WorkflowFileError } from "./workflowFilesValidation";
import { Button } from "../../components/ui/button";
import { copyWorkflow, readWorkflowFile, workflowTemplate } from "./workflowFiles";

const isWorkflowFileError = Schema.is(WorkflowFileError);

export type NewWorkflowMode = "new" | "duplicate" | "import";

interface Props {
  projectId: ProjectId;
  mode: NewWorkflowMode;
  source: WorkflowDefinitionV1;
  knownIds: ReadonlySet<WorkflowDefId>;
  onCreate?: (definition: WorkflowDefinitionV1) => Promise<string | null>;
  onCancel: () => void;
}

function suggestId(original: string, known: ReadonlySet<string>, copy: boolean) {
  const base =
    original
      .replace(/[^a-zA-Z0-9._:-]/g, "-")
      .replace(/^[^a-zA-Z0-9]+/, "")
      .slice(0, 128) || "workflow";
  if (!copy && !known.has(base)) return base;
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "-copy" : `-copy-${n}`;
    const candidate = base.slice(0, 128 - suffix.length) + suffix;
    if (!known.has(candidate) && candidate !== original) return candidate;
  }
}

export function WorkflowLibrary(props: Props) {
  return <LibraryForm key={JSON.stringify([props.projectId, props.mode])} {...props} />;
}

function LibraryForm({ mode, source, knownIds, projectId, onCreate, onCancel }: Props) {
  const gt = useGT();
  const m = useMessages();
  const intakeId = workflowTemplate(projectId, "build").workflowId;
  const [selected, setSelected] = useState<WorkflowDefinitionV1 | null>(
    mode === "import" ? null : mode === "duplicate" ? source : workflowTemplate(projectId, "build"),
  );
  const [name, setName] = useState(
    mode === "duplicate" ? gt`${source.name ?? source.workflowId} copy` : (selected?.name ?? ""),
  );
  const [id, setId] = useState<string>(() =>
    selected ? suggestId(selected.workflowId, knownIds, mode === "duplicate") : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [transfer, setTransfer] = useState(false);
  const [inspect, setInspect] = useState(false);
  const [filename, setFilename] = useState("");
  const [intakeConfirmed, setIntakeConfirmed] = useState(false);
  const choose = (next: WorkflowDefinitionV1) => {
    setSelected(next);
    setName(next.name ?? next.workflowId);
    setId(suggestId(next.workflowId, knownIds, false));
    setIntakeConfirmed(false);
    setError(null);
    setTransfer(false);
  };
  const load = async (file: File) => {
    setBusy(true);
    setInspect(false);
    setSelected(null);
    setFilename(file.name);
    setError(null);
    try {
      const definition = await readWorkflowFile(file);
      const nodeIds = new Set<string>();
      for (const { nodeId } of definition.nodes) {
        if (nodeIds.has(nodeId)) {
          setError(gt`Duplicate node ID "${nodeId}". Give each node a unique ID and try again.`);
          return;
        }
        nodeIds.add(nodeId);
      }
      choose(definition);
    } catch (cause) {
      const reason = isWorkflowFileError(cause) ? cause.reason : null;
      const messages = {
        size: gt`Choose a file of 1 MiB or less.`,
        format: gt`Choose a .json, .yaml or .yml file.`,
        encoding: gt`Save the file as UTF-8 and try again.`,
        complexity: gt`Use at most 128 nodes. Simplify nested data and expand YAML aliases before importing.`,
        duplicate: gt`Remove duplicate JSON keys before importing. Each field must appear only once.`,
        metadata: gt`Remove __proto__ keys and store large integers as strings in extensions. Use only finite numbers.`,
      };
      setError(
        reason
          ? messages[reason]
          : gt`Choose a valid Factory v1 JSON or YAML workflow. Unknown fields belong in extensions.`,
      );
    } finally {
      setBusy(false);
    }
  };
  const ids: ReadonlySet<string> = knownIds;
  const duplicate =
    ids.has(id.trim()) || (mode === "duplicate" && id.trim() === selected?.workflowId);
  const intake = id.trim() === intakeId;
  const gates = selected?.nodes.filter((node) => node.kind === "approval_gate") ?? [];
  const actions = selected?.nodes.filter((node) => node.kind === "trusted_action") ?? [];
  const validId = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id.trim());
  const otherProject = selected !== null && selected.projectId !== projectId;
  const allowed =
    selected &&
    !duplicate &&
    validId &&
    !!name.trim() &&
    (!otherProject || transfer) &&
    (!intake || intakeConfirmed);
  const create = async () => {
    if (!onCreate || !selected || !allowed || busy) return;
    setBusy(true);
    setError(null);
    try {
      setError(await onCreate(copyWorkflow(selected, projectId, id, name)));
    } catch {
      setError(gt`Draft creation could not be confirmed. Check the draft list before retrying.`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset
      disabled={busy}
      data-testid="workflow-library"
      aria-busy={busy}
      className="min-w-0 space-y-3 text-sm rounded-lg border border-border bg-background p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">
          {mode === "new"
            ? gt`Start from a template`
            : mode === "duplicate"
              ? gt`Duplicate workflow`
              : gt`Import workflow`}
        </h3>
        <Button
          type="button"
          size="compact"
          variant="ghost"
          onClick={onCancel}
        >{gt`Cancel`}</Button>
      </div>
      {mode === "new" ? (
        <div className="grid gap-2 sm:grid-cols-3">
          {(["build", "plan", "review"] as const).map((kind) => {
            const template = workflowTemplate(projectId, kind, m);
            return (
              <button
                key={kind}
                type="button"
                data-testid={`workflow-template-${kind}`}
                aria-pressed={template.workflowId === selected?.workflowId}
                onClick={() => choose(template)}
                className="rounded-md border border-border px-3 py-2 text-left hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/5"
              >
                <div className="font-medium">
                  {kind === "plan"
                    ? gt`Plan and build`
                    : kind === "review"
                      ? gt`Review only`
                      : gt`Build and review`}
                </div>
                <span className="text-2xs text-muted-foreground">
                  {kind === "plan"
                    ? gt`Refiner → Builder → Owner`
                    : kind === "review"
                      ? gt`Reviewer → Owner`
                      : gt`Builder → Owner`}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      {mode === "import" ? (
        <label className="flex flex-wrap items-center gap-3 text-muted-foreground">
          {gt`Factory v1 · JSON or YAML · 1 MiB max`}
          <span className="relative cursor-pointer rounded-md border border-input px-2 py-1 text-foreground focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring">
            {filename ? gt`Choose another file` : gt`Choose file`}
            <input
              className="absolute inset-0 w-full cursor-pointer opacity-0"
              type="file"
              data-testid="workflow-import-file"
              accept=".json,.yaml,.yml"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (file) void load(file);
              }}
            />
          </span>
        </label>
      ) : null}
      {mode === "import" && filename ? (
        <p role="status" className="break-all text-xs text-muted-foreground">
          {busy && !selected ? gt`Reading file…` : <bdi>{filename}</bdi>}
        </p>
      ) : null}
      {selected ? (
        <>
          {mode !== "new" ? (
            <div className="space-y-1 rounded-md bg-muted/50 p-3 text-xs wrap-anywhere">
              <p className="font-medium">
                <bdi>{selected.workflowId}</bdi> · v{selected.version} ·{" "}
                <bdi>{selected.projectId}</bdi>
              </p>
              <p>{gt`Creates a separate draft at version 1. Prompt pins and workflow references stay unchanged.`}</p>
              <p>
                {gates.length
                  ? gt`Approval roles: ${{ roles: [...new Set(gates.map((node) => node.approvalGate.requiredRole))].join(", ") }}`
                  : gt`No approval gates. Review before publishing.`}
              </p>
              {actions.length ? (
                <p>{gt`Trusted actions: ${{ actions: actions.map((node) => node.trustedAction.actionId + "@" + node.trustedAction.version).join(", ") }}`}</p>
              ) : null}
              <details onToggle={(event) => setInspect(event.currentTarget.open)}>
                <summary className="cursor-pointer">{gt`Inspect source definition`}</summary>
                <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all">
                  {inspect ? JSON.stringify(selected, null, 2) : null}
                </pre>
              </details>
            </div>
          ) : null}
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1">
              {gt`Workflow name`}
              <Input
                size="compact"
                data-testid="workflow-new-name"
                aria-invalid={!name.trim()}
                value={name}
                onChange={(e) => {
                  setName(e.currentTarget.value);
                  setError(null);
                }}
              />
            </label>
            <label className="grid gap-1">
              {gt`Workflow ID`}
              <Input
                size="compact"
                data-testid="workflow-new-id"
                font="mono"
                aria-invalid={duplicate || !validId}
                value={id}
                onChange={(e) => {
                  setId(e.currentTarget.value);
                  setIntakeConfirmed(false);
                  setError(null);
                }}
              />
            </label>
          </div>
          {!name.trim() ? <p role="alert">{gt`Enter a workflow name.`}</p> : null}
          {intake && !duplicate ? (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={intakeConfirmed}
                onChange={(e) => setIntakeConfirmed(e.currentTarget.checked)}
              />
              {gt`Use the reserved intake ID. Publishing this draft will make it the default for PM requests.`}
            </label>
          ) : null}
          {duplicate ? (
            <p role="alert">{gt`This project already has that workflow ID. Choose another.`}</p>
          ) : !validId ? (
            <p role="alert">{gt`Use up to 128 letters, numbers, dots, colons, dashes or underscores. Start with a letter or number.`}</p>
          ) : null}
          {otherProject ? (
            <label className="flex items-center gap-2 wrap-anywhere">
              <input
                type="checkbox"
                checked={transfer}
                onChange={(e) => setTransfer(e.currentTarget.checked)}
              />
              {gt`Copy from ${selected.projectId} into ${projectId} and validate references here.`}
            </label>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground">{gt`Nodes: ${{ nodes: selected.nodes.length }} · Routes: ${{ routes: selected.edges.length }} · Unpublished`}</span>
            <Button
              type="button"
              size="compact"
              disabled={!onCreate || !allowed || busy}
              data-testid="workflow-new-submit"
              onClick={() => void create()}
            >
              {busy ? gt`Validating and saving…` : gt`Validate and create draft`}
            </Button>
          </div>
        </>
      ) : null}
      {error ? (
        <p role="alert" className="break-words text-destructive">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
