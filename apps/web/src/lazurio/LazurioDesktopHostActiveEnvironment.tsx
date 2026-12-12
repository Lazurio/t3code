import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import {
  createNewThreadHandler,
  readLastUsedProjectKey,
  resolveDefaultProjectRef,
} from "../hooks/useHandleNewThread";
import { getClientSettings } from "../hooks/useSettings";
import { readProjects, subscribeProjects } from "../state/entities";
import type { ThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import {
  type ActiveEnvironmentLink,
  connectActiveEnvironmentHost,
  startThreadInEnvironment,
} from "./desktopHostActiveEnvironment";
import { getLazurioRemoteDesktopHost } from "./remoteDesktopBridge";

/**
 * Lazurio overlay: reports the Environment of the shown thread or draft to Lazurio App and opens a
 * new thread in an Environment the app asks for. Renders nothing; a host without the hooks is
 * left as it was.
 */
export function LazurioDesktopHostActiveEnvironment({
  target,
}: {
  readonly target: ThreadRouteTarget | null;
}) {
  const draftEnvironmentId = useComposerDraftStore((store): EnvironmentId | null =>
    target?.kind === "draft"
      ? (store.getDraftSession(target.draftId)?.environmentId ?? null)
      : null,
  );
  const environmentId =
    target?.kind === "server" ? target.threadRef.environmentId : draftEnvironmentId;
  const router = useRouter();
  const linkRef = useRef<ActiveEnvironmentLink | null>(null);
  const activeRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Lazurio App's host bridge for the layout's lifetime
  useEffect(() => {
    const handleNewThread = createNewThreadHandler(router);
    let cancelOpen = () => {};
    const link = connectActiveEnvironmentHost(getLazurioRemoteDesktopHost(), (requested) => {
      cancelOpen();
      cancelOpen = startThreadInEnvironment(requested, {
        readProjects,
        subscribeProjects,
        pickProject: (projects) =>
          resolveDefaultProjectRef(
            projects,
            useUiStateStore.getState().projectOrder,
            readLastUsedProjectKey(),
            true,
            selectProjectGroupingSettings(getClientSettings()),
          ),
        startThread: (projectRef) => void handleNewThread(projectRef),
      });
    });
    linkRef.current = link;
    link?.report(activeRef.current);
    return () => {
      cancelOpen();
      link?.dispose();
      linkRef.current = null;
    };
  }, [router]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells Lazurio App which Environment the shown thread belongs to
  useEffect(() => {
    activeRef.current = environmentId;
    linkRef.current?.report(environmentId);
  }, [environmentId]);

  return null;
}
