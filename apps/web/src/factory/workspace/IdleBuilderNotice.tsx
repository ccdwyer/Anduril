import { Link } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { factoryLocation } from "./factoryLocation";

/** Builds still run on this server although a builder computer for the project is ready. */
export function IdleBuilderNotice({
  environmentId,
  projectId,
  computer,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  computer: string;
}) {
  const gt = useGT();
  return (
    <p role="status" className="text-warning-foreground">
      {gt`Builds run on this server. ${{ computer }} is ready to build this project.`}{" "}
      <Link
        className="text-info underline"
        {...factoryLocation(environmentId, projectId, "connections")}
      >{gt`Choose where builds run`}</Link>
    </p>
  );
}
