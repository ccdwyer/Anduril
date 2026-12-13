import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";

export function focusManualCopy(field: HTMLTextAreaElement | null) {
  field?.focus({ preventScroll: true });
}

export function WorkerCopy({
  text,
  kind,
  subject,
}: {
  text: string;
  kind: "route" | "command";
  subject?: string;
}) {
  const gt = useGT();
  const label = kind === "route" ? gt`Copy check entry` : gt`Copy command`;
  const suffix = subject ? " · " + subject : "";
  const testId = kind === "route" ? "worker-route-json" : "worker-list-command";
  const [failed, setFailed] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onCopy: () => setFailed(false),
    onError: () => setFailed(true),
  });
  const buttonLabel = isCopied && !failed ? gt`Copied` : label;
  return (
    <>
      {failed ? (
        <Textarea
          data-testid={testId}
          aria-label={label + suffix}
          readOnly
          spellCheck={false}
          ref={focusManualCopy}
          onFocus={(event) => event.currentTarget.select()}
          value={text}
        />
      ) : (
        <code
          className={
            kind === "route"
              ? "block select-all break-all rounded border border-border bg-background p-2"
              : "select-all break-all"
          }
          data-testid={testId}
        >
          {text}
        </code>
      )}{" "}
      <Button
        type="button"
        variant="outline"
        size="compact"
        aria-label={buttonLabel + suffix}
        onClick={() => copyToClipboard(text)}
      >
        {buttonLabel}
      </Button>
      {failed && (
        <span role="alert">
          {kind === "route"
            ? gt`Select the check entry and copy it manually.`
            : gt`Select the command and copy it manually.`}
        </span>
      )}
    </>
  );
}
