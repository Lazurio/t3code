import { describe, expect, it, vi } from "vite-plus/test";

import {
  beginSend,
  clearSendAttempt,
  clearSendNotice,
  endSend,
  getOrCreateSendAttempt,
  hasPendingSendAttempt,
  isSending,
  pendingAttemptsOf,
  pruneSendAttempts,
  sendAttemptKey,
  sendNoticeOf,
  sendProgressOf,
  setSendNotice,
  subscribeSending,
  updateSendProgress,
} from "./controlPlaneSending";

describe("the Control Plane form's send guard", () => {
  it("lets one send run per thread, also for a form mounted again meanwhile", () => {
    expect(beginSend("env:buddy")).toBe(true);
    // A form mounted again (another tab and back) asks the same guard and is refused.
    expect(isSending("env:buddy")).toBe(true);
    expect(beginSend("env:buddy")).toBe(false);
    expect(beginSend("env:other")).toBe(true);
    endSend("env:buddy");
    expect(beginSend("env:buddy")).toBe(true);
    endSend("env:buddy");
    endSend("env:other");
  });

  it("tracks batch progress and persistent send notices per thread across remounts", () => {
    const listener = vi.fn();
    const stop = subscribeSending(listener);
    try {
      expect(beginSend("env:batch", 3, 5)).toBe(true);
      expect(sendProgressOf("env:batch")).toEqual({
        sentMessages: 0,
        totalMessages: 3,
        sentAnswers: 0,
        totalAnswers: 5,
      });
      updateSendProgress("env:batch", 1, 1);
      expect(sendProgressOf("env:batch")).toEqual({
        sentMessages: 1,
        totalMessages: 3,
        sentAnswers: 1,
        totalAnswers: 5,
      });
      setSendNotice("env:batch", {
        kind: "failed",
        queueBlocked: true,
        deliveredMessages: 1,
        totalMessages: 3,
        deliveredAnswers: 1,
        remainingAnswers: 4,
        remainingMessages: 2,
      });
      endSend("env:batch");
      expect(sendProgressOf("env:batch")).toBeNull();
      expect(sendNoticeOf("env:batch")).toMatchObject({
        kind: "failed",
        queueBlocked: true,
        deliveredMessages: 1,
        remainingAnswers: 4,
      });
      expect(sendNoticeOf("env:other")).toBeNull();
      setSendNotice("env:batch", {
        kind: "unconfirmed",
        deliveredMessages: 1,
        totalMessages: 3,
        deliveredAnswers: 1,
        remainingAnswers: 4,
        remainingMessages: 2,
      });
      expect(sendNoticeOf("env:batch")).toMatchObject({
        kind: "unconfirmed",
        deliveredMessages: 1,
        remainingAnswers: 4,
      });
      // Starting the next retry clears the previous notice.
      expect(beginSend("env:batch", 2, 4)).toBe(true);
      expect(sendNoticeOf("env:batch")).toBeNull();
      endSend("env:batch");
      setSendNotice("env:batch", { kind: "sent", totalMessages: 2, totalAnswers: 4 });
      clearSendNotice("env:batch");
      expect(sendNoticeOf("env:batch")).toBeNull();
      expect(listener).toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("persists commandId and messageId per semantic attempt key and prunes closed or changed items", () => {
    const thread = "env:attempts-unit";
    const key1 = sendAttemptKey({
      ids: ["s1"],
      drafts: { s1: { digest: "ds1" } },
      said: { s1: "- [s1] Krok: Schválit nevratný krok (otisk ds1)." },
    });
    const key1SameDigest = sendAttemptKey({
      ids: ["s1"],
      drafts: { s1: { digest: "ds1" } },
      said: { s1: "- [s1] Krok: Schválit nevratný krok (otisk ds1)." },
    });
    const key1ChangedDigest = sendAttemptKey({
      ids: ["s1"],
      drafts: { s1: { digest: "ds1-v2" } },
      said: { s1: "- [s1] Krok: Schválit nevratný krok (otisk ds1-v2)." },
    });
    expect(key1).toBe(key1SameDigest);
    expect(key1).not.toBe(key1ChangedDigest);

    let seq = 0;
    const makeAttempt = (digests: Readonly<Record<string, string>>) => () => {
      seq += 1;
      return {
        commandId: `cmd-${seq}`,
        messageId: `msg-${seq}`,
        digests,
      };
    };

    const first = getOrCreateSendAttempt(thread, key1, makeAttempt({ s1: "ds1" }));
    const reused = getOrCreateSendAttempt(thread, key1, makeAttempt({ s1: "ds1" }));
    expect(reused).toEqual(first);
    expect(seq).toBe(1);
    expect(hasPendingSendAttempt(thread, key1)).toBe(true);
    expect(pendingAttemptsOf(thread)[key1]).toEqual(first);

    // Pruning while s1 still has digest ds1 keeps the attempt intact.
    pruneSendAttempts(thread, { s1: "ds1", h1: "dh1" });
    expect(hasPendingSendAttempt(thread, key1)).toBe(true);

    // Pruning once s1's digest changes drops the stale attempt so a changed step gets a fresh id.
    pruneSendAttempts(thread, { s1: "ds1-v2" });
    expect(hasPendingSendAttempt(thread, key1)).toBe(false);

    const fresh = getOrCreateSendAttempt(thread, key1ChangedDigest, makeAttempt({ s1: "ds1-v2" }));
    expect(fresh.commandId).not.toBe(first.commandId);
    expect(fresh.messageId).not.toBe(first.messageId);
    clearSendAttempt(thread, key1ChangedDigest);
    expect(hasPendingSendAttempt(thread, key1ChangedDigest)).toBe(false);
    expect(pendingAttemptsOf(thread)).toEqual({});
  });
});
