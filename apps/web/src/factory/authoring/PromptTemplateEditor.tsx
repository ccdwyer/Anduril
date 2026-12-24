import { TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryTemplatesCreateVersionInput,
  ManagedPromptTemplateId,
  PromptTemplateVersionRecord,
} from "@t3tools/contracts/factoryPromptTemplates";
import { useGT } from "gt-react";
import { useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { sha256Hex } from "./GraphSerializer";

const MANAGED_TEMPLATES: ReadonlyArray<ManagedPromptTemplateId> = [
  "refiner",
  "builder",
  "steering-classifier",
  "reviewer",
  "verifier",
  "planner",
];

export interface PromptTemplateEditorProps {
  readonly projectId: ProjectId;
  readonly templates: ReadonlyArray<PromptTemplateVersionRecord>;
  readonly pinnedTemplates: Readonly<Record<string, number>>;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly onCreateTemplateVersion?: (
    input: FactoryTemplatesCreateVersionInput,
  ) => void | Promise<PromptTemplateVersionRecord | undefined>;
  readonly onPinTemplateVersion?: (templateId: ManagedPromptTemplateId, version: number) => void;
}

interface Draft {
  body: string;
  note: string;
  base: string;
}

function invalidVariables(body: string) {
  return /\{\{(?!\w+\}\})|\{\{(?:__proto__|prototype|constructor)\}\}|\{\{\w+\}\}\}/.test(body);
}

export function PromptTemplateEditor(props: PromptTemplateEditorProps) {
  return <ProjectTemplates key={props.projectId} {...props} />;
}

function ProjectTemplates({
  projectId,
  templates,
  pinnedTemplates,
  onCreateTemplateVersion,
  onDirtyChange,
  onPinTemplateVersion,
}: PromptTemplateEditorProps) {
  const gt = useGT();
  const bodyId = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const [id, setId] = useState<ManagedPromptTemplateId>("refiner");
  const [drafts, setDrafts] = useState<Partial<Record<ManagedPromptTemplateId, Draft | undefined>>>(
    {},
  );
  const [receipts, setReceipts] = useState<
    Partial<Record<ManagedPromptTemplateId, PromptTemplateVersionRecord>>
  >({});
  const [discarded, setDiscarded] = useState<Draft>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const history = templates.filter(
    (record) => record.projectId === projectId && record.templateId === id,
  );
  const receipt = receipts[id];
  if (receipt && !history.some((record) => record.version === receipt.version))
    history.push(receipt);
  history.sort((a, b) => b.version - a.version);
  const latest = history[0];
  const head = latest?.version ?? 1;
  const base = `${head}:${latest?.contentSha256 ?? "built-in"}`;
  const draft = drafts[id];
  const body = draft?.body ?? latest?.body ?? "";
  const note = draft?.note ?? "";
  const pinned = pinnedTemplates[id];
  const stale = draft !== undefined && draft.base !== base;
  const invalid = invalidVariables(body);
  const names = new Set([...body.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]));
  const fields = [...names].filter(
    (name) =>
      ![
        "requestId",
        "intentRevision",
        "stepId",
        "task",
        "request",
        "pmRequest",
        "scopeSummary",
        "input",
        "outputs",
      ].includes(name ?? ""),
  );
  const setDraft = (next: Draft | undefined) => {
    const updated = { ...drafts, [id]: next };
    setDrafts(updated);
    const dirty = Object.values(updated).some(Boolean);
    if (dirty !== Object.values(drafts).some(Boolean)) onDirtyChange?.(dirty);
  };
  const update = (change: Partial<Draft>) => {
    setDiscarded(undefined);
    setDraft({ body, note, base: draft?.base ?? base, ...change });
    setError("");
    setNotice("");
  };

  const insert = (name: string) => {
    const area = editor.current;
    if (!area) return;
    const token = `{{${name}}}`;
    const cursor = area.selectionStart + token.length;
    update({ body: body.slice(0, area.selectionStart) + token + body.slice(area.selectionEnd) });
    area.focus();
    requestAnimationFrame(() => area.setSelectionRange(cursor, cursor));
  };

  const save = async () => {
    if (!onCreateTemplateVersion || saving || stale || invalid || !body.trim()) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const record = await onCreateTemplateVersion({
        projectId,
        templateId: id,
        expectedBaseVersion: head,
        body: TrimmedNonEmptyString.make(body.trim()),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      if (
        !record ||
        record.projectId !== projectId ||
        record.templateId !== id ||
        record.body !== body.trim() ||
        record.contentSha256 !== sha256Hex(record.body) ||
        (record.note ?? "") !== note.trim() ||
        record.version <= head
      ) {
        setError(gt`Save unconfirmed. Your edits are here. Check history before retrying.`);
        return;
      }
      setReceipts({ ...receipts, [id]: record });
      setDraft(undefined);
      setNotice(
        record.version === head + 1
          ? gt`Saved v${{ version: record.version }}. The workflow pin has not changed.`
          : gt`Saved v${{ version: record.version }} after another edit. Compare versions before pinning.`,
      );
    } catch {
      setError(gt`Save unconfirmed. Your edits are here. Check history before retrying.`);
    } finally {
      setSaving(false);
    }
  };

  const pinButton = (version: number, blocked = false) =>
    onPinTemplateVersion && (
      <Button
        size="compact"
        variant="outline"
        type="button"
        data-testid={`template-pin-${id}-v${version}`}
        disabled={blocked || saving || pinned === version}
        onClick={() => {
          onPinTemplateVersion(id, version);
          setNotice("");
        }}
      >
        {pinned === version ? gt`Pinned` : gt`Pin v${{ version }}`}
      </Button>
    );

  return (
    <section
      data-testid="prompt-template-editor"
      aria-label={gt`Versioned prompt templates`}
      className="@container space-y-3 rounded-lg border border-border bg-background p-3 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{gt`Prompt library`}</h3>
        <span data-testid={`template-pinned-badge-${id}`} className="font-medium">
          {pinned === undefined ? gt`No workflow pin` : gt`Workflow pin: v${{ version: pinned }}`}
        </span>
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label={gt`Managed templates`}>
        {MANAGED_TEMPLATES.map((key) => (
          <Button
            key={key}
            type="button"
            size="compact"
            variant={key === id ? "secondary" : "ghost"}
            aria-pressed={key === id}
            data-testid={`template-tab-${key}`}
            disabled={saving}
            onClick={() => {
              if (key !== id) setDiscarded(undefined);
              setId(key);
              setError("");
              setNotice("");
            }}
          >
            {key}
            {drafts[key] ? gt` (edited)` : ""}
          </Button>
        ))}
      </div>
      {pinned !== undefined &&
      pinned !== 1 &&
      !history.some((record) => record.version === pinned) ? (
        <p
          role="alert"
          className="text-destructive"
        >{gt`Pinned v${{ version: pinned }} is missing from this project’s history. Refresh or choose an available version.`}</p>
      ) : pinned !== undefined && pinned < head ? (
        <p role="status">{gt`This workflow uses v${{ pinned }}. Review v${{ head }} before switching.`}</p>
      ) : null}
      <div className="grid gap-4 @2xl:grid-cols-2">
        <div className="min-w-0 space-y-2">
          <label htmlFor={bodyId} className="block font-semibold">
            {onCreateTemplateVersion
              ? gt`New ${{ id }} version`
              : gt`Latest ${{ id }} instructions`}
          </label>
          <Textarea
            id={bodyId}
            ref={editor}
            rows={7}
            size="sm"
            spellCheck={false}
            autoComplete="off"
            data-testid="template-body-textarea"
            readOnly={!onCreateTemplateVersion || saving}
            value={body}
            aria-invalid={invalid}
            aria-describedby={`${bodyId}-help`}
            onChange={(event) => update({ body: event.target.value })}
            placeholder={gt`Write instructions for this step…`}
          />
          <div id={`${bodyId}-help`} className="space-y-1 text-muted-foreground" aria-live="polite">
            {invalid ? (
              <p className="text-destructive">{gt`Use {{name}} with letters, digits or underscores. Prototype keys are reserved.`}</p>
            ) : fields.length ? (
              <p className="wrap-anywhere">{gt`Check that the workflow provides these fields: ${{ fields: fields.join(", ") }}. Missing values stop the step.`}</p>
            ) : (
              <p>{gt`Variables used: ${{ count: names.size }}. Values are supplied at run time.`}</p>
            )}
          </div>
          {onCreateTemplateVersion && (
            <>
              <div
                className="flex flex-wrap items-center gap-1"
                role="group"
                aria-label={gt`Insert variable`}
              >
                <span className="mr-1 text-muted-foreground">{gt`Insert`}</span>
                {["requestId", "stepId", "intentRevision", "task", "request"].map((name) => (
                  <Button
                    key={name}
                    type="button"
                    variant="outline"
                    size="compact"
                    disabled={saving}
                    onClick={() => insert(name)}
                  >{`{{${name}}}`}</Button>
                ))}
              </div>
              <details className="text-muted-foreground">
                <summary className="cursor-pointer">{gt`Example with fictional data`}</summary>
                <p data-testid="template-example">{gt`“Summarize {{requestId}}” becomes “Summarize DEMO-42”.`}</p>
              </details>
              <p className="text-muted-foreground">{gt`Versions and notes are permanent. Keep private data and credentials out of both.`}</p>
              <Input
                size="compact"
                data-testid="template-note-input"
                autoComplete="off"
                disabled={saving}
                aria-label={gt`Change note`}
                placeholder={gt`Change note (optional)`}
                value={note}
                onChange={(event) => update({ note: event.target.value })}
              />
              {stale && (
                <div role="alert" className="space-y-2 rounded-md border border-border p-2">
                  <p>{gt`History changed while you were editing. Compare your draft with v${{ version: head }} before saving.`}</p>
                  <Button
                    type="button"
                    size="compact"
                    variant="outline"
                    disabled={saving}
                    onClick={() => update({ base })}
                  >{gt`Keep my edits after review`}</Button>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="compact"
                  data-testid="template-save-version-button"
                  disabled={
                    saving ||
                    stale ||
                    invalid ||
                    !body.trim() ||
                    (head > 1 && body.trim() === latest?.body)
                  }
                  onClick={() => void save()}
                >
                  {saving ? gt`Saving…` : gt`Save as v${{ version: head + 1 }}`}
                </Button>
                {draft && (
                  <Button
                    size="compact"
                    type="button"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => {
                      setDiscarded(draft);
                      setDraft(undefined);
                      setError("");
                    }}
                  >{gt`Discard edits`}</Button>
                )}
                {discarded && (
                  <Button
                    size="compact"
                    type="button"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => update(discarded)}
                  >{gt`Undo discard`}</Button>
                )}
              </div>
              {error && (
                <p role="alert" data-testid="template-error" className="text-destructive">
                  {error}
                </p>
              )}
              {notice && <p role="status">{notice}</p>}
            </>
          )}
        </div>
        <div className="min-w-0 space-y-2">
          <h4 className="font-semibold">{gt`Version history`}</h4>
          <p className="text-muted-foreground">{gt`Pins change the workflow draft. Save and publish it to use the selection in new runs.`}</p>
          {!history.length && (
            <p data-testid="template-history-empty">{gt`No custom versions yet.`}</p>
          )}
          <ul
            key={id}
            data-testid="template-history-list"
            className="max-h-96 space-y-2 overflow-y-auto"
          >
            {history
              .filter((record) => record.version > 1)
              .map((record) => (
                <li
                  key={record.version}
                  data-testid={`template-version-${id}-v${record.version}`}
                  data-sha256={record.contentSha256}
                  className="space-y-1 rounded-md border border-border bg-muted/20 p-2 wrap-anywhere"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong>
                      {record.version === head
                        ? gt`v${{ version: record.version }} · Latest`
                        : `v${record.version}`}
                    </strong>
                    {pinButton(record.version, invalidVariables(record.body))}
                  </div>
                  <p className="text-muted-foreground">
                    {record.authorId} · {new Date(record.createdAtMs).toLocaleString()}
                  </p>
                  {record.note && <p>{record.note}</p>}
                  {invalidVariables(record.body) && (
                    <p className="text-destructive">{gt`Invalid variables. Save a corrected version before pinning.`}</p>
                  )}
                  <details open={stale && record.version === head}>
                    <summary className="cursor-pointer font-mono">{gt`SHA-256 ${{ sha: record.contentSha256.slice(0, 12) }}… · Inspect`}</summary>
                    <code className="block break-all text-muted-foreground">
                      {record.contentSha256}
                    </code>
                    <pre className="mt-2 whitespace-pre-wrap wrap-anywhere">{record.body}</pre>
                  </details>
                </li>
              ))}
            <li
              data-testid={`template-version-${id}-v1`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2"
            >
              <strong>{gt`v1 · Built-in`}</strong>
              {pinButton(1)}
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
