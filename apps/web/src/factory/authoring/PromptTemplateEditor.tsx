import {
  TrimmedNonEmptyString,
  type FactoryTemplatesCreateVersionInput,
  type ManagedPromptTemplateId,
  type ProjectId,
  type PromptTemplateVersionRecord,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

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
  readonly onCreateTemplateVersion?: (
    input: FactoryTemplatesCreateVersionInput,
  ) => void | Promise<PromptTemplateVersionRecord | undefined>;
  readonly onPinTemplateVersion?: (templateId: ManagedPromptTemplateId, version: number) => void;
}

function shortSha(sha256: string): string {
  return sha256.length > 14 ? `${sha256.slice(0, 12)}…` : sha256;
}

/**
 * D-2 Versioned Prompt Template Editor:
 * Edits B1/B2 managed prompt templates (`refiner`, `builder`, `steering-classifier`, `reviewer`,
 * `verifier`, `planner`). Every save creates an immutable `version + 1` record with its SHA-256
 * digest so active runs remain pinned to their launch template versions.
 */
export function PromptTemplateEditor(props: PromptTemplateEditorProps) {
  const gt = useGT();
  const { projectId, templates, pinnedTemplates, onCreateTemplateVersion, onPinTemplateVersion } =
    props;

  const [selectedTemplateId, setSelectedTemplateId] = useState<ManagedPromptTemplateId>("refiner");
  const [draftBodyByTemplate, setDraftBodyByTemplate] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const history = templates
    .filter((record) => record.templateId === selectedTemplateId)
    .toSorted((a, b) => b.version - a.version);
  const latest = history[0] ?? null;
  const nextVersion = latest ? latest.version + 1 : 1;
  const currentBody = draftBodyByTemplate[selectedTemplateId] ?? latest?.body ?? "";
  const pinnedVersion = pinnedTemplates[selectedTemplateId];

  const handleCreateVersion = async () => {
    if (!onCreateTemplateVersion) return;
    const trimmed = currentBody.trim();
    if (trimmed.length === 0) {
      setErrorMessage(gt`Prompt template body cannot be empty.`);
      return;
    }
    setErrorMessage(null);
    setSaving(true);
    try {
      const trimmedNote = note.trim();
      await onCreateTemplateVersion({
        projectId,
        templateId: selectedTemplateId,
        body: TrimmedNonEmptyString.make(trimmed),
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
      });
      setNote("");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      data-testid="prompt-template-editor"
      aria-label={gt`Versioned prompt templates`}
      className="space-y-3 rounded-md border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold text-foreground">{gt`Versioned prompt templates (D-2)`}</h3>
          <p className="text-3xs text-muted-foreground">
            {gt`Edits always create a new immutable version. Active runs stay pinned to their launch template versions.`}
          </p>
        </div>
        {pinnedVersion !== undefined ? (
          <span
            data-testid={`template-pinned-badge-${selectedTemplateId}`}
            className="rounded border border-info/40 bg-info/10 px-1.5 py-0.5 font-mono text-3xs text-info"
          >
            {gt`Workflow pin: v${pinnedVersion}`}
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-1" role="tablist" aria-label={gt`Managed templates`}>
        {MANAGED_TEMPLATES.map((templateId) => {
          const active = templateId === selectedTemplateId;
          const pin = pinnedTemplates[templateId];
          return (
            <button
              key={templateId}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`template-tab-${templateId}`}
              onClick={() => {
                setSelectedTemplateId(templateId);
                setErrorMessage(null);
              }}
              className={`rounded border px-2 py-1 font-mono text-3xs ${
                active
                  ? "border-info/50 bg-info/15 font-semibold text-info"
                  : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40"
              }`}
            >
              {pin !== undefined ? `${templateId} (v${pin})` : templateId}
            </button>
          );
        })}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-medium text-foreground">
              {gt`Compose ${selectedTemplateId} v${nextVersion}`}
            </span>
            {latest ? (
              <span className="font-mono text-3xs text-muted-foreground">
                {gt`Latest: v${latest.version}`}
              </span>
            ) : null}
          </div>

          <textarea
            data-testid="template-body-textarea"
            rows={7}
            value={currentBody}
            onChange={(event) => {
              const value = event.target.value;
              setDraftBodyByTemplate((prev) => ({
                ...prev,
                [selectedTemplateId]: value,
              }));
            }}
            placeholder={gt`Enter immutable prompt template instructions…`}
            className="w-full rounded border border-border bg-background p-2 font-mono text-xs text-foreground"
          />

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              data-testid="template-note-input"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={gt`Change note (optional)`}
              className="flex-1 rounded border border-border bg-background px-2 py-1 text-xs"
            />
            {onCreateTemplateVersion ? (
              <button
                type="button"
                data-testid="template-save-version-button"
                disabled={saving}
                onClick={() => {
                  void handleCreateVersion();
                }}
                className="rounded border border-info/40 bg-info/15 px-2.5 py-1 text-2xs font-medium text-info hover:bg-info/25 disabled:opacity-50"
              >
                {saving ? gt`Saving…` : gt`Save as v${nextVersion}`}
              </button>
            ) : null}
          </div>

          {errorMessage !== null ? (
            <p data-testid="template-error" className="text-3xs text-destructive">
              {errorMessage}
            </p>
          ) : null}
        </div>

        <div className="space-y-1.5">
          <div className="font-medium text-foreground">{gt`Immutable version history`}</div>
          {history.length === 0 ? (
            <p data-testid="template-history-empty" className="text-3xs text-muted-foreground">
              {gt`No custom versions stored yet (built-in default v1 active).`}
            </p>
          ) : (
            <ul
              data-testid="template-history-list"
              className="max-h-56 space-y-1.5 overflow-y-auto"
            >
              {history.map((record) => {
                const isPinned = pinnedVersion === record.version;
                return (
                  <li
                    key={`${record.templateId}@v${record.version}`}
                    data-testid={`template-version-${record.templateId}-v${record.version}`}
                    data-sha256={record.contentSha256}
                    className="space-y-1 rounded border border-border bg-muted/20 p-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 font-mono text-3xs">
                        <span className="font-semibold text-foreground">{`v${record.version}`}</span>
                        <span className="rounded bg-background px-1 py-0.5 text-muted-foreground">
                          {shortSha(record.contentSha256)}
                        </span>
                        <span className="text-muted-foreground">{record.authorId}</span>
                      </div>

                      {onPinTemplateVersion ? (
                        <button
                          type="button"
                          data-testid={`template-pin-${record.templateId}-v${record.version}`}
                          disabled={isPinned}
                          onClick={() => onPinTemplateVersion(record.templateId, record.version)}
                          className="rounded border border-border bg-background px-1.5 py-0.5 text-3xs text-foreground hover:bg-muted disabled:opacity-50"
                        >
                          {isPinned ? gt`Pinned` : gt`Pin v${record.version}`}
                        </button>
                      ) : null}
                    </div>

                    {record.note ? (
                      <div className="text-3xs text-muted-foreground">{record.note}</div>
                    ) : null}

                    <pre className="max-h-16 overflow-hidden whitespace-pre-wrap font-mono text-3xs text-muted-foreground">
                      {record.body}
                    </pre>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
