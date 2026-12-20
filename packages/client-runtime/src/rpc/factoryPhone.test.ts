import * as C from "@t3tools/contracts";
import { inboxRows } from "@t3tools/shared/factoryInbox";
import { needsUpdate, personalWait } from "@t3tools/shared/factoryInboxCount";
import * as Schema from "effect/Schema";
import { Rpc } from "effect/rpc";
import type { AST } from "effect/SchemaAST";
import { expect, it } from "vite-plus/test";
import { phoneGroup } from "./factoryPhone.ts";
import { WsRpcClientGroup } from "./clientGroup.ts";

// Populate optional branches too. Each string enum is changed separately in an otherwise
// decodable reply. A newly added literal field joins the compatibility test automatically.
type Path = string[];
function fixture(ast: AST, paths: Path[] = [], path: Path = []): unknown {
  const child = (node: AST, key: string) => fixture(node, paths, [...path, key]);
  switch (ast._tag) {
    case "Union":
      return fixture(
        ast.types.find((t) => t._tag === "Literal" && typeof t.literal === "string") ??
          ast.types.filter((t) => t._tag !== "Null" && t._tag !== "Undefined").at(-1)!,
        paths,
        path,
      );
    case "Literal":
      if (typeof ast.literal === "string") paths.push(path);
      return ast.literal;
    case "String":
      return path.at(-1)?.endsWith("Sha256") ? "a".repeat(64) : "a";
    case "Number":
      return 1;
    case "Boolean":
      return true;
    case "Arrays": {
      const values = ast.elements.map((element, index) => child(element, String(index)));
      if (ast.rest[0]) values.push(child(ast.rest[0], "[]"));
      return values;
    }
    case "Objects":
      return Object.fromEntries([
        ...ast.propertySignatures.map((p) => [p.name, child(p.type, String(p.name))]),
        ...ast.indexSignatures.map((p) => ["owner", child(p.type, "owner")]),
      ]);
    default:
      return null;
  }
}

function decode(group: typeof WsRpcClientGroup | typeof phoneGroup, tag: string) {
  const schema = Rpc.exitSchema(group.requests.get(tag)!) as Schema.Decoder<{
    readonly value: unknown;
  }>;
  const decodeExit = Schema.decodeUnknownSync(Schema.toCodecJson(schema));
  return (value: unknown) => decodeExit({ _tag: "Success", value }).value;
}
function replace(value: unknown, [key, ...rest]: Path): unknown {
  if (key === undefined) return "future";
  if (Array.isArray(value)) {
    const copy = [...value];
    // Only a repeatable element can keep an unchanged neighbor in the same array.
    const index = key === "[]" ? copy.length - 1 : Number(key);
    if (key === "[]") copy.push(value[index]);
    copy[index] = replace(value[index], rest);
    return copy;
  }
  const fields = value as Record<string, unknown>;
  return { ...fields, [key]: replace(fields[key], rest) };
}

const tags = [
  ...Object.values(C.FACTORY_DECISION_WS_METHODS),
  ...Object.values(C.FACTORY_MOBILE_DELIVERY_WS_METHODS),
  C.FACTORY_ROLES_WS_METHODS.whoami,
  C.FACTORY_ROLES_WS_METHODS.listProjectMembers,
  C.FACTORY_INTAKE_WS_METHODS.listWorkItems,
  C.FACTORY_INTAKE_WS_METHODS.submitManualPush,
  C.FACTORY_EXECUTION_WS_METHODS.getCorrelation,
  C.FACTORY_EXECUTION_WS_METHODS.getCandidateManifest,
  C.FACTORY_EVIDENCE_WS_METHODS.listArtifacts,
  C.FACTORY_EVIDENCE_WS_METHODS.getRunReport,
  C.FACTORY_PREVIEW_WS_METHODS.listByRequest,
  C.FACTORY_IDEATION_WS_METHODS.getSession,
  C.FACTORY_IDEATION_WS_METHODS.submitAnswers,
  C.FACTORY_IDEATION_WS_METHODS.acceptVersion,
];
it.each(tags)(
  "isolates future literals in %s without changing requests or the strict decoder",
  (tag) => {
    const rpc = C.WsRpcGroup.requests.get(tag)!;
    const strict = decode(WsRpcClientGroup, tag);
    const phone = decode(phoneGroup, tag);
    expect(phoneGroup.requests.get(tag)?.payloadSchema).toBe(rpc.payloadSchema);
    const paths: Path[] = [];
    const wire = fixture(rpc.successSchema.ast, paths);
    const baseline = strict(wire) as Record<string, unknown>;
    if (tag === C.FACTORY_EXECUTION_WS_METHODS.getCorrelation)
      Object.assign(baseline.correlation as object, { status: "running" });
    if (tag === C.FACTORY_EXECUTION_WS_METHODS.getCandidateManifest) {
      Object.assign(baseline.manifest as object, { status: "committed" });
      Object.assign(baseline.verification as object, { status: "verified" });
    }
    if (tag === C.FACTORY_INTAKE_WS_METHODS.listWorkItems) {
      Object.assign((baseline.operations as object[])[0]!, {
        intake: "dispatched",
        execution: "running",
        run: "running",
        verification: "verified",
        rollback: null,
      });
    }
    expect(phone(baseline)).toEqual(baseline);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      const mixed = replace(baseline, path);
      expect(() => strict(mixed), path.join(".")).toThrow();
      const result = phone(mixed) as Record<string, unknown>;
      if (tag === C.FACTORY_DECISION_WS_METHODS.decide) expect(result.decision).toBeNull();
      else expect(JSON.stringify(result), path.join(".")).toContain("factoryUpdateRequired");
      const field = path[0]!;
      if (Array.isArray(baseline[field]))
        expect(result[field], path.join(".")).toContainEqual(baseline[field][0]);
    }
  },
);

const knownNotices = [
  "result_frozen",
  "checks_frozen",
  "checks_restarting",
  "restart_limit",
  "remote_unknown",
  ["remote_check", "Lab", 123, false],
  ["locations", "Studio", ["Lab"]],
  ["locations", null, []],
] as const satisfies ReadonlyArray<C.FactoryWorkItemOperation["buildNotice"]>;

it.each([
  { notice: "future" },
  { notice: ["future", "Lab", 123, false] },
  { notice: ["remote_check", "Lab", 123, false, "extra"] },
  { notice: ["locations", "Studio", ["Lab"], "extra"] },
])("isolates an unsupported build notice $notice from every known notice", ({ notice }) => {
  const tag = C.FACTORY_INTAKE_WS_METHODS.listWorkItems;
  const wire = fixture(
    C.FactoryIntakeListWorkItemsResult.ast,
  ) as C.FactoryIntakeListWorkItemsResult;
  const notices = [notice, ...knownNotices];
  const mixed = {
    ...wire,
    workItems: notices.map((_, index) => ({ ...wire.workItems[0], workItemId: String(index) })),
    operations: notices.map((buildNotice, index) => ({
      ...wire.operations![0],
      workItemId: String(index),
      chatId: null,
      intake: "dispatched",
      execution: "running",
      run: "running",
      verification: "verified",
      rollback: null,
      buildNotice,
    })),
  };
  expect(() => decode(WsRpcClientGroup, tag)(mixed)).toThrow();
  const page = decode(phoneGroup, tag)(mixed) as C.FactoryIntakeListWorkItemsResult;
  expect(page.operations?.slice(1)).toEqual(mixed.operations.slice(1));
  const rows = inboxRows(page);
  expect(rows).toHaveLength(notices.length);
  expect(rows.filter((row) => needsUpdate(row.needsYou)).map((row) => row.item.workItemId)).toEqual(
    ["0"],
  );
  expect(rows.find((row) => row.item.workItemId === "0")?.operation).toBeNull();
});

it("keeps stale verification distinct from a new server state while the wire accepts both", () => {
  const tag = C.FACTORY_EXECUTION_WS_METHODS.getCandidateManifest;
  const wire = fixture(
    C.FactoryExecutionGetCandidateManifestResult.ast,
  ) as C.FactoryExecutionGetCandidateManifestResult;
  const candidate = {
    manifest: { ...wire.manifest, status: "committed" },
    verification: { status: "stale", detail: "Refresh the request." },
  };
  const phone = decode(phoneGroup, tag);
  expect(phone(candidate)).toEqual(candidate);
  const future = { ...candidate, verification: { ...candidate.verification, status: "future" } };
  expect(decode(WsRpcClientGroup, tag)(future)).toEqual(future);
  expect(needsUpdate(phone(future))).toBe(true);
});

it("counts a future state even when the operation also says completed", () => {
  const tag = C.FACTORY_INTAKE_WS_METHODS.listWorkItems;
  const wire = fixture(
    C.FactoryIntakeListWorkItemsResult.ast,
  ) as C.FactoryIntakeListWorkItemsResult;
  const page = decode(
    phoneGroup,
    tag,
  )({
    ...wire,
    operations: [
      {
        ...wire.operations?.[0],
        run: "completed",
        execution: "future",
        intake: "dispatched",
        rollback: null,
        verification: "verified",
        chatId: null,
      },
    ],
  }) as C.FactoryIntakeListWorkItemsResult;
  const [row] = inboxRows(page);
  expect(row?.operation).toBeNull();
  expect(needsUpdate(row?.needsYou)).toBe(true);
  expect(
    personalWait(
      row!.needsYou,
      C.ProjectPrincipal.make({
        actorId: C.SteeringAuthorId.make("reader"),
        displayName: C.TrimmedNonEmptyString.make("Reader"),
        globalOperator: false,
        rolesByProject: {},
      }),
      row!.item.projectId,
    ),
  ).toBe(true);
});

it("keeps neighboring checks and the server explanation without accepting the report", () => {
  const wire = fixture(
    C.FactoryEvidenceGetRunReportResult.ast,
  ) as C.FactoryEvidenceGetRunReportResult;
  const valid = wire.verdicts[0]!;
  const result = decode(
    phoneGroup,
    C.FACTORY_EVIDENCE_WS_METHODS.getRunReport,
  )({
    ...wire,
    criteria: [...wire.criteria, { ...wire.criteria[0], criterionId: "new" }],
    verdicts: [
      valid,
      {
        ...valid,
        criterionId: "new",
        verdict: "pass",
        blockedCause: "future",
        observedSummary: "Missing interaction",
      },
    ],
  });
  expect(result).toMatchObject({
    verdicts: [
      valid,
      {
        verdict: "blocked",
        valid: false,
        observedSummary: "Missing interaction",
        factoryUpdateRequired: "Missing interaction",
      },
    ],
    factoryUpdateRequired: "",
    acceptance: { accepted: false },
    accounting: { passed: 1 },
  });
});

it("keeps inbox ticks numeric and ignores extra labels", () => {
  const tick = Schema.decodeUnknownSync(C.FactoryInboxChange);
  expect(tick({ serverNow: 1, kind: "future" })).toEqual({ serverNow: 1 });
  expect(() => tick({ serverNow: "future" })).toThrow();
});

it("does not trust a compatibility flag from the wire", () => {
  const tag = C.FACTORY_MOBILE_DELIVERY_WS_METHODS.recordReceipt;
  const wire = { state: "not_installed_yet", reason: "waiting", factoryUpdateRequired: "forged" };
  expect(decode(phoneGroup, tag)(wire)).toEqual({ state: wire.state, reason: "waiting" });
});
