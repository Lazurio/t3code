import { describe, expect, it, vi } from "vite-plus/test";

import {
  beginSend,
  clearSendNotice,
  endSend,
  isSending,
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
      // Starting the next retry clears the previous failure notice.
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
});
