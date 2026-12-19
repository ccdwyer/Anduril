import { createFileRoute } from "@tanstack/react-router";
import { ConnectionsSettings } from "../components/settings/ConnectionsSettings";
import { TeamInvitationReview } from "../factory/org/ProjectInvitations";

function SettingsAccessRoute() {
  return (
    <TeamInvitationReview>
      <ConnectionsSettings view="access" />
    </TeamInvitationReview>
  );
}

export const Route = createFileRoute("/_chat/settings/access")({
  component: SettingsAccessRoute,
});
