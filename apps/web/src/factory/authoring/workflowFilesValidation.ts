import { WorkflowDefinitionV1 } from "@t3tools/contracts/factoryAuthoring";
import * as Schema from "effect/Schema";
import { visit } from "jsonc-parser";

const decode = Schema.decodeUnknownSync(WorkflowDefinitionV1, { onExcessProperty: "error" });
const decodeSample = Schema.decodeUnknownSync(Schema.Json);
const WorkflowFileReason = Schema.Literals([
  "duplicate",
  "complexity",
  "metadata",
  "encoding",
  "format",
  "size",
]);
export class WorkflowFileError extends Schema.TaggedError<WorkflowFileError>()(
  "WorkflowFileError",
  {
    reason: WorkflowFileReason,
  },
) {
  override get message() {
    return this.reason;
  }
}

// Match the validator's nesting and node limits before recursing through Schema.Json.
// YAML aliases can form cycles or expand a small document into a large graph.
function checkMetadata(value: unknown) {
  const seen = new WeakSet<object>();
  let remaining = 100_000;
  let characters = 1024 * 1024;
  function check(entry: unknown, depth: number) {
    if (typeof entry === "string") characters -= entry.length;
    if (characters < 0 || --remaining < 0 || depth > 128)
      throw new WorkflowFileError({ reason: "complexity" });
    if (
      typeof entry === "number" &&
      (!Number.isFinite(entry) || (Number.isInteger(entry) && !Number.isSafeInteger(entry)))
    ) {
      throw new WorkflowFileError({ reason: "metadata" });
    }
    if (typeof entry !== "object" || entry === null) return;
    if (seen.has(entry)) throw new WorkflowFileError({ reason: "complexity" });
    seen.add(entry);
    if (Object.hasOwn(entry, "__proto__")) throw new WorkflowFileError({ reason: "metadata" });
    for (const child of Object.values(entry)) check(child, depth + 1);
  }
  check(value, 0);
}

export function decodeWorkflowData(value: unknown) {
  if (
    value &&
    typeof value === "object" &&
    "nodes" in value &&
    Array.isArray(value.nodes) &&
    value.nodes.length > 128
  )
    throw new WorkflowFileError({ reason: "complexity" });
  checkMetadata(value);
  return decode(value);
}

function parseJson(text: string) {
  const value: unknown = JSON.parse(text);
  const keys: Set<string>[] = [];
  let depth = 0;
  const enter = () => {
    if (++depth > 128) throw new WorkflowFileError({ reason: "complexity" });
  };
  const leave = () => {
    depth--;
  };
  visit(text, {
    onObjectBegin: () => {
      enter();
      keys.push(new Set());
    },
    onObjectProperty: (key) => {
      const current = keys[keys.length - 1]!;
      if (current.has(key)) throw new WorkflowFileError({ reason: "duplicate" });
      current.add(key);
    },
    onObjectEnd: () => {
      leave();
      keys.pop();
    },
    onArrayBegin: enter,
    onArrayEnd: leave,
  });
  return value;
}

export function decodeJsonWorkflow(text: string) {
  return decodeWorkflowData(parseJson(text));
}

export function decodeDryRunInput(text: string) {
  const value = parseJson(text);
  checkMetadata(value);
  return decodeSample(value);
}
