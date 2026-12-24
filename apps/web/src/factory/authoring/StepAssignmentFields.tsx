import { TrimmedNonEmptyString, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowStepNode } from "@t3tools/contracts/factoryAuthoring";
import type { ManagedPromptTemplateId } from "@t3tools/contracts/factoryPromptTemplates";
import { useAtomValue } from "@effect/atom-react";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { useGT } from "gt-react";
import { useId, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import type { NodeInspectorDrawerProps } from "./NodeInspectorDrawer";

type Props = Pick<
  NodeInspectorDrawerProps,
  "environmentId" | "pinnedTemplates" | "templates" | "onPinTemplate" | "onSetStepTemplate"
> & {
  readonly node: WorkflowStepNode;
  readonly onUpdate: (update: (current: WorkflowStepNode) => WorkflowStepNode) => void;
};

const agents = ["builder", "planner", "refiner", "reviewer", "verifier"] as const;
const templateIds: ReadonlyArray<ManagedPromptTemplateId> = [...agents, "steering-classifier"];
const drivers = new Map([
  ["claude", "claudeAgent"],
  ["codex", "codex"],
  ["gemini", "antigravity"],
  ["grok", "grok"],
]);
const providers = [...drivers.keys()];
// These built-in placeholders need workflow data beyond the standard step context.
const builtInInputs: Partial<Record<ManagedPromptTemplateId, readonly string[]>> = {
  planner: ["repoContext", "maxSteps"],
  reviewer: ["warningsReport", "diff"],
  verifier: ["platform", "targetRef", "appSchemes", "loginMode", "frozenCriteria"],
  "steering-classifier": ["kind", "changesSinceSeen", "content"],
};
const field =
  "w-full min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus-visible:border-info";
const caption = "block space-y-1 text-2xs font-medium text-muted-foreground";

function EnvironmentModels({
  environmentId,
  provider,
  model,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: string;
  readonly model: string;
  readonly onSelect: (slug: string) => void;
}) {
  const gt = useGT();
  const catalog = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const models = new Map<string, string>();
  for (const instance of catalog) {
    if (
      instance.driver !== drivers.get(provider) ||
      !instance.enabled ||
      !instance.installed ||
      instance.availability === "unavailable" ||
      instance.status === "error" ||
      instance.status === "disabled" ||
      instance.auth.status === "unauthenticated"
    )
      continue;
    for (const candidate of instance.models) {
      const id = candidate.slug.toLowerCase();
      const family = provider === "codex" ? "gpt-" : provider + "-";
      if (id.startsWith(family)) models.set(candidate.slug, candidate.name);
    }
  }
  if (models.size === 0)
    return (
      <p role="status" className="text-2xs text-muted-foreground">
        {gt`No matching models listed. Check the provider in Settings or enter a priced model ID.`}
      </p>
    );
  return (
    <label className={caption}>
      {gt`Environment suggestions`}
      <select
        className={field}
        aria-label={gt`Models on this environment`}
        data-testid="inspector-environment-models"
        value={models.has(model) ? model : ""}
        onChange={(event) => onSelect(event.target.value)}
      >
        <option disabled value="">{gt`Choose a suggested model`}</option>
        {Array.from(models, ([slug, label]) => (
          <option key={slug} value={slug}>
            {label === slug ? slug : `${label} · ${slug}`}
          </option>
        ))}
      </select>
    </label>
  );
}

export function StepAssignmentFields({
  environmentId,
  node,
  templates,
  pinnedTemplates,
  onPinTemplate,
  onSetStepTemplate,
  onUpdate,
}: Props) {
  const gt = useGT();
  const roleList = useId();
  const [roleDraft, setRoleDraft] = useState<string | null>(null);
  const ext = node.extensions;
  const malformed = ["providerFamily", "model", "prompt"].filter(
    (key) => ext?.[key] !== undefined && typeof ext[key] !== "string",
  );
  const provider = typeof ext?.providerFamily === "string" ? ext.providerFamily : "";
  const model = typeof ext?.model === "string" ? ext.model : "";
  const instructions = typeof ext?.prompt === "string" ? ext.prompt : "";
  const template = node.templateId;
  const version = template ? pinnedTemplates[template] : undefined;
  const records = templates.filter(
    (record) => record.templateId === template && record.version > 1,
  );
  const versions = [...new Set([1, ...records.map((record) => record.version)])].sort(
    (a, b) => b - a,
  );
  const selected = records.find((record) => record.version === version);
  const requiredInputs = selected
    ? [
        ...new Set(Array.from(selected.body.matchAll(/\{\{(\w+)\}\}/g), (match) => match[1]!)),
      ].filter(
        (name) =>
          ![
            "stepId",
            "requestId",
            "intentRevision",
            "input",
            "outputs",
            "task",
            "request",
            "pmRequest",
            "scopeSummary",
          ].includes(name),
      )
    : template && version === 1
      ? builtInInputs[template]
      : undefined;
  const patch = (changes: Partial<Record<"providerFamily" | "model" | "prompt", string>>) =>
    onUpdate((current) => {
      const extensions = { ...current.extensions };
      for (const [key, value] of Object.entries(changes)) {
        if (value.length > 0) extensions[key] = value;
        else delete extensions[key];
      }
      return { ...current, extensions: Object.keys(extensions).length ? extensions : undefined };
    });

  return (
    <section data-testid="inspector-kind-step" className="space-y-3 border-t border-border pt-3">
      <h3 className="font-semibold text-foreground">{gt`Agent assignment`}</h3>
      {malformed.length ? (
        <div role="alert" className="space-y-1 text-2xs text-warning">
          <p>
            {gt`These settings require text and block execution`} · {malformed.join(", ")}
          </p>
          <Button
            type="button"
            size="compact"
            variant="outline"
            onClick={() => patch(Object.fromEntries(malformed.map((key) => [key, ""])))}
          >
            {gt`Clear invalid settings`}
          </Button>
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        <label className={caption}>
          {gt`Agent role`}
          <Input
            nativeInput
            size="compact"
            data-testid="inspector-step-role-input"
            list={roleList}
            value={roleDraft ?? node.role ?? ""}
            onBlur={() => setRoleDraft(null)}
            placeholder={gt`builder (default)`}
            onChange={(event) => {
              setRoleDraft(event.target.value);
              const role = event.target.value.trim();
              onUpdate((current) => ({
                ...current,
                role: role ? TrimmedNonEmptyString.make(role) : undefined,
              }));
            }}
          />
          <datalist id={roleList}>
            {agents.map((agent) => (
              <option key={agent} value={agent} />
            ))}
          </datalist>
        </label>
        <label className={caption}>
          {gt`Provider`}
          <select
            data-testid="inspector-step-provider"
            className={field}
            value={provider}
            onChange={(event) => patch({ providerFamily: event.target.value, model: "" })}
          >
            <option value="">{gt`Server default`}</option>
            {provider && !providers.includes(provider) ? (
              <option value={provider}>{provider}</option>
            ) : null}
            {providers.map((name) => (
              <option value={name} key={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!node.role || !agents.some((role) => role === node.role) ? (
        <p role="status" className="text-2xs text-muted-foreground">
          {!node.role
            ? gt`A blank role receives builder instructions. Set builder explicitly to require a new commit.`
            : gt`Custom role. Only builder receives the default implementation and commit instructions.`}
        </p>
      ) : null}
      {provider && !drivers.has(provider) ? (
        <p
          role="alert"
          className="text-2xs text-warning"
        >{gt`Unsupported provider. Select a supported family or restore the server default.`}</p>
      ) : environmentId && provider ? (
        <EnvironmentModels
          environmentId={environmentId}
          provider={provider}
          model={model}
          onSelect={(value) => patch({ model: value })}
        />
      ) : null}
      <label className={caption}>
        {gt`Model ID`}
        <Input
          nativeInput
          size="compact"
          font="mono"
          data-testid="inspector-step-model"
          value={model}
          autoComplete="off"
          spellCheck={false}
          placeholder={provider ? gt`Enter a model ID for this provider` : gt`Server default`}
          onChange={(event) => patch({ model: event.target.value.trim() })}
        />
      </label>
      {model && !provider ? (
        <p
          role="status"
          className="text-2xs text-warning"
        >{gt`This ID will use the server’s default provider. Choose a provider first to pin a pair. Changing provider clears the ID.`}</p>
      ) : provider &&
        model &&
        !model.toLowerCase().startsWith(provider === "codex" ? "gpt-" : provider + "-") ? (
        <p
          role="alert"
          className="text-2xs text-warning"
        >{gt`This ID does not match the provider’s pricing family. Check the model before publishing.`}</p>
      ) : provider && !model ? (
        <p
          role="status"
          className="text-2xs text-warning"
        >{gt`Set a priced model ID. A provider different from the server default requires one.`}</p>
      ) : (
        <p className="text-2xs text-muted-foreground">
          {provider
            ? gt`Changing provider clears the ID. The server checks pricing at dispatch.`
            : gt`The server chooses the provider and model at dispatch.`}
        </p>
      )}
      <div className="border-t border-border pt-3">
        <h3 className="mb-2 font-semibold text-foreground">{gt`Instructions`}</h3>
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(5rem,auto)] gap-2">
          <label className={caption}>
            {gt`Prompt template`}
            <select
              data-testid="inspector-step-template-select"
              value={template ?? ""}
              className={field}
              onChange={(event) => {
                const id = event.target.value as ManagedPromptTemplateId | "";
                if (id) onSetStepTemplate(node.nodeId, id, pinnedTemplates[id] ?? 1);
                else onUpdate((current) => ({ ...current, templateId: undefined }));
              }}
            >
              <option value="">{gt`Custom only`}</option>
              {templateIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <label className={caption}>
            {gt`Version`}
            <select
              className={field}
              data-testid="inspector-step-version"
              disabled={!template}
              value={version ?? ""}
              onChange={(event) => {
                if (template) onPinTemplate(template, Number(event.target.value));
              }}
            >
              {!version ? (
                <option value="" disabled>
                  {gt`None`}
                </option>
              ) : null}
              {version && !versions.includes(version) ? (
                <option value={version}>v{version}</option>
              ) : null}
              {versions.map((n) => (
                <option value={n} key={n}>
                  v{n}
                </option>
              ))}
            </select>
          </label>
        </div>
        {template ? (
          <p className="mt-1.5 text-2xs text-muted-foreground">{gt`All steps using this template share the selected version.`}</p>
        ) : null}
        {template && !version ? (
          <p
            role="alert"
            className="mt-1 text-2xs text-warning"
          >{gt`Select a version to pin this template.`}</p>
        ) : null}
        {template && version && version > 1 && !selected ? (
          <p
            role="alert"
            className="mt-2 text-2xs text-warning"
          >{gt`Pinned version not listed. Refresh templates or choose a listed version. Execution requires the exact pin.`}</p>
        ) : null}
        {requiredInputs && requiredInputs.length > 0 ? (
          <p className="mt-2 text-2xs text-muted-foreground wrap-anywhere">
            {gt`Required at dispatch`} ·{" "}
            <code>
              {requiredInputs
                .map((key) =>
                  key === "frozenCriteria"
                    ? gt`input.acceptedCriteria or input.frozenCriteria`
                    : `input.${key}`,
                )
                .join(", ")}
            </code>
            <span className="mt-1 block">{gt`Supply these fields in the workflow input. Earlier outputs stay under outputs.`}</span>
          </p>
        ) : null}
        {template && (node.role ?? "builder") !== template && template !== "steering-classifier" ? (
          <p
            role="status"
            className="mt-2 text-2xs text-warning"
          >{gt`The selected role and template differ. Confirm the agent should follow these instructions.`}</p>
        ) : null}
        {selected ? (
          <details className="mt-2 rounded-md border border-border bg-muted/20 px-2 py-1.5">
            <summary className="cursor-pointer text-2xs font-medium">{gt`Preview pinned prompt`}</summary>
            <pre className="mt-2 max-h-48 overflow-auto text-2xs whitespace-pre-wrap wrap-anywhere">
              {selected.body}
            </pre>
          </details>
        ) : null}
      </div>
      <label className={caption}>
        {gt`Step instructions`}
        <Textarea
          size="sm"
          rows={4}
          data-testid="inspector-step-prompt"
          placeholder={gt`Describe the task, constraints and expected result.`}
          value={instructions}
          onChange={(event) => patch({ prompt: event.target.value })}
        />
      </label>
      {template && (selected || version === 1) ? (
        <p className="text-2xs text-muted-foreground">
          {(selected ? selected.body.includes("{{task}}") : template === "builder")
            ? gt`Instructions fill {{task}}. If blank, the agent uses input.task, then the description or label.`
            : gt`Instructions are appended after the template.`}
        </p>
      ) : null}
      <p className="text-2xs text-muted-foreground">{gt`The agent also receives the workflow input and earlier step outputs. Keep secrets out of saved instructions.`}</p>
    </section>
  );
}
