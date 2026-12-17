import { useLocale } from "gt-react";
import { createContext, createElement, use, type ReactElement } from "react";

// Only browser tests supply these slots. The shipped shell still owns the rail and column head.
export const SidebarNavigation = createContext<{
  readonly apps: ReactElement;
  readonly files: ReactElement;
  readonly automations: ReactElement;
  readonly integrations: ReactElement;
  readonly profile: ReactElement;
} | null>(null);

export function useSidebarNavigation() {
  return use(SidebarNavigation);
}

export function PageEnvironment() {
  const navigation = useSidebarNavigation();
  return navigation
    ? createElement("lazurio-environment", {
        className: "mr-2 max-w-[min(30vw,12rem)] shrink-0 truncate text-sm font-medium",
      })
    : null;
}

function withShortcut(label: string, shortcut: string | null | undefined) {
  return shortcut ? `${label} (${shortcut})` : label;
}

export function useNavigationHeader(
  shortcut: string | null | undefined,
  projectShortcut: string | null | undefined,
) {
  const navigation = useSidebarNavigation();
  const locale = useLocale();
  if (!navigation) return null;
  const czech = locale === "cs";
  const label = czech ? "Nový chat" : "New chat";
  return {
    label,
    tooltip: withShortcut(label, shortcut),
    projectHint: withShortcut(
      czech
        ? "Nový chat v aktuálním projektu: Shift+kliknutí"
        : "New chat in current project: Shift+click",
      projectShortcut,
    ),
    tools: (
      <>
        {navigation.apps}
        {navigation.files}
        {navigation.automations}
        {navigation.integrations}
      </>
    ),
  };
}
