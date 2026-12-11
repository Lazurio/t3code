/* oxlint-disable t3code/no-untranslated-copy -- Lazurio overlay maintains its own Czech/English copy */
import { EnvironmentId } from "@t3tools/contracts";
import { ClockIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  clearClockSkewRefusal,
  getClockSkewRefusals,
  LAZURIO_CLOCK_SKEW_COPY,
  subscribeClockSkewRefusals,
} from "./clockSkew";
import { usePrefersCzech } from "./language";

export interface LazurioClockSkewCardProps {
  readonly hostLocale?: string | null;
  readonly onRetry: (environmentId: EnvironmentId) => void | Promise<unknown>;
}

/**
 * Renders the localized clock-skew refusal card (`Lazurio/t3code#359`) strictly when a Lazurio
 * hosted environment failed with HTTP `401 {"error":"clock-skew"}` or WS close `4401 "clock-skew"`.
 */
export function LazurioClockSkewCard(props: LazurioClockSkewCardProps) {
  const refusals = useSyncExternalStore(
    subscribeClockSkewRefusals,
    getClockSkewRefusals,
    getClockSkewRefusals,
  );
  const prefersCzech = usePrefersCzech(props.hostLocale);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const active = refusals[0];
  if (active === undefined) {
    return null;
  }

  const fallback = prefersCzech ? LAZURIO_CLOCK_SKEW_COPY.cs : LAZURIO_CLOCK_SKEW_COPY.en;
  const message = active.message ?? fallback.message;
  const retryLabel = active.retryLabel ?? fallback.retryLabel;
  const isRetrying = retryingId === active.environmentId;

  const handleRetry = () => {
    if (isRetrying) {
      return;
    }
    const environmentId = active.environmentId;
    setRetryingId(environmentId);
    clearClockSkewRefusal(environmentId);
    void Promise.resolve(props.onRetry(EnvironmentId.make(environmentId))).finally(() => {
      setRetryingId((current) => (current === environmentId ? null : current));
    });
  };

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-lazurio-clock-skew-card=""
      data-environment-id={active.environmentId}
      className="pointer-events-auto fixed inset-x-3 bottom-3 z-50 mx-auto max-w-md rounded-xl border border-destructive/30 bg-card p-4 text-card-foreground shadow-lg sm:right-4 sm:bottom-4 sm:left-auto sm:mx-0"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive"
        >
          <ClockIcon className="size-4" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <p className="select-text text-sm leading-relaxed text-pretty text-card-foreground">
            {message}
          </p>
          <div className="flex items-center">
            <Button
              type="button"
              size="sm"
              data-action="clock-skew-retry"
              disabled={isRetrying}
              className="touch-manipulation transition-[transform,background-color] duration-150 ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
              onClick={handleRetry}
            >
              {retryLabel}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function LazurioClockSkewHost() {
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  return <LazurioClockSkewCard onRetry={(environmentId) => retryEnvironment(environmentId)} />;
}
