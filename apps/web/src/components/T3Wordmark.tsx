import type { SVGProps } from "react";

import { LazurioSymbolMark } from "../lazurio/LazurioBrandMark";

/**
 * Lazurio overlay (root decision 0200, amended 2026-12-06): replaces T3 Code's wordmark with the
 * unmodified Lazurio symbol across all callers.
 */
export function T3Wordmark({
  className,
  "aria-label": ariaLabel,
  "aria-hidden": ariaHidden,
}: SVGProps<SVGSVGElement>) {
  return (
    <LazurioSymbolMark aria-hidden={ariaHidden} aria-label={ariaLabel} className={className} />
  );
}
