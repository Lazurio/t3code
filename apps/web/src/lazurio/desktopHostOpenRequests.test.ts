import { describe, expect, it } from "vite-plus/test";

import {
  createOpenRequests,
  type HostOpenAnswer,
  type ProjectSearch,
  type ShownPlace,
} from "./desktopHostOpenRequests";

const A = "env-a";
const B = "env-b";
const C = "env-c";

// A Chat reduced to what the contract reads: the shown place, its targets, its projects and its
// navigations, which settle only when the test says so.
function makeChat() {
  const places = new Map<string, ShownPlace>([
    ["thread-a", { key: "thread-a", environmentId: A, href: "/a/thread-a" }],
    ["thread-a2", { key: "thread-a2", environmentId: A, href: "/a/thread-a2" }],
    ["thread-b2", { key: "thread-b2", environmentId: B, href: "/b/thread-b2" }],
  ]);
  const valid = new Set(["thread-a", "thread-a2", "thread-b2"]);
  const hosted = new Set([A, B, C]);
  const projects = new Map<string, ProjectSearch<string>>([
    [A, { kind: "found", project: "project-a" }],
    [B, { kind: "found", project: "project-b" }],
    [C, { kind: "wait" }],
  ]);
  const answers: string[] = [];
  const writes: string[] = [];
  const navigations: string[] = [];
  let shown = places.get("thread-a") as ShownPlace;
  let pending: { readonly place: ShownPlace; readonly resolve: () => void } | null = null;
  let projectListener: (() => void) | null = null;
  let drafts = 0;

  const requests = createOpenRequests<string>({
    answer: (answer: HostOpenAnswer) => answers.push(`${answer.kind}(${answer.requestId})`),
    isHosted: (id) => hosted.has(id),
    shown: () => shown,
    settled: () => pending === null,
    findProject: (id) => projects.get(id) ?? { kind: "failed" },
    subscribeProjects: (listener) => {
      projectListener = listener;
      return () => {
        if (projectListener === listener) projectListener = null;
      };
    },
    startThread: (project, requestId) => {
      drafts += 1;
      const key = `draft-${drafts}`;
      const environmentId = project === "project-a" ? A : project === "project-b" ? B : C;
      places.set(key, { key, environmentId, href: `/draft/${key}` });
      valid.add(key);
      writes.push(`${key}@${environmentId}`);
      return go(`/draft/${key}`, key, requestId, false).then(() => ({ key }));
    },
    navigate: (href, requestId, replace) => {
      const key = [...places.values()].find((place) => place.href === href)?.key ?? href;
      return go(href, key, requestId, replace);
    },
    isValidTarget: (key, environmentId) =>
      valid.has(key) && places.get(key)?.environmentId === environmentId,
  });

  // Chat's own navigation: its history moves at once (marked), the view only when it settles.
  // The latest navigation wins, as the router's does.
  function go(href: string, key: string, requestId: number, replace: boolean) {
    navigations.push(`${replace ? "replace" : "push"} ${href}`);
    requests.historyMoved(requestId);
    return new Promise<void>((resolve) => {
      pending = {
        place: places.get(key) as ShownPlace,
        resolve: () => {
          resolve();
        },
      };
    });
  }

  return {
    requests,
    answers,
    writes,
    navigations,
    hosted,
    valid,
    projects,
    shownKey: () => shown.key,
    /** The latest pending navigation shows; earlier ones never do. */
    settle: async () => {
      const done = pending;
      if (done === null) return;
      pending = null;
      shown = done.place;
      requests.shownChanged();
      done.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
    /** The person's own move, Back included: a foreign history move. */
    personMoves: (key: string) => {
      requests.historyMoved(null);
      pending = null;
      shown = places.get(key) as ShownPlace;
      requests.shownChanged();
    },
    projectsArrive: () => projectListener?.(),
    flush: async () => {
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

async function lateB(chat: ReturnType<typeof makeChat>) {
  // A -> B: B shows and opened(1) goes, but the app's deadline passed and its cancel comes after.
  chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
  chat.requests.order({ kind: "commit", requestId: 1 });
  await chat.flush();
  await chat.settle();
  chat.requests.order({ kind: "cancel", requestId: 1 });
}

describe("Chat's side of the open contract", () => {
  it("prepares without writing, writes once at commit, and says opened only when it shows", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
    expect(chat.answers).toEqual(["ready(1)"]);
    expect(chat.writes).toEqual([]);
    chat.requests.order({ kind: "commit", requestId: 1 });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    expect(chat.writes).toEqual(["draft-1@env-b"]);
    // The navigation's promise is no proof: only the shown target is.
    expect(chat.answers).toEqual(["ready(1)"]);
    await chat.settle();
    expect(chat.answers).toEqual(["ready(1)", "opened(1)"]);
    expect(chat.shownKey()).toBe("draft-1");
  });

  it("answers the Environment it already shows with opened, writing nothing", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: A });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    expect(chat.answers).toEqual(["ready(1)", "opened(1)"]);
    expect(chat.writes).toEqual([]);
    expect(chat.navigations).toEqual([]);
  });

  it("waits for a project without a timer, and the app's cancel ends the wait", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: C });
    expect(chat.answers).toEqual([]);
    chat.requests.order({ kind: "cancel", requestId: 1 });
    chat.projects.set(C, { kind: "found", project: "project-c" });
    chat.projectsArrive();
    expect(chat.answers).toEqual(["cancelled(1)"]);
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: C });
    expect(chat.answers).toEqual(["cancelled(1)", "ready(2)"]);
  });

  it("fails without a write where it cannot open, also outside its hosted list", async () => {
    const chat = makeChat();
    chat.projects.set(B, { kind: "failed" });
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: "env-unknown" });
    expect(chat.answers).toEqual(["failed(1)", "failed(2)"]);
    expect(chat.writes).toEqual([]);
  });

  it("ends a request itself when the person moves before the commit", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
    chat.personMoves("thread-a2");
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    expect(chat.answers).toEqual(["ready(1)", "cancelled(1)"]);
    expect(chat.writes).toEqual([]);
  });

  it("confirms every cancel, also an unknown, earlier or repeated one, and only once each", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "cancel", requestId: 4 });
    chat.requests.order({ kind: "prepare", requestId: 5, environmentId: B });
    chat.requests.order({ kind: "cancel", requestId: 5 });
    chat.requests.order({ kind: "cancel", requestId: 5 });
    expect(chat.answers).toEqual(["cancelled(4)", "ready(5)", "cancelled(5)", "cancelled(5)"]);
    // A late commit of the cancelled request writes nothing.
    chat.requests.order({ kind: "commit", requestId: 5 });
    await chat.flush();
    expect(chat.writes).toEqual([]);
  });

  it("never lets an old prepare or commit revive a request or take a newer one", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: B });
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: C });
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: C });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    expect(chat.answers).toEqual(["ready(2)"]);
    expect(chat.writes).toEqual([]);
  });

  it("fences its own pending navigation on cancel: the draft stays, it never shows", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    chat.requests.order({ kind: "cancel", requestId: 1 });
    await chat.settle();
    expect(chat.shownKey()).toBe("thread-a");
    expect(chat.navigations).toEqual(["push /draft/draft-1", "replace /a/thread-a"]);
    expect(chat.writes).toEqual(["draft-1@env-b"]);
    expect(chat.answers).toEqual(["ready(1)", "cancelled(1)"]);
  });

  it("does not fence over the person's own move: A2 stays", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    chat.personMoves("thread-a2");
    chat.requests.order({ kind: "cancel", requestId: 1 });
    expect(chat.navigations).toEqual(["push /draft/draft-1"]);
    expect(chat.shownKey()).toBe("thread-a2");
  });

  it("returns to the original thread once, on the next explicit choice after a late B", async () => {
    const chat = makeChat();
    await lateB(chat);
    expect(chat.answers).toEqual(["ready(1)", "opened(1)", "cancelled(1)"]);
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: A });
    chat.requests.order({ kind: "commit", requestId: 2 });
    await chat.flush();
    await chat.settle();
    expect(chat.shownKey()).toBe("thread-a");
    expect(chat.writes).toEqual(["draft-1@env-b"]);
    expect(chat.answers.slice(3)).toEqual(["ready(2)", "opened(2)"]);
  });

  it.each([
    ["the person moved B1 -> B2 -> B1 before the cancel", "before"],
    ["the person moved after the cancel", "after"],
  ] as const)("keeps no original thread when %s", async (_name, when) => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    await chat.settle();
    if (when === "before") {
      chat.personMoves("thread-b2");
      chat.personMoves("draft-1");
    }
    chat.requests.order({ kind: "cancel", requestId: 1 });
    if (when === "after") chat.personMoves("thread-b2");
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: A });
    chat.requests.order({ kind: "commit", requestId: 2 });
    await chat.flush();
    expect(chat.writes).toEqual(["draft-1@env-b", "draft-2@env-a"]);
  });

  it("keeps no original thread after an opened in time, or after a fenced return", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    await chat.settle();
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: A });
    chat.requests.order({ kind: "commit", requestId: 2 });
    await chat.flush();
    expect(chat.writes).toEqual(["draft-1@env-b", "draft-2@env-a"]);
    // A late B, then a return that is itself fenced: the next choice of A writes.
    const late = makeChat();
    await lateB(late);
    late.requests.order({ kind: "prepare", requestId: 2, environmentId: A });
    late.requests.order({ kind: "commit", requestId: 2 });
    await late.flush();
    late.requests.order({ kind: "cancel", requestId: 2 });
    await late.settle();
    expect(late.shownKey()).toBe("draft-1");
    late.requests.order({ kind: "prepare", requestId: 3, environmentId: A });
    late.requests.order({ kind: "commit", requestId: 3 });
    await late.flush();
    expect(late.writes).toEqual(["draft-1@env-b", "draft-2@env-a"]);
  });

  it.each([
    ["it was archived", (chat: ReturnType<typeof makeChat>) => chat.valid.delete("thread-a")],
    [
      "A left the hosted list and came back",
      (chat: ReturnType<typeof makeChat>) => {
        chat.hosted.delete(A);
        chat.requests.hostedChanged();
        chat.hosted.add(A);
        chat.requests.hostedChanged();
      },
    ],
  ] as const)("keeps no original thread when %s", async (_name, change) => {
    const chat = makeChat();
    await lateB(chat);
    change(chat);
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: A });
    chat.requests.order({ kind: "commit", requestId: 2 });
    await chat.flush();
    expect(chat.writes).toEqual(["draft-1@env-b", "draft-2@env-a"]);
  });

  it("keeps no original thread when A left the list between prepare and cancel", async () => {
    const chat = makeChat();
    chat.requests.order({ kind: "prepare", requestId: 1, environmentId: B });
    chat.requests.order({ kind: "commit", requestId: 1 });
    await chat.flush();
    await chat.settle();
    chat.hosted.delete(A);
    chat.requests.hostedChanged();
    chat.hosted.add(A);
    chat.requests.hostedChanged();
    chat.requests.order({ kind: "cancel", requestId: 1 });
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: A });
    chat.requests.order({ kind: "commit", requestId: 2 });
    await chat.flush();
    expect(chat.writes).toEqual(["draft-1@env-b", "draft-2@env-a"]);
  });

  it("keeps nothing after its document goes", async () => {
    const chat = makeChat();
    await lateB(chat);
    chat.requests.dispose();
    chat.requests.order({ kind: "prepare", requestId: 2, environmentId: A });
    expect(chat.answers).toEqual(["ready(1)", "opened(1)", "cancelled(1)"]);
  });
});
