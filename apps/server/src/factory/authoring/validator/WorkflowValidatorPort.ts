import type {
  FactoryAuthoringError,
  WorkflowDefinitionV1,
  WorkflowValidationResult,
} from "@t3tools/contracts/factoryAuthoring";
import type { ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface ValidateWorkflowInput {
  readonly definition: WorkflowDefinitionV1;
  readonly actorPermissions: ReadonlyArray<ProjectAccessAction>;
  /** Previous published/base definition, used to detect unauthorized approval-gate removal/weakening. */
  readonly baseDefinition?: WorkflowDefinitionV1 | null;
  /** Next version number that will be assigned on publish, used to reject self-recursion against the version being published. */
  readonly expectedNextVersion?: number;
}

/**
 * D-1 / D-4 / D-5 / D-6 port: static graph, semantic, trusted-action, interactive-slot, and
 * approval-gate permission validator for declarative `WorkflowDefinitionV1` graphs.
 */
export class WorkflowValidatorPort extends Context.Service<
  WorkflowValidatorPort,
  {
    readonly validate: (
      input: ValidateWorkflowInput,
    ) => Effect.Effect<WorkflowValidationResult, FactoryAuthoringError>;
  }
>()("t3/factory/authoring/validator/WorkflowValidatorPort") {}
