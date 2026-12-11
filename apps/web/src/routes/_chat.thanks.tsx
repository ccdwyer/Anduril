import { createFileRoute } from "@tanstack/react-router";

import { ThanksT3CodePage } from "../components/thanks/ThanksT3CodePage";

export const Route = createFileRoute("/_chat/thanks")({
  component: ThanksT3CodePage,
});
