import { WorkflowDefinitionV1 } from "@t3tools/contracts/factoryAuthoring";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";

import { decodeWorkflowData } from "./workflowFilesValidation";

const parseYaml = Schema.decodeUnknownSync(fromYaml(Schema.Unknown));
const encodeYaml = Schema.encodeSync(fromYaml(WorkflowDefinitionV1));
export function encodeYamlWorkflow(definition: WorkflowDefinitionV1) {
  // JSON values may share object references in memory. Emit a portable tree without anchors.
  return encodeYaml(decodeWorkflowData(JSON.parse(JSON.stringify(definition))));
}
export function decodeYamlWorkflow(text: string) {
  return decodeWorkflowData(parseYaml(text));
}
