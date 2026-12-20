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
  subject,
  commandLabel,
}: {
  text: string;
  subject?: string;
  commandLabel?: string;
}) {
  const gt = useGT();
  const label = commandLabel ?? gt`Copy command`;
  const suffix = subject ? " · " + subject : "";
  const testId = "worker-list-command";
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
      ) : commandLabel ? null : (
        <code className="select-all break-all" data-testid={testId}>
          {Array.from(text.matchAll(/\S+|\s+/g), ({ 0: part, index }) =>
            /^--[a-z-]{1,30}$/.test(part) ? (
              <span className="whitespace-nowrap" key={index}>
                {part}
              </span>
            ) : (
              part
            ),
          )}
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
      {failed && <span role="alert">{gt`Select the command and copy it manually.`}</span>}
    </>
  );
}
