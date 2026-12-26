import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { createOpenRequests, type ShownPlace } from "./desktopHostOpenRequests";

// The contract over the real router: its history marks, its Back, and "the latest navigation
// wins" are what the fence and the original thread rest on. The rest of Chat is reduced.
function makeChat() {
  const stalls = new Map<
    string,
    { readonly promise: Promise<void>; readonly entered: () => void }
  >();
  const root = createRootRoute({
    beforeLoad: async ({ location }) => {
      const stalled = stalls.get(location.pathname);
      stalled?.entered();
      await stalled?.promise;
    },
  });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const thread = createRoute({ getParentRoute: () => chat, path: "/t/$threadId" });
  const draft = createRoute({ getParentRoute: () => chat, path: "/draft/$draftId" });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([thread, draft])]),
    history: createMemoryHistory({ initialEntries: ["/t/a"] }),
  });
  const environmentOf = (key: string) => (key === "a" || key === "a2" ? "env-a" : "env-b");
  const shown = (): ShownPlace => {
    const last = router.stores.matches.get().at(-1);
    const params = (last?.params ?? {}) as { threadId?: string; draftId?: string };
    const key = params.threadId ?? params.draftId ?? null;
    return {
      key,
      environmentId: key === null ? null : environmentOf(key),
      href: router.stores.resolvedLocation.get()?.href ?? router.stores.location.get().href,
    };
  };
  const answers: string[] = [];
  let drafts = 0;
  const requests = createOpenRequests<string>({
    answer: (answer) => answers.push(`${answer.kind}(${answer.requestId})`),
    isHosted: () => true,
    shown,
    settled: () => router.stores.pendingMatches.get().length === 0,
    findProject: () => ({ kind: "found", project: "project-b" }),
    subscribeProjects: () => () => {},
    startThread: async (_project, requestId) => {
      drafts += 1;
      const key = `b${drafts}`;
      await router.navigate({
        to: "/draft/$draftId",
        params: { draftId: key },
        state: { lazurioOpen: requestId } as never,
      });
      return { key };
    },
    navigate: (href, requestId, replace) =>
      router.navigate({ href, replace, state: { lazurioOpen: requestId } as never }),
    isValidTarget: () => true,
  });
  // As the mounted app's Transitioner does: a history move loads its route.
  router.history.subscribe(() => {
    void router.load();
  });
  router.history.subscribe(({ location, action }) => {
    const mark = (location.state as { lazurioOpen?: unknown } | undefined)?.lazurioOpen;
    const own = (action.type === "PUSH" || action.type === "REPLACE") && typeof mark === "number";
    requests.historyMoved(own ? mark : null);
  });
  // A navigation to the path stops in its load until released; reached says it got there.
  const stall = (pathname: string) => {
    let open = () => {};
    let entered = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    stalls.set(pathname, { promise, entered });
    return {
      reached,
      release: () => {
        stalls.delete(pathname);
        open();
      },
    };
  };
  const microtasks = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };
  // React's effect on the rendered route, once every load the router started has ended.
  const rendered = async () => {
    await microtasks();
    for (let load = router.latestLoadPromise; load !== undefined; load = router.latestLoadPromise) {
      await load;
      await microtasks();
    }
    requests.shownChanged();
    await microtasks();
  };
  return { router, requests, answers, shown, stall, rendered };
}

describe("Chat's side of the open contract over the real router", () => {
  it("fences a stalled navigation: B never shows, A stays, with nothing deleted", async () => {
    const chat = makeChat();
    await chat.router.load();
    const stalled = chat.stall("/draft/b1");
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: "env-b" });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await stalled.reached;
    expect(chat.shown().key).toBe("a");
    chat.requests.order({ kind: "cancel", requestId: 1 });
    stalled.release();
    await chat.rendered();
    expect(chat.shown().key).toBe("a");
    expect(chat.answers).toEqual(["ready(1)", "cancelled(1)"]);
  });

  it("returns to the original thread once after a late B the app cancelled", async () => {
    const chat = makeChat();
    await chat.router.load();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: "env-b" });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.rendered();
    expect(chat.shown().key).toBe("b1");
    chat.requests.order({ kind: "cancel", requestId: 1 });
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: "env-a" });
    chat.requests.order({ kind: "commit", requestId: 2 });
    await chat.rendered();
    expect(chat.shown().key).toBe("a");
    expect(chat.answers).toEqual([
      "ready(1)",
      "opened(1)",
      "cancelled(1)",
      "ready(2)",
      "opened(2)",
    ]);
  });

  it("counts the person's Back as a move: no original thread after it", async () => {
    const chat = makeChat();
    await chat.router.load();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: "env-b" });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.rendered();
    // Back to A and Forward to B1 again: the entries carry the order's mark, the moves do not.
    chat.router.history.back();
    await chat.rendered();
    chat.router.history.forward();
    await chat.rendered();
    expect(chat.shown().key).toBe("b1");
    chat.requests.order({ kind: "cancel", requestId: 1 });
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: "env-a" });
    chat.requests.order({ kind: "commit", requestId: 2 });
    await chat.rendered();
    expect(chat.shown().key).toBe("b2");
  });
});
