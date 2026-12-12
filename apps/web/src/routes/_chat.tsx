import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { LazurioDesktopHostActiveEnvironment } from "~/lazurio/LazurioDesktopHostActiveEnvironment";
import { LazurioPromptDraft } from "~/lazurio/LazurioPromptDraft";
import {
  BuddySurfaceIndex,
  useBuddySurfaceMode,
  useLeadsToBuddysThread,
} from "~/lazurio/BuddySurface";

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  // Lazurio overlay: Buddy's window has no prompt links. Only a window known not to be Buddy's
  // reports its thread's Environment to the desktop host, never while that is still loading.
  const buddySurfaceMode = useBuddySurfaceMode();
  const buddySurface = buddySurfaceMode === true;
  // Any other project's or missing thread of Buddy's Environment leads to Buddy's thread.
  const toBuddysThread = useLeadsToBuddysThread(
    shownTarget?.kind === "server" && !modalOpen ? shownTarget.threadRef : null,
  );
  return (
    <>
      {buddySurface ? null : <LazurioPromptDraft />}
      {buddySurfaceMode === false ? (
        <LazurioDesktopHostActiveEnvironment target={shownTarget} />
      ) : null}
      {shownTarget?.kind === "server" && !modalOpen && !toBuddysThread ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {toBuddysThread ? (
        <BuddySurfaceIndex />
      ) : shownTarget ? (
        <ThreadRouteView target={shownTarget} background={modalOpen} />
      ) : modalOpen ? (
        <SidebarInset className="h-dvh" />
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
