import { useLocale } from "gt-react";
import { createContext, createElement, use, type ReactElement, type ReactNode } from "react";
import {
  SidebarThreadHeader,
  type SidebarThreadHeaderProps,
} from "../components/sidebar/SidebarThreadHeader";

import "./sidebarNavigation.css";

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

// The native icon button exposes its name only through aria-label. Keep the visible
// row and its accessible name in sync without replacing the button or its handler.
function NavigationTools({ children }: { children: ReactNode }) {
  const locale = useLocale();
  const labelAction = (tools: HTMLDivElement) => {
    const action = tools.nextElementSibling;
    if (!(action instanceof HTMLButtonElement) || action.dataset.slot !== "sidebar-menu-button")
      return;
    if (locale !== "cs" && locale !== "en") return;
    const original = action.ariaLabel;
    const label = locale === "cs" ? "Nový chat" : "New chat";
    action.ariaLabel = label;
    return () => {
      if (action.ariaLabel === label) action.ariaLabel = original;
    };
  };
  return (
    <div data-chat-tools="" ref={labelAction}>
      {children}
    </div>
  );
}

// T3 places the project picker alongside its new-thread action. In the single panel the
// tools take that slot and the same picker stays beside search.
export function NavigationThreadHeader(props: SidebarThreadHeaderProps) {
  const navigation = useSidebarNavigation();
  if (!navigation) return <SidebarThreadHeader {...props} />;
  return (
    <div data-chat-navigation="">
      <SidebarThreadHeader
        {...props}
        hasProjects
        projectScope={
          <NavigationTools>
            {navigation.apps}
            {navigation.files}
            {navigation.automations}
            {navigation.integrations}
          </NavigationTools>
        }
      />
      {props.hasProjects ? props.projectScope : null}
    </div>
  );
}
