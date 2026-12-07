/* oxlint-disable t3code/no-untranslated-copy -- Lazurio product brand mark */
import { cn } from "~/lib/utils";
import symbol from "./brand/symbol-color.svg";
import symbolDark from "./brand/symbol-color-dark.svg";

/**
 * Lazurio overlay (root decision 0200, amended 2026-12-06): unmodified Lazurio design-system
 * symbol for light and dark surfaces, replacing upstream's T3 wordmark.
 */
export function LazurioSymbolMark({
  className,
  "aria-label": ariaLabel,
  "aria-hidden": ariaHidden,
}: {
  readonly className?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly "aria-hidden"?: boolean | "true" | "false" | undefined;
}) {
  return (
    <span
      aria-hidden={ariaHidden}
      aria-label={ariaLabel}
      className={cn("inline-flex shrink-0 items-center justify-center", className)}
      role={ariaLabel ? "img" : undefined}
    >
      <img alt="" className="size-full object-contain dark:hidden" src={symbol} />
      <img alt="" className="hidden size-full object-contain dark:block" src={symbolDark} />
    </span>
  );
}

/**
 * Lazurio Chat brand lockup used in the sidebar header and standalone auth/error pages.
 */
export function LazurioBrandMark({
  onBackdrop = false,
  className,
}: {
  readonly onBackdrop?: boolean;
  readonly className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 text-sm font-medium tracking-tight",
        className,
      )}
    >
      <LazurioSymbolMark aria-hidden className="size-4" />
      <span className="truncate font-semibold">Lazurio</span>
      <span className={cn("truncate", onBackdrop ? "text-white/75" : "text-muted-foreground")}>
        Chat
      </span>
    </span>
  );
}
