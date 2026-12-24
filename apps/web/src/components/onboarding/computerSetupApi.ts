import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ComputerSetupResponse, type ComputerSetupCommand } from "@t3tools/contracts/computerSetup";
import * as Schema from "effect/Schema";
import { fetchFactoryHttp } from "../../factory/factoryHttp";
const decode = Schema.decodeUnknownSync(ComputerSetupResponse);
export async function computerSetup(
  environmentId: EnvironmentId,
  command: ComputerSetupCommand,
  signal: AbortSignal,
): Promise<ComputerSetupResponse> {
  const response = await fetchFactoryHttp(environmentId, "/api/factory/computer-setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
    signal,
  });
  if (response.status === 403 || response.status === 401) return { error: "denied" };
  if (!response.ok) return { error: "unavailable" };
  return decode(await response.json());
}
