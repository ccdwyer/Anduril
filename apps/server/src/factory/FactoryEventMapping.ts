import {
  FactoryEventKind,
  FactoryEventPayload,
  type FactoryWaitClass,
} from "@t3tools/contracts/factory";
import type {
  OrchestrationV2StoredEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { FACTORY_WAIT_THRESHOLDS } from "@t3tools/shared/factoryActivity";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

/**
 * B1-2: upstream orchestration events → factory operations. Pure, so fixtures can check that
 * every event lands on the right step and attempt. Content never crosses: labels are short
 * sanitized summaries, and an unmapped event keeps only its type and size.
 */

const turn = {
  op: Schema.Literal("turn"),
  threadId: Schema.String,
  attemptId: Schema.String,
  nativeTurnRef: Schema.String,
  label: Schema.String,
  observedAt: Schema.Number,
};

// Upstream events expire. Quarantine retains only the same sanitized operations
// that would have reached the coordinator, never the original command or payload.
const storedOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("place_thread"),
    threadId: Schema.String,
    requestThreadId: Schema.String,
    workflowRunId: Schema.NullOr(Schema.String),
    parentThreadId: Schema.NullOr(Schema.String),
    label: Schema.String,
    projectId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    op: Schema.Literal("attempt"),
    threadId: Schema.String,
    attemptId: Schema.String,
    runId: Schema.String,
    phase: Schema.Literals(["queued", "running", "ended"]),
  }),
  Schema.Struct({
    op: Schema.Literal("session_attached"),
    threadId: Schema.String,
    sessionId: Schema.String,
  }),
  Schema.Struct({ ...turn, phase: Schema.Literal("started") }),
  Schema.Struct({
    ...turn,
    phase: Schema.Literal("ended"),
    reason: Schema.Literals(["completed", "failed", "interrupted"]),
  }),
  Schema.Struct({
    op: Schema.Literal("event"),
    threadId: Schema.String,
    nativeTurnRef: Schema.NullOr(Schema.String),
    itemKey: Schema.NullOr(Schema.Struct({ itemId: Schema.String, status: Schema.String })),
    kind: FactoryEventKind,
    label: Schema.String,
    payload: FactoryEventPayload,
    observedAt: Schema.Number,
  }),
]);
const storedOps = Schema.fromJsonString(Schema.NonEmptyArray(storedOp));
export const encodeIngestBacklog = Schema.encodeEffect(storedOps, { onExcessProperty: "error" });
export const decodeIngestBacklog = Schema.decodeUnknownEffect(storedOps, {
  onExcessProperty: "error",
});

export type FactoryMapOp = typeof storedOp.Type & { readonly command?: string };

const MAX_LABEL = 160;

/** Upstream events that carry no work progress: thread metadata, UI state, mirrors of items. */
const NOT_ACTIVITY = new Set<string>([
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.pinned",
  "thread.auto-settle-set",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.active-reordered",
  "thread.tags-updated",
  "thread.tool-overrides-updated",
  "thread.visited",
  "thread.marked-unread",
  "thread.pull-request-synced",
  "thread.issue-synced",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "thread.guest-share-updated",
  "thread.pull-request-link-updated",
  "thread.visit-recorded",
  "run.created",
  "run.updated",
  "run.background-work-cancelled",
  "run.output-submitted",
  "node.updated",
  "subagent.updated",
  "provider-session.updated",
  "provider-session.detached",
  "provider-thread.updated",
  "message.updated",
  "plan.updated",
  "checkpoint-scope.created",
  "checkpoint.rollback-requested",
  "context-handoff.updated",
  "context-transfer.created",
  "context-transfer.updated",
]);

const truncate = (text: string) =>
  text.length <= MAX_LABEL ? text : `${text.slice(0, MAX_LABEL - 1)}…`;

const PACKAGE_MANAGER = [
  "add",
  "build",
  "ci",
  "dev",
  "exec",
  "i",
  "install",
  "lint",
  "run",
  "start",
  "test",
  "typecheck",
  "run build",
  "run check",
  "run dev",
  "run fmt",
  "run format",
  "run lint",
  "run start",
  "run test",
  "run typecheck",
];

/**
 * Programs whose name is shown, with the exact command prefixes that may follow it. Any other
 * program is just "command"; a program with no prefixes shows only its name.
 */
const COMMAND_PREFIXES: Readonly<Record<string, ReadonlyArray<string>>> = {
  bun: PACKAGE_MANAGER,
  npm: PACKAGE_MANAGER,
  pnpm: PACKAGE_MANAGER,
  yarn: PACKAGE_MANAGER,
  vp: ["build", "check", "fmt", "install", "lint", "test", "test run", "run check:changed"],
  git: [
    "add",
    "checkout",
    "clone",
    "commit",
    "diff",
    "fetch",
    "log",
    "merge",
    "pull",
    "push",
    "rebase",
    "status",
  ],
  cargo: ["build", "check", "fetch", "fmt", "run", "test"],
  go: ["build", "fmt", "run", "test"],
  swift: ["build", "test"],
  expo: ["prebuild", "run", "start"],
  playwright: ["test"],
  pod: ["install"],
  bundle: ["install"],
  pip: ["install"],
  ...Object.fromEntries(
    [
      "cat cmake cp curl deno docker echo eslint find gradle gradlew grep jest ls make mkdir mv",
      "node npx oxlint prettier pytest python python3 rg rm ruff sed swiftlint tsc uv vite",
      "vitest xcodebuild",
    ]
      .join(" ")
      .split(" ")
      .map((program) => [program, []]),
  ),
};

// Codex runs each command as `/bin/zsh -lc '<command>'`; the label names the command inside.
// Spaces and tabs only: a newline would end the shell's command line.
const SHELL_PREFIX = /^[ \t]*(?:\S*\/)?(?:ba|z|da)?sh[ \t]+-l?c[ \t]+(["'])/;
// Inside double quotes a backslash escapes the next character; single quotes have no escapes.
const DOUBLE_QUOTED = /^(?:[^"\\]|\\[^])*"/;
function unwrapShell(input: string): string {
  const prefix = SHELL_PREFIX.exec(input);
  if (prefix === null) return input;
  const body = input.slice(prefix[0].length);
  const close =
    prefix[1] === "'" ? body.indexOf("'") : (DOUBLE_QUOTED.exec(body)?.[0].length ?? 0) - 1;
  // Only a quoted operand with nothing after its closing quote is unwrapped.
  if (close === -1 || body.slice(close + 1).trim() !== "") return input;
  return body.slice(0, close);
}

/**
 * A command reduced to a known program and the longest allowlisted prefix of its leading words,
 * stopping at the first flag. Arguments, paths and values never reach a label.
 */
export function sanitizeCommand(input: string): string {
  const firstLine = unwrapShell(input).split("\n", 1)[0] ?? "";
  const [program = "", ...rest] = firstLine.trim().split(/\s+/);
  const name = program.replace(/^.*\//, "");
  const prefixes = Object.hasOwn(COMMAND_PREFIXES, name) ? COMMAND_PREFIXES[name] : undefined;
  if (prefixes === undefined) return "command";
  const flag = rest.findIndex((word) => word.startsWith("-"));
  const leading = (flag === -1 ? rest : rest.slice(0, flag)).join(" ");
  const prefix = prefixes
    .filter((candidate) => leading === candidate || leading.startsWith(`${candidate} `))
    .reduce((longest, candidate) => (candidate.length > longest.length ? candidate : longest), "");
  return prefix === "" ? name : `${name} ${prefix}`;
}

// Classify the executable and its leading operation only. Quoted messages, file paths and
// later commands in a shell chain cannot establish what the runner is currently waiting on.
export function classifyCommand(input: string): FactoryWaitClass {
  const first =
    unwrapShell(input)
      .trimStart()
      .split(/[;&|\n]/, 1)[0] ?? "";
  const [program = "", ...args] = first.split(/\s+/);
  const name = program.replace(/^.*\//, "");
  const operation = args[0];
  if (name === "xcodebuild") return args.includes("test") ? "test_run" : "build_link";
  if (["npm", "pnpm", "yarn", "bun", "vp", "npx"].includes(name)) {
    if (["i", "install", "ci", "add"].includes(operation ?? "") && name !== "npx")
      return "dependency_install";
    if (operation === "run" || operation === "exec") args.shift();
    if (
      ["test", "vitest", "jest", "mocha"].includes(args[0] ?? "") ||
      (args[0] === "playwright" && args[1] === "test")
    )
      return "test_run";
    if (["lint", "eslint", "oxlint", "check", "fmt"].includes(args[0] ?? "")) return "lint";
    if (args[0] === "build" || (args[0] === "vite" && args[1] === "build")) return "build_link";
    return "tool";
  }
  if (
    (["pod", "bundle", "pip"].includes(name) && operation === "install") ||
    (name === "cargo" && operation === "fetch")
  )
    return "dependency_install";
  if (
    ["vitest", "jest", "pytest", "mocha"].includes(name) ||
    (["playwright", "cargo", "go", "swift"].includes(name) && operation === "test")
  )
    return "test_run";
  if (
    ["eslint", "oxlint", "biome", "swiftlint", "ktlint", "ruff"].includes(name) ||
    (name === "prettier" && operation === "--check")
  )
    return "lint";
  if (
    ["gradle", "gradlew", "tsc", "make", "cmake"].includes(name) ||
    (["vite", "next", "cargo", "swift", "go"].includes(name) && operation === "build") ||
    (name === "expo" && (operation === "run" || operation === "prebuild"))
  )
    return "build_link";
  return "tool";
}

const WAIT_UNBLOCKER: Readonly<Record<FactoryWaitClass, string>> = {
  build_link: "the build",
  test_run: "tests",
  lint: "lint",
  dependency_install: "dependency install",
  tool: "a tool",
  approval: "you",
  user_input: "you",
  scheduler_slot: "a worker slot",
  path_overlap: "another request changing the same files",
  unclassified: "unknown work",
};

const waitOpened = (waitId: string, waitClass: FactoryWaitClass): FactoryEventPayload => ({
  type: "wait_opened",
  waitId: waitId as never,
  waitClass,
  unblocker: WAIT_UNBLOCKER[waitClass],
  warnMs: FACTORY_WAIT_THRESHOLDS[waitClass].warnMs,
  deadlineMs: FACTORY_WAIT_THRESHOLDS[waitClass].deadlineMs,
});

const ms = (value: DateTime.Utc) => DateTime.toEpochMillis(value);

const ACTIVE = new Set(["pending", "running", "waiting"]);
const FAILED = new Set(["failed", "interrupted"]);
const DONE = new Set(["completed", "failed", "cancelled", "interrupted"]);

function closedOutcome(status: string): "completed" | "failed" | "cancelled" {
  if (status === "completed") return "completed";
  if (FAILED.has(status)) return "failed";
  return "cancelled";
}

function turnItemOps(item: OrchestrationV2TurnItem, observedAt: number): FactoryMapOp[] {
  const base = {
    op: "event" as const,
    threadId: item.threadId,
    nativeTurnRef: item.providerTurnId,
    itemKey: { itemId: item.id, status: item.status },
    observedAt,
  };
  const waitId = `item:${item.id}`;
  const action = (label: string): FactoryMapOp => ({
    ...base,
    kind: "action",
    label: truncate(label),
    payload: { type: "action", itemKind: item.type },
  });
  const toolWait = (
    label: string,
    waitClass: FactoryWaitClass,
    status: string = item.status,
    signature?: string,
    command?: string,
  ) => {
    const keyed = command === undefined ? {} : { command };
    if (ACTIVE.has(status)) {
      return [
        {
          ...base,
          ...keyed,
          kind: "wait_opened" as const,
          label,
          payload: waitOpened(waitId, waitClass),
        },
      ];
    }
    if (!DONE.has(status)) return [];
    const outcome = closedOutcome(status);
    return [
      {
        ...base,
        ...keyed,
        kind: "wait_closed" as const,
        label,
        payload: {
          type: "wait_closed" as const,
          waitId: waitId as never,
          outcome,
          ...(outcome === "failed" && signature !== undefined
            ? { failureSignature: signature }
            : {}),
        },
      },
      action(outcome === "completed" ? `Ran ${label}` : `${label} ${outcome}`),
    ];
  };
  switch (item.type) {
    case "command_execution": {
      const label = sanitizeCommand(item.input);
      const waitClass = classifyCommand(item.input);
      // A command that completes with a failing exit is a failure for the streak (D5).
      const failed =
        item.outputIndicatesFailure === true ||
        (item.exitCode !== undefined && item.exitCode !== 0);
      const status = item.status === "completed" && failed ? "failed" : item.status;
      return toolWait(
        label,
        waitClass,
        status,
        `${waitClass}:${label} exit ${item.exitCode ?? "?"}`,
        unwrapShell(item.input).trim(),
      );
    }
    case "dynamic_tool":
      return toolWait("tool", "tool");
    case "web_search":
      return toolWait("web search", "tool");
    case "file_search":
      return toolWait("file search", "tool");
    case "file_change":
      return item.status === "completed" ? [action("Edited a file")] : [];
    case "assistant_message":
      return item.status === "completed" ? [action("Replied")] : [];
    case "reasoning":
      return item.status === "completed" ? [action("Reasoned")] : [];
    case "checkpoint":
      return item.status === "completed" ? [action("Checkpoint saved")] : [];
    case "subagent":
    case "thread_created":
      return item.status === "completed"
        ? [action(`Started ${item.type === "subagent" ? "a subagent" : "a thread"}`)]
        : [];
    default:
      // Plans, todos, notices, compaction and request mirrors: no work progress of their own.
      return [];
  }
}

export function mapUpstreamEvent(stored: OrchestrationV2StoredEvent): FactoryMapOp[] {
  const event = stored.event;
  const threadId = event.threadId;
  const observedAt = ms(event.occurredAt);
  switch (event.type) {
    case "thread.created":
    case "thread.metadata-updated": {
      const thread = event.payload;
      const lineage = thread.lineage;
      const subagent = lineage.relationshipToParent === "subagent";
      // A workflow step starts as its own root with no parent; its run is the request.
      const workflowRunId =
        lineage.workflowStep === true ? (thread.workflowRun?.runId ?? null) : null;
      const projectId =
        typeof thread.projectId === "string" && thread.projectId.trim().length > 0
          ? thread.projectId.trim()
          : undefined;
      return [
        {
          op: "place_thread",
          threadId: thread.id,
          requestThreadId: subagent ? lineage.rootThreadId : thread.id,
          workflowRunId,
          parentThreadId: subagent ? lineage.parentThreadId : null,
          label: truncate(thread.title || "Thread"),
          ...(projectId !== undefined ? { projectId } : {}),
        },
      ];
    }
    case "run-attempt.created":
    case "run-attempt.updated":
      return [
        {
          op: "attempt",
          threadId,
          attemptId: event.payload.id,
          runId: event.payload.runId,
          phase:
            event.payload.status === "pending"
              ? "queued"
              : event.payload.status === "running"
                ? "running"
                : "ended",
        },
      ];
    case "provider-session.attached":
      return [{ op: "session_attached", threadId, sessionId: event.payload.id }];
    case "provider-turn.updated": {
      const turn = event.payload;
      // A turn outside any run attempt has no factory attempt to fence it.
      if (turn.runAttemptId === null) return [];
      if (turn.status === "running") {
        return [
          {
            op: "turn",
            threadId,
            attemptId: turn.runAttemptId,
            nativeTurnRef: turn.id,
            phase: "started",
            label: "Turn started",
            // Upstream's own times, so a catch-up replay keeps when the turn really ran.
            observedAt: turn.startedAt === null ? observedAt : ms(turn.startedAt),
          },
        ];
      }
      if (turn.status === "pending") return [];
      return [
        {
          op: "turn",
          threadId,
          attemptId: turn.runAttemptId,
          nativeTurnRef: turn.id,
          phase: "ended",
          reason: turn.status === "cancelled" ? "interrupted" : turn.status,
          label: turn.status === "completed" ? "Turn finished" : `Turn ${turn.status}`,
          observedAt: turn.completedAt === null ? observedAt : ms(turn.completedAt),
        },
      ];
    }
    case "turn-item.updated":
      return turnItemOps(event.payload, ms(event.payload.updatedAt));
    case "runtime-request.updated": {
      const request = event.payload;
      const waitClass: FactoryWaitClass = request.kind === "user_input" ? "user_input" : "approval";
      const label = waitClass === "approval" ? "Approval requested" : "Question for you";
      const base = {
        op: "event" as const,
        threadId,
        nativeTurnRef: request.providerTurnId,
        itemKey: { itemId: `request:${request.id}`, status: request.status },
        observedAt,
        label,
      };
      return request.status === "pending"
        ? [
            {
              ...base,
              kind: "wait_opened",
              payload: waitOpened(`request:${request.id}`, waitClass),
            },
          ]
        : [
            {
              ...base,
              kind: "wait_closed",
              payload: {
                type: "wait_closed",
                waitId: `request:${request.id}` as never,
                outcome: request.status === "resolved" ? "completed" : "cancelled",
              },
            },
          ];
    }
    case "checkpoint.captured":
      return [];
    default: {
      if (NOT_ACTIVITY.has(event.type)) return [];
      return [
        {
          op: "event",
          threadId,
          nativeTurnRef: null,
          itemKey: null,
          kind: "unknown",
          label: "Unmapped upstream event",
          payload: {
            type: "unknown",
            upstreamType: truncate(event.type),
            droppedBytes: new TextEncoder().encode(JSON.stringify(event.payload ?? null))
              .byteLength,
          },
          observedAt,
        },
      ];
    }
  }
}
