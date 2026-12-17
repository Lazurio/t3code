import { createContext, createElement, use, type ReactElement } from "react";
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
          <div data-chat-tools="">
            {navigation.apps}
            {navigation.files}
            {navigation.automations}
            {navigation.integrations}
          </div>
        }
      />
      {props.hasProjects ? props.projectScope : null}
    </div>
  );
}
