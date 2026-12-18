import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import {
  createNewThreadHandler,
  readLastUsedProjectKey,
  resolveDefaultProjectRef,
} from "../hooks/useHandleNewThread";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects, readThreadShell, subscribeProjects } from "../state/entities";
import { environmentServerConfigsAtom } from "../state/server";
import type { ThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import {
  type ActiveEnvironmentLink,
  connectActiveEnvironmentHost,
} from "./desktopHostActiveEnvironment";
import {
  createOpenRequests,
  type OpenRequests,
  type ProjectSearch,
  type ShownPlace,
} from "./desktopHostOpenRequests";
import { managedNewThread } from "./managedFolder";
import { getLazurioRemoteDesktopHost } from "./remoteDesktopBridge";

const keyOf = (target: ThreadRouteTarget | null): string | null =>
  target === null
    ? null
    : target.kind === "server"
      ? scopedThreadKey(target.threadRef)
      : target.draftId;

/** A thread that still exists unarchived, or a draft not promoted, in this Environment. */
function isValidTarget(target: ThreadRouteTarget | undefined, environmentId: string): boolean {
  if (target === undefined) return false;
  if (target.kind === "server") {
    if (target.threadRef.environmentId !== environmentId) return false;
    const shell = readThreadShell(target.threadRef);
    return shell !== null && shell.archivedAt == null;
  }
  const draft = useComposerDraftStore.getState().getDraftSession(target.draftId);
  return draft !== null && draft.environmentId === environmentId && draft.promotedTo == null;
}

/** The project today's choice picks in the Environment; its managed Folder where it has one. */
function findProject(environmentId: string): ProjectSearch<ScopedProjectRef> {
  const projects = readProjects();
  const own = projects.filter(
    (project) => project.environmentId === environmentId && project.archivedAt == null,
  );
  const projectRef =
    own.length === 0
      ? null
      : resolveDefaultProjectRef(
          own,
          useUiStateStore.getState().projectOrder,
          readLastUsedProjectKey(),
          true,
          selectProjectGroupingSettings(getClientSettings()),
        );
  if (projectRef === null) return { kind: "wait" };
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  return managedNewThread(configs, projects, projectRef, undefined) === null
    ? { kind: "wait" }
    : { kind: "found", project: projectRef };
}

/**
 * Lazurio overlay: reports the Environment of the shown thread or draft to Lazurio App and answers
 * its numbered orders to open one (desktopHostOpenRequests). Renders nothing; a host without the
 * hooks is left as it was.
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
  const requestsRef = useRef<OpenRequests | null>(null);
  const shownRef = useRef<{
    readonly target: ThreadRouteTarget | null;
    readonly environmentId: string | null;
  }>({ target, environmentId });
  // Targets shown or written in this document, by key: the contract keeps keys, not routes.
  const targetsRef = useRef(new Map<string, ThreadRouteTarget>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Lazurio App's host bridge for the layout's lifetime
  useEffect(() => {
    const host = getLazurioRemoteDesktopHost();
    const handleNewThread = createNewThreadHandler(router);
    const targets = targetsRef.current;
    const shown = (): ShownPlace => {
      const current = shownRef.current;
      return {
        key: keyOf(current.target),
        environmentId: current.environmentId,
        href: router.state.resolvedLocation?.href ?? router.state.location.href,
      };
    };
    let requests: OpenRequests | null = null;
    const link = connectActiveEnvironmentHost(
      host,
      (order) => requests?.order(order),
      () => requests?.hostedChanged(),
    );
    const answer = host?.answerOpenEnvironmentRequest;
    if (link !== null && answer !== undefined) {
      requests = createOpenRequests<ScopedProjectRef>({
        answer: (each) => answer(each),
        isHosted: (id) => link.isHosted(id),
        shown,
        settled: () => router.state.status === "idle",
        findProject,
        subscribeProjects: (listener) => subscribeProjects(() => listener()),
        startThread: async (projectRef, requestId) => {
          const started = await handleNewThread(projectRef, {
            historyState: { lazurioOpen: requestId },
          });
          if (started === null) return null;
          targets.set(started.draftId, { kind: "draft", draftId: started.draftId });
          return { key: started.draftId };
        },
        navigate: (href, requestId, replace) =>
          router.navigate({ href, replace, state: { lazurioOpen: requestId } as never }),
        isValidTarget: (key, id) => isValidTarget(targets.get(key), id),
      });
    }
    // A push or replace carrying an order's mark is that order's own move; any other move,
    // Back and Forward included, is the person's.
    const unsubscribeHistory =
      requests === null
        ? () => {}
        : router.history.subscribe(({ location, action }) => {
            const mark = (location.state as { readonly lazurioOpen?: unknown } | undefined)
              ?.lazurioOpen;
            const own =
              (action.type === "PUSH" || action.type === "REPLACE") && typeof mark === "number";
            requests?.historyMoved(own ? mark : null);
          });
    linkRef.current = link;
    requestsRef.current = requests;
    link?.report(shownRef.current.environmentId);
    return () => {
      unsubscribeHistory();
      requests?.dispose();
      link?.dispose();
      linkRef.current = null;
      requestsRef.current = null;
    };
  }, [router]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells Lazurio App which Environment the shown thread belongs to
  useEffect(() => {
    shownRef.current = { target, environmentId };
    const key = keyOf(target);
    if (key !== null && target !== null) targetsRef.current.set(key, target);
    linkRef.current?.report(environmentId);
    requestsRef.current?.shownChanged();
  }, [target, environmentId]);

  return null;
}
