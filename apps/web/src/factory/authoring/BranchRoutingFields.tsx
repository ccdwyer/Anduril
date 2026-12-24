import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowNodeId,
  type WorkflowBranchNode,
  type WorkflowGraphEdge,
} from "@t3tools/contracts/factoryAuthoring";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useId, useState } from "react";
import { useGT } from "gt-react";

interface Props {
  readonly node: WorkflowBranchNode;
  readonly edges: ReadonlyArray<WorkflowGraphEdge>;
  readonly targets: ReadonlyArray<WorkflowNodeId>;
  readonly onUpdate: (update: (current: WorkflowBranchNode) => WorkflowBranchNode) => void;
}

const field =
  "w-full min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus-visible:border-info";
const caption = "block space-y-1 text-2xs font-medium text-muted-foreground";

export function BranchRoutingFields(props: Props) {
  return <BranchEditor key={props.node.nodeId} {...props} />;
}

function BranchEditor({ node, edges, targets, onUpdate }: Props) {
  const hint = useId();
  const targetHint = useId();
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const updateExpression = (raw: string) => {
    const value = raw.trim();
    if (value)
      onUpdate((current) => ({ ...current, conditionExpr: TrimmedNonEmptyString.make(value) }));
  };
  const choices = [
    { name: gt`Status`, expression: "input.status" },
    { name: gt`High priority`, expression: 'input.severity === "high"' },
    { name: gt`Approved`, expression: "input.approved === true" },
  ];
  const conditioned =
    edges.length === 1 && edges[0]?.condition === undefined && node.defaultEdgeTarget
      ? edges.map((edge) => ({ ...edge, condition: "true" }))
      : edges.filter((edge) => edge.condition !== undefined);
  const fallback =
    node.defaultEdgeTarget ?? edges.find((edge) => edge.condition === undefined)?.toNodeId;
  const validTarget = (id: WorkflowNodeId) => id !== node.nodeId && targets.includes(id);
  const brokenDefault = node.defaultEdgeTarget && !validTarget(node.defaultEdgeTarget);
  const unlabeled = edges.filter((edge) => edge.condition === undefined);
  const shadowed =
    unlabeled.length > 1 || (edges.length > 1 && node.defaultEdgeTarget && unlabeled.length > 0);
  // Mask complete literals so their contents cannot be mistaken for operators.
  const expression = (draft ?? node.conditionExpr).trim();
  const syntax = expression.replace(/"[^"]*"|'[^']*'/g, "_");
  const error = !expression
    ? gt`Enter a condition. Leaving this field empty restores the last expression.`
    : expression.length > 4096
      ? gt`Use at most 4096 characters per expression.`
      : /["']/.test(syntax)
        ? gt`Close the quoted value with a matching quote.`
        : /(?<![!=<>])=(?!=)/.test(syntax)
          ? gt`Use == or === to compare values.`
          : /[=!<>&|]$/.test(syntax)
            ? gt`Add a field or value after the operator.`
            : null;
  const booleanResult = !error && /[=!<>]|&&|\|\||^(true|false)$/.test(syntax);
  const seen = new Set<string>();
  const rows = conditioned.map((edge) => {
    const condition = edge.condition?.trim() ?? "";
    const duplicate = seen.has(condition);
    seen.add(condition);
    const mismatch = booleanResult && !/^(true|false)$|[=!<>&|]/.test(condition);
    const warning = !validTarget(edge.toNodeId)
      ? gt`Reconnect this route to an existing step.`
      : duplicate
        ? gt`An earlier route already matches this value. Change or remove this route before running.`
        : mismatch
          ? gt`This expression returns true or false. Change the route value to match.`
          : null;
    return { ...edge, warning };
  });
  return (
    <section data-testid="inspector-kind-branch" className="space-y-3 border-t border-border pt-3">
      <h3 className="font-semibold text-foreground">{gt`Branch routing`}</h3>
      <div className="flex flex-wrap gap-1">
        {choices.map(({ name, expression }) => (
          <Button
            type="button"
            key={expression}
            size="xs"
            variant={node.conditionExpr === expression ? "secondary" : "outline"}
            aria-pressed={node.conditionExpr === expression}
            onClick={() => updateExpression(expression)}
          >
            {name}
          </Button>
        ))}
      </div>
      <label className={caption}>
        {gt`Condition expression`}
        <Input
          size="compact"
          font="mono"
          aria-describedby={hint}
          aria-invalid={Boolean(error)}
          data-testid="inspector-branch-condition-input"
          value={draft ?? node.conditionExpr}
          onBlur={() => setDraft(null)}
          onChange={(event) => {
            setDraft(event.target.value);
            updateExpression(event.target.value);
          }}
          spellCheck={false}
        />
      </label>
      <div id={hint} role="status" className="space-y-1 text-2xs text-muted-foreground">
        {error ? (
          <p className="text-warning-foreground">{error}</p>
        ) : (
          <p>{gt`Missing fields stop routing, even with a default. In a dry run, supply input fields directly and step results under outputs.`}</p>
        )}
        <details>
          <summary className="cursor-pointer">{gt`Sample input example`}</summary>
          <code className="block select-all wrap-anywhere">
            {'{"status":"success","outputs":{"review":{"status":"success"}}}'}
          </code>
        </details>
      </div>
      <div className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2">
        <div className="text-2xs font-medium">{gt`First matching route wins`}</div>
        {conditioned.length ? (
          rows.map((edge) => (
            <div key={edge.edgeId} className="text-2xs">
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 wrap-anywhere">{edge.condition}</code>
                <span aria-hidden="true">→</span>
                <span className="sr-only">{gt`goes to`}</span>
                <code className="min-w-0 flex-1 text-right wrap-anywhere">{edge.toNodeId}</code>
              </div>
              {edge.warning ? <p className="text-warning-foreground">{edge.warning}</p> : null}
            </div>
          ))
        ) : (
          <p className="text-2xs text-muted-foreground">{gt`Connect a branch output on the canvas to add a conditional route.`}</p>
        )}
        <div
          data-testid="branch-fallback"
          className="flex justify-between gap-2 border-t border-border pt-1.5 text-2xs"
        >
          <span>{gt`Otherwise`}</span>
          <span className="min-w-0 text-right font-mono wrap-anywhere">
            {fallback && validTarget(fallback) ? fallback : gt`Stops`}
          </span>
        </div>
      </div>
      <label className={caption}>
        {gt`Default target`}
        <select
          data-testid="inspector-branch-default"
          className={field}
          aria-invalid={Boolean(brokenDefault)}
          aria-describedby={targetHint}
          value={node.defaultEdgeTarget ?? ""}
          onChange={(event) => {
            const target = event.target.value;
            onUpdate((current) => ({
              ...current,
              defaultEdgeTarget: target ? WorkflowNodeId.make(target) : undefined,
            }));
          }}
        >
          <option value="">
            {unlabeled.length ? gt`Use unconditional route` : gt`Stop if unmatched`}
          </option>
          {brokenDefault ? (
            <option value={node.defaultEdgeTarget} disabled>
              {node.defaultEdgeTarget}
            </option>
          ) : null}
          {targets
            .filter((id) => id !== node.nodeId)
            .map((id) => (
              <option value={id} key={id}>
                {id}
              </option>
            ))}
        </select>
      </label>
      <div id={targetHint} role="status" className="text-2xs text-warning-foreground">
        {brokenDefault ? (
          <p>{gt`The default target is missing or points back here. Choose another step or clear the default.`}</p>
        ) : !fallback ? (
          <p>{gt`An unmatched result stops this branch. Select a default to continue.`}</p>
        ) : null}
        {shadowed ? (
          <p>{gt`An unconditional route is hidden. Keep one fallback and label the other routes.`}</p>
        ) : null}
        {edges.length === 1 && unlabeled.length === 1 && !node.defaultEdgeTarget ? (
          <p>{gt`All results go to the same step. Select a default to use this route only for true.`}</p>
        ) : null}
      </div>
    </section>
  );
}
