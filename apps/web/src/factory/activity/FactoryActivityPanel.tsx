import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { EnvironmentId, FactoryRequestId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";

import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { FactoryActivityPanelView } from "./FactoryActivityPanelView";
import { factoryActivityEnvironment } from "./state";

type FactoryActivityPanelProps =
  | {
      readonly environmentId: EnvironmentId;
      readonly requestId: FactoryRequestId;
    }
  | {
      readonly data: FactoryActivityClientState | null;
      readonly now: number;
      readonly offline?: boolean;
      readonly timestampFormat?: TimestampFormat;
    };

/**
 * B1-5: what one request's builder is doing, for the PM. It shows nothing until the request has
 * factory activity. While this browser is offline it keeps the last state it received and says so,
 * so a dropped connection never reads as the runner losing contact.
 */
export function FactoryActivityPanel(props: FactoryActivityPanelProps) {
  if ("data" in props) {
    return (
      <FactoryActivityPanelView
        data={props.data}
        now={props.now}
        offline={props.offline ?? false}
        {...(props.timestampFormat === undefined ? {} : { timestampFormat: props.timestampFormat })}
      />
    );
  }
  return <ConnectedFactoryActivityPanel {...props} />;
}

function ConnectedFactoryActivityPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
}) {
  const { data } = useEnvironmentQuery<FactoryActivityClientState, unknown>(
    factoryActivityEnvironment.activity({
      environmentId: props.environmentId,
      input: { requestId: props.requestId },
    }),
  );
  const { presentation } = useEnvironmentPresentation(props.environmentId);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const now = useNowSecond();
  const offline = presentation?.connection.phase !== "connected";
  return (
    <FactoryActivityPanelView
      data={data}
      now={now}
      offline={offline}
      timestampFormat={timestampFormat}
    />
  );
}
