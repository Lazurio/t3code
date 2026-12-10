/* oxlint-disable t3code/no-untranslated-copy -- Lazurio overlay maintains its own Czech/English copy */
/**
 * Lazurio overlay (LazurioPlatform#1128): on another Environment's page, the right panel of Buddy's
 * window cannot frame his Environment's pages, and on a Module's page not his Nová karta
 * (LazurioPlatform F60's addendum of 2026-12-08), so it offers Buddy on his own address in a new
 * tab.
 */
import { ExternalLink } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "~/components/ui/empty";
import { usePrefersCzech } from "./language";

export function BuddyPanelElsewhere(props: {
  readonly reason?: "environment" | "module" | "application";
}) {
  const czech = usePrefersCzech();
  const module = props.reason === "module";
  return (
    <div className="flex min-h-0 w-full flex-1">
      <Empty className="min-h-0">
        <EmptyHeader>
          <EmptyDescription>
            {props.reason === "application"
              ? czech
                ? "Odtud panel stránky Buddyho neukáže, protože jste v Aplikaci."
                : "This panel can't show Buddy's pages here, because you are in an Application."
              : module
                ? czech
                  ? "Odtud panel stránky Buddyho neukáže, protože jste na stránce modulu."
                  : "This panel can't show Buddy's pages here, because you are on a Module's page."
                : czech
                  ? "Odtud panel stránky Buddyho neukáže, protože jste na stránce jiného Prostředí."
                  : "This panel can't show Buddy's pages here, because you are on another Environment's page."}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button onClick={() => window.open(window.location.href, "_blank", "noopener")}>
            {czech ? "Otevřít Buddyho v nové kartě" : "Open Buddy in a new tab"}
            <ExternalLink />
          </Button>
        </EmptyContent>
      </Empty>
    </div>
  );
}
