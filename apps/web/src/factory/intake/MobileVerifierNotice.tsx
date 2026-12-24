import { Link } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { useGT } from "gt-react";
import { Button } from "../../components/ui/button";
import { useEnvironmentQuery } from "../../state/query";
import { useAccessUnanswered } from "../../state/session";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { factoryLocation } from "../workspace/factoryLocation";

type Platform = NonNullable<FactoryIntakeError["mobileVerifierPlatform"]>;
type Hold = NonNullable<FactoryIntakeError["mobileVerifierHold"]>;
type Target = { environmentId: EnvironmentId; projectId: ProjectId; platform: Platform };

export function mobileVerifierFix(platform: Platform, hold: Hold, gt: ReturnType<typeof useGT>) {
  const name = platform === "ios" ? gt`iOS` : gt`Android`;
  const plugin = "factory.verifier." + platform;
  if (hold === "unavailable")
    return (
      <>
        {name} · {gt`Status unavailable`} · {gt`Server administrator`}
      </>
    );
  return hold === "server"
    ? gt`Ask the server administrator to enable the ${{ platform: name }} verifier and restart the server.`
    : gt`Ask a project owner to configure and enable ${{ plugin }} for this project.`;
}

export function MobileVerifierHelp({
  environmentId,
  projectId,
  platform,
  hold,
  target,
}: Target & { hold: Hold; target?: "_blank" }) {
  const gt = useGT();
  return (
    <>
      {mobileVerifierFix(platform, hold, gt)}{" "}
      <Link
        className="underline"
        {...factoryLocation(environmentId, projectId, "board")}
        hash={`factory-${platform}-verifier`}
        {...(target ? { target, rel: "noopener noreferrer" } : {})}
      >
        {platform === "ios" ? gt`iOS` : gt`Android`} · {gt`Project setup`}
      </Link>
    </>
  );
}

export function MobileVerifierNotice({ actorId, ...target }: Target & { actorId: string }) {
  const gt = useGT();
  const { environmentId, projectId, platform } = target;
  const roster = useEnvironmentQuery(
    factoryRolesEnvironment.listProjectMembers({
      environmentId,
      input: { projectId, submissionFor: SteeringAuthorId.make(actorId) },
    }),
  );
  const member = roster.data?.submission;
  if (useAccessUnanswered(environmentId, JSON.stringify([projectId, actorId]), [roster]))
    return (
      <p role="status">
        {platform === "ios" ? gt`iOS` : gt`Android`} · {gt`Loading…`}
      </p>
    );
  const hold =
    !roster.error && member?.actorId === actorId && member.projectId === projectId
      ? roster.data?.mobileVerifiers?.[platform]
      : undefined;
  if (hold === null) return null;
  return (
    <p role="status" className="text-warning">
      <MobileVerifierHelp {...target} hold={hold ?? "unavailable"} target="_blank" />
      <Button type="button" size="compact" variant="outline" onClick={roster.refresh}>
        {gt`Refresh`}
      </Button>
    </p>
  );
}
