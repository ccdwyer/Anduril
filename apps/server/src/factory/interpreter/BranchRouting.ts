import type {
  WorkflowBranchNode,
  WorkflowGraphEdge,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type * as Schema from "effect/Schema";

interface Scope {
  readonly input: Schema.Json;
  readonly outputs: Readonly<Record<string, Schema.Json>>;
}

type Scalar = string | number | boolean | null;
type Result = { value: Scalar } | { error: string };
interface Clause {
  left: string;
  operator?: string;
  right?: string;
  negations: number;
}

// Keep quoted operators inside literals. Parse the entire expression before short-circuiting.
function parse(expr: string): Clause[][] | string {
  if (expr.length > 4096) return "Use at most 4096 characters per expression.";
  const token =
    /\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*|-?\d+(?:\.\d+)?|===?|!==?|>=?|<=?|!|&&|\|\|)/y;
  const tokens: string[] = [];
  const source = expr.trim();
  while (token.lastIndex < source.length) {
    const offset = token.lastIndex;
    const match = token.exec(source);
    if (!match)
      return `Unsupported syntax at character ${offset + 1}. Use a field, literal or comparison.`;
    tokens.push(match[0].trim());
  }
  const groups: Clause[][] = [[]];
  let i = 0;
  const atom = () => {
    const raw = tokens[i++];
    if (!raw || /^[!<>=&|]/.test(raw) || (/^[-\d]/.test(raw) && !Number.isFinite(Number(raw))))
      return undefined;
    return raw;
  };
  for (;;) {
    const start = i;
    while (tokens[i] === "!") i++;
    const negations = i - start;
    const left = atom();
    if (!left) return "Expected a field or literal.";
    const clause: Clause = { left, negations };
    const operator = tokens[i];
    if (operator && /^(?:===?|!==?|>=?|<=?)$/.test(operator)) {
      clause.operator = operator;
      i++;
      const right = atom();
      if (!right) return "Add a field or literal after the comparison operator.";
      clause.right = right;
    }
    groups[groups.length - 1]!.push(clause);
    if (i === tokens.length) return groups;
    const separator = tokens[i++];
    if (separator === "||") groups.push([]);
    else if (separator !== "&&") return "Separate comparisons with && or ||.";
  }
}

export function validateBranchExpressionSyntax(expr: string) {
  const parsed = parse(expr);
  return typeof parsed === "string" ? parsed : null;
}

function resolve(raw: string, scope: Scope): Result {
  if (raw === "true" || raw === "false") return { value: raw === "true" };
  if (raw === "null") return { value: null };
  if (/^["']/.test(raw)) return { value: raw.slice(1, -1) };
  if (/^[-\d]/.test(raw)) return { value: Number(raw) };
  const parts = raw.split(".");
  const output = parts[0] === "outputs" || parts[0] === "steps";
  let current: unknown = output ? scope.outputs : scope.input;
  for (const key of parts.slice(output || parts[0] === "input" ? 1 : 0)) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key))
      return { error: `Missing ${raw}. Supply the field before routing.` };
    current = (current as Record<string, unknown>)[key];
  }
  if (
    current === null ||
    typeof current === "string" ||
    typeof current === "boolean" ||
    typeof current === "number"
  )
    return { value: current };
  return { error: `Choose a scalar field under ${raw}.` };
}

function evaluate(expr: string, scope: Scope): Result {
  const groups = parse(expr);
  if (typeof groups === "string") return { error: groups };
  for (const group of groups) {
    let value: Scalar = false;
    for (const clause of group) {
      const left = resolve(clause.left, scope);
      if ("error" in left) return left;
      value = left.value;
      if (clause.right !== undefined) {
        const right = resolve(clause.right, scope);
        if ("error" in right) return right;
        const a = left.value;
        const b = right.value;
        switch (clause.operator) {
          case "===":
          case "==":
            value = a === b;
            break;
          case "!==":
          case "!=":
            value = a !== b;
            break;
          default:
            if (typeof a !== "number" || typeof b !== "number")
              return { error: "Use numeric fields for ordered comparisons." };
            value =
              clause.operator === ">"
                ? a > b
                : clause.operator === "<"
                  ? a < b
                  : clause.operator === ">="
                    ? a >= b
                    : a <= b;
        }
      }
      if (clause.negations) value = clause.negations % 2 ? !value : Boolean(value);
      if (groups.length === 1 && group.length === 1) return { value };
      if (!value) break;
    }
    if (value) return { value: true };
  }
  return { value: false };
}

export function evaluateBranchExpression(expr: string, scope: Scope) {
  const result = evaluate(expr, scope);
  return "error" in result ? undefined : result.value;
}

const isPredicate = (condition: string) => /[=!<>&|]/.test(condition);

export function routeIssues(node: WorkflowBranchNode, edges: readonly WorkflowGraphEdge[]) {
  const issues: { edgeId: string; message: string }[] = [];
  const seen = new Set<string | undefined>();
  for (const edge of edges) {
    const condition = edge.condition?.trim();
    if (seen.has(condition)) {
      issues.push({
        edgeId: edge.edgeId,
        message: "Duplicate route. Remove it or choose a unique condition.",
      });
    } else if (condition === undefined && node.defaultEdgeTarget && edges.length > 1) {
      issues.push({
        edgeId: edge.edgeId,
        message:
          "The explicit default hides this unconditional route. Label it or clear the default.",
      });
    } else if (condition !== undefined && isPredicate(condition)) {
      const error = validateBranchExpressionSyntax(condition);
      if (error) issues.push({ edgeId: edge.edgeId, message: error });
    }
    seen.add(condition);
  }
  return issues;
}

export function resolveBranch(
  node: WorkflowBranchNode,
  edges: readonly WorkflowGraphEdge[],
  scope: Scope,
): { target: WorkflowNodeId; via: string } | { error: string } {
  const result = evaluate(node.conditionExpr, scope);
  if ("error" in result) return result;
  const issue = routeIssues(node, edges)[0];
  if (issue) return { error: `Route ${issue.edgeId}: ${issue.message}` };
  for (const edge of edges) {
    const condition = edge.condition?.trim();
    if (condition === undefined) continue;
    if (isPredicate(condition)) {
      const predicate = evaluate(condition, scope);
      if ("error" in predicate) return predicate;
      if (!predicate.value) continue;
    } else if (condition !== String(result.value)) continue;
    return { target: edge.toNodeId, via: edge.edgeId };
  }
  const unconditional = edges.find((edge) => edge.condition === undefined);
  if (unconditional && (!node.defaultEdgeTarget || (edges.length === 1 && result.value === true)))
    return { target: unconditional.toNodeId, via: unconditional.edgeId };
  if (node.defaultEdgeTarget) return { target: node.defaultEdgeTarget, via: "default" };
  return { error: "No matching route. Add a matching condition or a default target." };
}

export function selectBranchTarget(
  node: WorkflowBranchNode,
  edges: readonly WorkflowGraphEdge[],
  scope: Scope,
) {
  const result = resolveBranch(node, edges, scope);
  return "target" in result ? result.target : null;
}
