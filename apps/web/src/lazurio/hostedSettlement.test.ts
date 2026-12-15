import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { useThreadActions } from "../hooks/useThreadActions";
import { undoLatestThreadAction, useThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { announce } from "../lib/announce";
import { threadEnvironment } from "../state/threads";

const a = { environmentId: EnvironmentId.make("a"), threadId: ThreadId.make("same") };
const b = { ...a, environmentId: EnvironmentId.make("b") };
const ok = { _tag: "Success" as const, value: undefined };
const fixture = vi.hoisted(() => ({
  settle: vi.fn(),
  unsettle: vi.fn(),
  shell: vi.fn(),
  owners: new Map<string, object>(),
  watchers: new Set<() => void>(),
}));
vi.mock("../connection/runtime", async (original) => ({
  ...(await original<typeof import("../connection/runtime")>()),
  isHostedChat: true,
}));
vi.mock("./hostedActions", () => ({
  readHostedSocket: (id: string) => fixture.owners.get(id),
  watchHostedSocket: (_id: string, _owner: unknown, callback: () => void) => {
    fixture.watchers.add(callback);
    return () => fixture.watchers.delete(callback);
  },
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: fixture.shell,
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === threadEnvironment.settle
      ? fixture.settle
      : command === threadEnvironment.unsettle
        ? fixture.unsettle
        : vi.fn(() => {
            throw Error("Unexpected side action");
          }),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({}) }));
vi.mock("../hooks/useSettings", () => ({ useClientSettings: () => false }));
vi.mock("../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("../composerDraftStore", () => ({ useComposerDraftStore: () => vi.fn() }));
vi.mock("../terminalUiStateStore", () => ({ useTerminalUiStateStore: () => vi.fn() }));
vi.mock("../uiStateStore", () => ({ useUiStateStore: () => vi.fn() }));
vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));
vi.mock("../components/ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: vi.fn(),
}));

const notice = () => useThreadUndoNotice.getState().notice;
function connect(
  target: typeof a,
  actions: { settle: boolean; unsettle?: boolean } = { settle: true, unsettle: true },
) {
  fixture.owners.set(target.environmentId, { hostedChat: { read: () => actions } });
  for (const check of fixture.watchers) check();
}

beforeEach(() => {
  vi.useFakeTimers();
  fixture.settle.mockReset().mockResolvedValue(ok);
  fixture.unsettle.mockReset().mockResolvedValue(ok);
  fixture.shell.mockReset().mockReturnValue({ unsettledAt: null });
  connect(a);
  connect(b);
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  expect(fixture.watchers.size).toBe(0);
});

describe("hosted settlement receipts", () => {
  it.each([{ settle: true }, { settle: true, unsettle: false }])(
    "requires a way back with %o",
    async (actions) => {
      connect(a, actions);
      const api = useThreadActions();
      expect((await api.settleThread(a))._tag).toBe("Failure");
      expect((await api.unsettleThreadFromRow(a))._tag).toBe("Failure");
      expect(fixture.settle).not.toHaveBeenCalled();
      expect(fixture.unsettle).not.toHaveBeenCalled();
    },
  );

  it.each([
    null,
    { pinnedAt: "2026-01-01" },
    { activeOrderKey: "a0" },
    { snoozedUntil: "2030-01-01T10:00:00Z" },
  ])("leaves only a fresh row action for %o", async (shell) => {
    const api = useThreadActions();
    await api.settleThread(b);
    fixture.shell.mockReturnValue(shell);
    await api.settleThread(a);
    expect(notice()).toBeNull();
    expect(undoLatestThreadAction()).toBe(false);
    connect(a, { settle: false, unsettle: true });
    expect((await api.unsettleThreadFromRow(a))._tag).toBe("Success");
    expect(fixture.unsettle).toHaveBeenCalledExactlyOnceWith({
      environmentId: a.environmentId,
      input: { threadId: a.threadId, reason: "user" },
      hostedCurrent: expect.any(Function),
    });
  });

  it("does not grant the ordinary menu a hosted row permission", async () => {
    expect((await useThreadActions().unsettleThread(a))._tag).toBe("Failure");
    expect(fixture.unsettle).not.toHaveBeenCalled();
  });

  it("waits for all receipts and restores the captured anchors once across hook instances", async () => {
    const stamp = "2026-01-01T00:00:00.000Z";
    const pending = Promise.withResolvers<typeof ok>();
    fixture.settle.mockReturnValueOnce(pending.promise);
    const first = useThreadActions().settleThread(a);
    fixture.shell.mockReturnValue({ unsettledAt: stamp });
    await useThreadActions().settleThread(b);
    expect(notice()).toBeNull();
    pending.resolve(ok);
    await first;
    expect(notice()?.count).toBe(2);
    const click = notice()!.undo;
    expect(undoLatestThreadAction()).toBe(true);
    await click();
    await vi.advanceTimersByTimeAsync(0);
    expect(
      fixture.unsettle.mock.calls.map(([{ environmentId, input }]) => [environmentId, input]),
    ).toEqual([
      ["a", { threadId: a.threadId, reason: "user", restoreUnsettledAt: null }],
      ["b", { threadId: b.threadId, reason: "user", restoreUnsettledAt: stamp }],
    ]);
  });

  it("rejects a late settle receipt on a replacement and never invites a partial undo", async () => {
    const pending = Promise.withResolvers<typeof ok>();
    fixture.settle.mockReturnValueOnce(pending.promise);
    const api = useThreadActions();
    const first = api.settleThread(a);
    await api.settleThread(b);
    connect(a);
    pending.resolve(ok);
    expect((await first)._tag).toBe("Failure");
    expect(notice()).toBeNull();
    expect(undoLatestThreadAction()).toBe(false);
    expect(fixture.unsettle).not.toHaveBeenCalled();
    expect((await api.unsettleThreadFromRow(b))._tag).toBe("Success");
  });

  it("withdraws an old click and shortcut together and accepts only a new gesture", async () => {
    const api = useThreadActions();
    await api.settleThread(a);
    const single = notice()!;
    await api.settleThread(b);
    const group = notice()!;
    await single.undo();
    expect(group.count).toBe(2);
    connect(b);
    await group.undo();
    expect(undoLatestThreadAction()).toBe(false);
    expect(fixture.unsettle).not.toHaveBeenCalled();
    expect((await api.unsettleThreadFromRow(b))._tag).toBe("Success");
    expect(fixture.unsettle).toHaveBeenCalledTimes(1);
  });

  it("rechecks the whole group after waiting, without announcing partial success", async () => {
    const api = useThreadActions();
    await api.settleThread(a);
    await api.settleThread(b);
    const pending = Promise.withResolvers<typeof ok>();
    fixture.unsettle.mockReturnValueOnce(pending.promise);
    vi.mocked(announce).mockClear();
    const undo = notice()!.undo();
    const guard = fixture.unsettle.mock.calls[0]![0].hostedCurrent;
    expect(guard()).toBe(true);
    connect(b);
    expect(guard()).toBe(false);
    pending.resolve(ok);
    await undo;
    expect(fixture.unsettle).toHaveBeenCalledTimes(1);
    expect(announce).not.toHaveBeenCalled();
  });

  it("rejects a late row receipt even with identical target ids", async () => {
    const api = useThreadActions();
    const pending = Promise.withResolvers<typeof ok>();
    fixture.unsettle.mockReturnValueOnce(pending.promise);
    const row = api.unsettleThreadFromRow(a);
    connect(a);
    pending.resolve(ok);
    expect((await row)._tag).toBe("Failure");
    expect(fixture.unsettle.mock.calls[0]![0].hostedCurrent()).toBe(false);
    expect((await api.unsettleThreadFromRow(a))._tag).toBe("Success");
  });
});
