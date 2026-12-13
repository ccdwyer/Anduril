import { useGT } from "gt-react";
import { useId, useState } from "react";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";

export interface YoloYeetToggleBarProps {
  readonly yoloEnabled: boolean;
  readonly yeetEnabled: boolean;
  readonly yoloBuilt: boolean;
  readonly yeetBuilt: boolean;
  readonly clearedSensitivePathsCount?: number;
  readonly canToggleYolo?: boolean;
  readonly canToggleYeet?: boolean;
  readonly busy?: boolean;
  readonly onToggleYolo: (enabled: boolean) => void | Promise<void>;
  readonly onToggleYeet: (enabled: boolean) => void | Promise<void>;
}

function ModeControl({
  mode,
  enabled,
  allowed,
  busy,
  onToggle,
}: {
  mode: "YOLO" | "YEET";
  enabled: boolean;
  allowed: boolean;
  busy: boolean;
  onToggle: (enabled: boolean) => void | Promise<void>;
}) {
  const gt = useGT();
  const id = useId();
  const [review, setReview] = useState(false);
  const yolo = mode === "YOLO";
  const summary = yolo
    ? gt`Answers technical and routine questions, accepts notes and can bypass engineer review for eligible files.`
    : gt`Accepts recommended product answers immediately, including owner decisions. Only the session owner can change YEET.`;
  const detail = yolo
    ? gt`Factory can decide technical questions without a recommendation, accept engineer notes and use routine product recommendations. It can accept revised drafts after 5 minutes and owner recommendations after 1 hour. Eligible changes in configured paths can skip engineer clearance.`
    : gt`Factory can accept every recommended product answer in this session without waiting for you. This includes decisions reserved for the owner. Questions without a recommendation stay open.`;
  return (
    <div className="flex items-start gap-3">
      <Button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={yolo ? gt`YOLO mode` : gt`YEET mode`}
        aria-describedby={id}
        aria-haspopup={enabled ? undefined : "dialog"}
        data-testid={yolo ? "toggle-yolo-mode" : "toggle-yeet-mode"}
        size="sm"
        variant={enabled ? "warning-outline" : "outline"}
        disabled={busy || !allowed}
        onClick={() => (enabled ? void onToggle(false) : setReview(true))}
      >
        {mode} {enabled ? gt`On` : gt`Off`}
      </Button>
      <p id={id} className="min-w-0 leading-5 text-muted-foreground">
        {summary}
        {!allowed && (
          <span className="block font-medium">{gt`You have read-only access to this setting.`}</span>
        )}
      </p>
      {allowed && !busy && !enabled && (
        <AlertDialog open={review} onOpenChange={setReview}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {yolo ? gt`Enable YOLO for this session?` : gt`Enable YEET for this session?`}
              </AlertDialogTitle>
              <AlertDialogDescription>{detail}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose
                render={<Button variant="outline" type="button" />}
              >{gt`Cancel`}</AlertDialogClose>
              <Button
                type="button"
                onClick={() => {
                  setReview(false);
                  void onToggle(true);
                }}
              >
                {yolo ? gt`Enable YOLO` : gt`Enable YEET`}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </div>
  );
}

export function YoloYeetToggleBar(props: YoloYeetToggleBarProps) {
  const gt = useGT();
  const {
    yoloEnabled,
    yeetEnabled,
    yoloBuilt,
    yeetBuilt,
    clearedSensitivePathsCount = 0,
    canToggleYolo = true,
    canToggleYeet = true,
    busy = false,
    onToggleYolo,
    onToggleYeet,
  } = props;

  return (
    <section
      aria-label={gt`YOLO and YEET automation controls`}
      data-testid="yolo-yeet-toggle-bar"
      className="space-y-2 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{gt`Session automation`}</h3>
        {busy && <span role="status">{gt`Updating session…`}</span>}
      </div>
      <ModeControl
        key={`yolo-${busy}-${canToggleYolo}-${yoloEnabled}`}
        mode="YOLO"
        enabled={yoloEnabled}
        allowed={canToggleYolo}
        busy={busy}
        onToggle={onToggleYolo}
      />
      <ModeControl
        key={`yeet-${busy}-${canToggleYeet}-${yeetEnabled}`}
        mode="YEET"
        enabled={yeetEnabled}
        allowed={canToggleYeet}
        busy={busy}
        onToggle={onToggleYeet}
      />
      {(yoloBuilt || yeetBuilt || clearedSensitivePathsCount > 0) && (
        <div
          data-testid="yolo-yeet-provenance-pills"
          className="flex flex-wrap items-center gap-1.5"
        >
          {yoloBuilt && (
            <span
              data-testid="pill-built-with-yolo"
              className="rounded border border-warning/50 bg-warning-surface px-2 py-0.5 font-medium text-warning-foreground"
            >
              {gt`Built with YOLO`}
            </span>
          )}
          {yeetBuilt && (
            <span
              data-testid="pill-built-with-yeet"
              className="rounded border border-info/50 bg-info/15 px-2 py-0.5 font-medium text-info-foreground"
            >
              {gt`Built with YEET`}
            </span>
          )}
          {clearedSensitivePathsCount > 0 && (
            <span
              data-testid="pill-yolo-sensitive-count"
              className="rounded border border-border bg-muted px-2 py-0.5 font-mono text-2xs text-foreground"
            >
              {gt`${{ count: clearedSensitivePathsCount }} clearance records`}
            </span>
          )}
        </div>
      )}

      <p
        data-testid="yolo-yeet-override-guidance"
        className="border-t border-border pt-2 leading-5 text-muted-foreground"
      >
        {gt`Turning a mode off stops future decisions by that mode. Past answers and clearances remain. Use Override to correct an answer. The session owner can override product answers, and engineers or the owner can override technical answers.`}
      </p>
    </section>
  );
}
