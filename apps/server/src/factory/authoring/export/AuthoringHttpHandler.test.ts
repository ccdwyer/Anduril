import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";

import * as EnvironmentAuth from "../../../auth/EnvironmentAuth.ts";
import * as ServerHttp from "../../../http.ts";
import {
  makeFakeAuthoringAcl,
  makeFakeWorkflowDefinitionStore,
} from "../fakes/FakeAuthoringPorts.ts";
import { WorkflowDefinitionStorePort } from "../registry/WorkflowDefinitionStorePort.ts";
import { layerWith as draftStoreLayerWith } from "../drafts/DraftStore.ts";
import { runAuthoringMigrations } from "../registry/AuthoringMigrations.ts";
import {
  canonicalDefinitionSha256,
  parseCanonicalWorkflow,
} from "../registry/CanonicalSerializer.ts";
import { layerWith as definitionStoreLayerWith } from "../registry/WorkflowDefinitionStore.ts";
import { layer as authoringHttpHandlerLayer } from "./AuthoringHttpHandler.ts";
import {
  contentTypeForWorkflowFormat,
  exportWorkflowCanonical,
  filenameForWorkflowExport,
  parseExportCommandArgs,
  runExportCommand,
} from "./exportCommand.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const WF_ID = WorkflowDefId.make("wf-export");
const ADMIN_ACTOR = SteeringAuthorId.make("admin-1");
const PM_ACTOR = SteeringAuthorId.make("pm-1");

const makeExportWorkflow = (): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "Exportable Pipeline",
  entryNodeId: WorkflowNodeId.make("n-1"),
  pinnedTemplates: { builder: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-1"),
      kind: "step",
      label: "Build",
      templateId: "builder",
    },
  ],
  edges: [],
  layout: { [WorkflowNodeId.make("n-1")]: { x: 12, y: 34 } },
  extensions: { "x-owner": "platform" },
});

const makeAuthLayer = (subject: string) => {
  const session: EnvironmentAuth.AuthenticatedSession = {
    sessionId: AuthSessionId.make(`sess-${subject}`),
    subject,
    scopes: [AuthOrchestrationReadScope],
    method: "bearer-access-token",
    expiresAt: DateTime.makeUnsafe(1_700_000_060_000),
  };
  return Layer.succeed(
    EnvironmentAuth.EnvironmentAuth,
    EnvironmentAuth.EnvironmentAuth.of({
      authenticateHttpRequest: () => Effect.succeed(session),
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
  );
};

describe("AuthoringHttpHandler & exportCommand (D-1 / D-10)", () => {
  it.effect("refuses ambiguous selectors and unsafe publication versions", () =>
    Effect.gen(function* () {
      const flags = ["-p", PROJECT_A, "-w", WF_ID, "-v"];
      for (const args of [
        ["9007199254740993"],
        ["1", "--project", "other"],
        ["1", "--workflow", "other"],
        ["1", "-f", "json", "--format", "yaml"],
      ]) {
        const error = yield* Effect.flip(parseExportCommandArgs([...flags, ...args]));
        assert.strictEqual(error.reason, "invalid_input");
      }
    }),
  );

  it.effect("checks the embedded project, digest and UTF-8 byte limit before download", () =>
    Effect.gen(function* () {
      const input = {
        projectId: PROJECT_A,
        workflowId: WF_ID,
        version: 1,
        format: "json" as const,
      };
      const definition = makeExportWorkflow();
      const foreign = { ...definition, projectId: ProjectId.make("other") };
      for (const [data, signed, reason] of [
        [foreign, foreign, "store"],
        [{ ...definition, name: "changed" }, definition, "store"],
        [{ ...definition, description: "é".repeat(530000) }, definition, "invalid_input"],
      ] as const) {
        const store = WorkflowDefinitionStorePort.of({
          ...makeFakeWorkflowDefinitionStore().service,
          exportCanonical: () =>
            Effect.succeed({
              ...input,
              content: JSON.stringify(data),
              canonicalSha256: canonicalDefinitionSha256(signed),
            }),
        });
        const error = yield* exportWorkflowCanonical(input).pipe(
          Effect.provideService(WorkflowDefinitionStorePort, store),
          Effect.flip,
        );
        assert.strictEqual(error.reason, reason);
      }
    }),
  );

  it.effect(
    "enforces 403 authoring_forbidden for PM HTTP export sessions and returns canonical JSON/YAML for admin sessions",
    () =>
      Effect.gen(function* () {
        let clock = 1_700_000_000_000;
        const now = () => (clock += 1_000);
        const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
        const draftsLayer = Layer.provideMerge(draftStoreLayerWith({ now }), sqlLayer);
        const defsLayer = Layer.provideMerge(definitionStoreLayerWith({ now }), draftsLayer);

        const acl = makeFakeAuthoringAcl();
        acl.registerActor({
          subject: "sub-pm",
          actorId: PM_ACTOR,
          rolesByProject: { [PROJECT_A]: ["pm"] },
        });
        acl.registerActor({
          subject: "sub-admin",
          actorId: ADMIN_ACTOR,
          rolesByProject: { [PROJECT_A]: ["workflow_admin"] },
        });

        // Seed published v1 inside one shared live runtime layer
        const sharedStoreLayer = Layer.mergeAll(defsLayer, acl.layer);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const liveContext = yield* Layer.build(sharedStoreLayer);
            const liveDeps = Layer.succeedContext(liveContext);
            const publishedV1 = yield* Effect.gen(function* () {
              yield* runAuthoringMigrations();
              const store = yield* WorkflowDefinitionStorePort;
              const draft = yield* store.saveDraftCas({
                projectId: PROJECT_A,
                draftId: WorkflowDraftId.make("draft-exp-1"),
                expectedBaseVersion: 0,
                definition: makeExportWorkflow(),
                authorId: ADMIN_ACTOR,
              });
              return yield* store.publishDraft({
                projectId: PROJECT_A,
                draftId: draft.draftId,
                expectedBaseVersion: 0,
                authorId: ADMIN_ACTOR,
              });
            }).pipe(Effect.provide(liveDeps));

            // Test CLI helper (`factory workflow export`)
            const parsedArgs = yield* parseExportCommandArgs([
              "--project",
              PROJECT_A,
              "--workflow",
              WF_ID,
              "--version",
              "1",
              "--format",
              "yaml",
            ]);
            assert.strictEqual(parsedArgs.format, "yaml");
            const cliExport = yield* runExportCommand([
              "-p",
              PROJECT_A,
              "-w",
              WF_ID,
              "-v",
              "1",
              "-f",
              "yaml",
            ]).pipe(Effect.provide(liveDeps));
            assert.strictEqual(cliExport.canonicalSha256, publishedV1.canonicalSha256);
            assert.strictEqual(cliExport.filename, filenameForWorkflowExport(WF_ID, 1, "yaml"));
            assert.strictEqual(cliExport.contentType, contentTypeForWorkflowFormat("yaml"));

            const directExport = yield* exportWorkflowCanonical({
              projectId: PROJECT_A,
              workflowId: WF_ID,
              version: 1,
              format: "json",
            }).pipe(Effect.provide(liveDeps));
            assert.strictEqual(directExport.canonicalSha256, publishedV1.canonicalSha256);

            const badCliErr = yield* Effect.flip(
              parseExportCommandArgs([
                "--project",
                PROJECT_A,
                "--workflow",
                WF_ID,
                "--version",
                "0",
              ]),
            );
            assert.strictEqual(badCliErr.reason, "invalid_input");

            // Mount live DHttpGateway onto Wave 0 HTTP route for PM session -> 403 authoring_forbidden
            const httpGatewayLayer = Layer.provideMerge(authoringHttpHandlerLayer, liveDeps);
            const pmHandler = HttpRouter.toWebHandler(
              ServerHttp.layerFactoryDAuthoringRoutes.pipe(
                Layer.provideMerge(Layer.mergeAll(makeAuthLayer("sub-pm"), httpGatewayLayer)),
              ),
              { disableLogger: true },
            );
            try {
              const pmRes = yield* Effect.promise(() =>
                pmHandler.handler(
                  new Request(
                    `http://localhost/api/factory/authoring/workflows/${WF_ID}/versions/1/export?projectId=${PROJECT_A}&format=json`,
                    { method: "GET" },
                  ),
                ),
              );
              assert.strictEqual(pmRes.status, 403);
              const pmBody = (yield* Effect.promise(() => pmRes.json())) as {
                readonly error: string;
              };
              assert.strictEqual(pmBody.error, "authoring_forbidden");
            } finally {
              yield* Effect.promise(() => pmHandler.dispose());
            }

            // Mount for Admin session -> 200 JSON, 200 YAML, 404 missing version, 400 missing projectId
            const adminHandler = HttpRouter.toWebHandler(
              ServerHttp.layerFactoryDAuthoringRoutes.pipe(
                Layer.provideMerge(Layer.mergeAll(makeAuthLayer("sub-admin"), httpGatewayLayer)),
              ),
              { disableLogger: true },
            );
            try {
              const jsonRes = yield* Effect.promise(() =>
                adminHandler.handler(
                  new Request(
                    `http://localhost/api/factory/authoring/workflows/${WF_ID}/versions/1/export?projectId=${PROJECT_A}&format=json`,
                    { method: "GET" },
                  ),
                ),
              );
              assert.strictEqual(jsonRes.status, 200);
              assert.strictEqual(
                jsonRes.headers.get("x-factory-workflow-sha256"),
                publishedV1.canonicalSha256,
              );
              const jsonText = yield* Effect.promise(() => jsonRes.text());
              const parsedJson = yield* parseCanonicalWorkflow(jsonText, "json");
              assert.strictEqual(
                canonicalDefinitionSha256(parsedJson),
                publishedV1.canonicalSha256,
              );

              const yamlRes = yield* Effect.promise(() =>
                adminHandler.handler(
                  new Request(
                    `http://localhost/api/factory/authoring/workflows/${WF_ID}/versions/1/export?projectId=${PROJECT_A}&format=yaml`,
                    { method: "GET" },
                  ),
                ),
              );
              assert.strictEqual(yamlRes.status, 200);
              const yamlText = yield* Effect.promise(() => yamlRes.text());
              const parsedYaml = yield* parseCanonicalWorkflow(yamlText, "yaml");
              assert.strictEqual(
                canonicalDefinitionSha256(parsedYaml),
                publishedV1.canonicalSha256,
              );

              const notFoundRes = yield* Effect.promise(() =>
                adminHandler.handler(
                  new Request(
                    `http://localhost/api/factory/authoring/workflows/${WF_ID}/versions/99/export?projectId=${PROJECT_A}`,
                    { method: "GET" },
                  ),
                ),
              );
              assert.strictEqual(notFoundRes.status, 404);

              const missingProjRes = yield* Effect.promise(() =>
                adminHandler.handler(
                  new Request(
                    `http://localhost/api/factory/authoring/workflows/${WF_ID}/versions/1/export`,
                    { method: "GET" },
                  ),
                ),
              );
              assert.strictEqual(missingProjRes.status, 400);
            } finally {
              yield* Effect.promise(() => adminHandler.dispose());
            }
          }),
        );
      }),
  );
});
