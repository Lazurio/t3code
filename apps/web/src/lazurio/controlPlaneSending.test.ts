import {
  CommandId,
  EnvironmentAuthorizationError,
  OrchestrationV2DispatchCommandError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  __resetSendStateForTests,
  attemptsForDigests,
  beginSend,
  clearSendAttempt,
  clearSendNotice,
  endSend,
  isDefiniteRejection,
  isExactAttemptMatch,
  isQueueBlockedFailure,
  isSending,
  pendingAttemptsOf,
  projectionHasMessageId,
  pruneSendAttempts,
  recordSendAttempt,
  sendNoticeOf,
  sendProgressOf,
  setSendNotice,
  subscribeSending,
  updateSendProgress,
} from "./controlPlaneSending";

const encodeDispatchError = Schema.encodeSync(OrchestrationV2DispatchCommandError);
const decodeDispatchError = Schema.decodeSync(OrchestrationV2DispatchCommandError);

class MockRejectedError extends Schema.TaggedError<MockRejectedError>()(
  "OrchestratorCommandRejectedError",
  { message: Schema.String },
) {}
class MockPreviouslyRejectedError extends Schema.TaggedError<MockPreviouslyRejectedError>()(
  "OrchestratorCommandPreviouslyRejectedError",
  { message: Schema.String },
) {}
class MockGenericDispatchError extends Schema.TaggedError<MockGenericDispatchError>()(
  "OrchestratorDispatchError",
  { message: Schema.String },
) {}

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

  it("distinguishes provable pre-commit rejections from post-commit or ambiguous dispatch errors", () => {
    // Wire-decoded OrchestrationV2DispatchCommandError wrapping OrchestratorDispatchError (which
    // can happen after commitCommand) MUST remain unconfirmed, never a definite rejection.
    const postCommitWire = decodeDispatchError(
      encodeDispatchError(
        new OrchestrationV2DispatchCommandError({
          commandId: CommandId.make("cmd-post-commit"),
          commandType: "message.dispatch",
          message: "Failed to offer delegated completion deliveries",
          cause: new MockGenericDispatchError({ message: "post-commit offer failed" }),
        }),
      ),
    );
    expect(isDefiniteRejection(AsyncResult.failure(Cause.fail(postCommitWire)))).toBe(false);

    // Generic OrchestrationV2DispatchCommandError without a provable pre-commit cause stays unconfirmed.
    const bareWrapper = new OrchestrationV2DispatchCommandError({
      commandId: CommandId.make("cmd-bare"),
      commandType: "message.dispatch",
      message: "Failed to dispatch orchestration V2 command",
    });
    expect(isDefiniteRejection(AsyncResult.failure(Cause.fail(bareWrapper)))).toBe(false);

    // Wire-decoded OrchestratorCommandRejectedError proves pre-commit refusal.
    const rejectedWire = decodeDispatchError(
      encodeDispatchError(
        new OrchestrationV2DispatchCommandError({
          commandId: CommandId.make("cmd-rejected"),
          commandType: "message.dispatch",
          message: "Command rejected before commit",
          cause: new MockRejectedError({ message: "queue rejected" }),
        }),
      ),
    );
    expect(isDefiniteRejection(AsyncResult.failure(Cause.fail(rejectedWire)))).toBe(true);

    // Wire-decoded OrchestratorCommandPreviouslyRejectedError proves receipt status === "rejected"
    // and preserves queue-blocked wording from detail.
    const previouslyRejectedWire = decodeDispatchError(
      encodeDispatchError(
        new OrchestrationV2DispatchCommandError({
          commandId: CommandId.make("cmd-prev-rejected"),
          commandType: "message.dispatch",
          message: "Provider cannot queue messages behind an active run.",
          detail: "Provider cannot queue messages behind an active run.",
          cause: new MockPreviouslyRejectedError({ message: "Previously rejected." }),
        }),
      ),
    );
    const prevFailure = AsyncResult.failure(Cause.fail(previouslyRejectedWire));
    expect(isDefiniteRejection(prevFailure)).toBe(true);
    expect(isQueueBlockedFailure(prevFailure)).toBe(true);

    // Pre-dispatch authorization refusal is also a provable rejection.
    const authFailure = AsyncResult.failure(
      Cause.fail(
        new EnvironmentAuthorizationError({
          message: "Missing required scope",
          requiredScope: "orchestration:operate",
        }),
      ),
    );
    expect(isDefiniteRejection(authFailure)).toBe(true);

    // Lost transport / timeout / interrupt are never definite rejections.
    expect(
      isDefiniteRejection(
        AsyncResult.failure(Cause.fail(new Error("Host did not confirm within 60 seconds."))),
      ),
    ).toBe(false);
    expect(isDefiniteRejection(AsyncResult.failure(Cause.interrupt(1)))).toBe(false);
  });

  it("tracks unresolved attempts by item (id, digest), detects edited answers, and prunes only settled or changed items", () => {
    const thread = "env:attempts-unit";
    __resetSendStateForTests(thread);
    const originalAttempt = {
      commandId: "cmd-1",
      messageId: "msg-1",
      text: "Odpovědi z Control Plane (revize r1, r1):\n- [s1] Krok: Schválit (otisk ds1).\n  Vlastní text: Poznámka A",
      ids: ["s1"],
      said: { s1: "- [s1] Krok: Schválit (otisk ds1).\n  Vlastní text: Poznámka A" },
      drafts: {
        s1: {
          digest: "ds1",
          value: { kind: "irreversible" as const, choice: "approve" as const },
          own: "Poznámka A",
        },
      },
      digests: { s1: "ds1" },
    };
    recordSendAttempt(thread, originalAttempt);

    // Exact match (even if outer revision changes) allows reusing the exact original commandId.
    const overlapping = attemptsForDigests(pendingAttemptsOf(thread), { s1: "ds1" });
    expect(overlapping).toEqual([originalAttempt]);
    expect(
      isExactAttemptMatch(overlapping[0]!, {
        ids: ["s1"],
        drafts: originalAttempt.drafts,
        said: originalAttempt.said,
      }),
    ).toBe(true);

    // Editing the note keeps the same (s1, ds1) overlap so it cannot silently allocate a second id.
    expect(
      isExactAttemptMatch(overlapping[0]!, {
        ids: ["s1"],
        drafts: {
          s1: {
            digest: "ds1",
            value: { kind: "irreversible" as const, choice: "approve" as const },
            own: "Poznámka B",
          },
        },
        said: { s1: "- [s1] Krok: Schválit (otisk ds1).\n  Vlastní text: Poznámka B" },
      }),
    ).toBe(false);

    // Pruning while (s1, ds1) stays open & unpersisted retains the attempt.
    pruneSendAttempts(thread, { s1: "ds1", h1: "dh1" });
    expect(pendingAttemptsOf(thread)).toEqual([originalAttempt]);

    // Pruning once s1's digest changes (or s1 is durably persisted in sent / closed) removes it.
    pruneSendAttempts(thread, { s1: "ds1-v2" });
    expect(pendingAttemptsOf(thread)).toEqual([]);

    expect(recordSendAttempt(thread, originalAttempt)).toBe(true);
    clearSendAttempt(thread, "cmd-1");
    expect(pendingAttemptsOf(thread)).toEqual([]);
  });

  it("refuses recordSendAttempt without mutating memory when localStorage throws, and checks live projections read-only", () => {
    const thread = "env:attempts-storage-fail";
    __resetSendStateForTests(thread);
    const attempt = {
      commandId: "cmd-quota",
      messageId: "msg-quota",
      text: "Odpovědi z Control Plane:\n- [s1] Schválit",
      ids: ["s1"],
      said: { s1: "- [s1] Schválit" },
      drafts: {
        s1: { digest: "ds1", value: { kind: "irreversible" as const, choice: "approve" as const } },
      },
      digests: { s1: "ds1" },
    };
    const originalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
        removeItem: () => {},
      },
    });
    try {
      expect(recordSendAttempt(thread, attempt)).toBe(false);
      expect(pendingAttemptsOf(thread)).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: originalStorage,
      });
    }

    expect(projectionHasMessageId({ messages: [{ id: "msg-quota" }], runs: [] }, "msg-quota")).toBe(
      true,
    );
    expect(
      projectionHasMessageId({ messages: [], runs: [{ userMessageId: "msg-quota" }] }, "msg-quota"),
    ).toBe(true);
    expect(
      projectionHasMessageId(
        { messages: [{ id: "other" }], runs: [{ userMessageId: "other" }] },
        "msg-quota",
      ),
    ).toBe(false);
  });
});
