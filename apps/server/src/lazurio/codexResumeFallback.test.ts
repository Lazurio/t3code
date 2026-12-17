import * as CodexErrors from "effect-codex-app-server/errors";
import { assert, it } from "@effect/vitest";

import {
  forkParamsForRemovedModelProvider,
  isCodexModelProviderNotConfiguredError,
} from "./codexResumeFallback.ts";

it("recognizes Codex modelProviderNotConfigured errors generically by data.type or message", () => {
  const byData = new CodexErrors.CodexAppServerRequestError({
    code: -32600,
    errorMessage: "custom failure",
    data: { type: "modelProviderNotConfigured", modelProvider: "removed-custom-provider" },
  });
  assert.strictEqual(isCodexModelProviderNotConfiguredError(byData), true);

  const byMessage = new CodexErrors.CodexAppServerRequestError({
    code: -32600,
    errorMessage:
      "thread/resume failed: model provider `removed-custom-provider` is no longer configured",
  });
  assert.strictEqual(isCodexModelProviderNotConfiguredError(byMessage), true);

  const otherRequestError = new CodexErrors.CodexAppServerRequestError({
    code: -32600,
    errorMessage: "thread not found: th_123",
  });
  assert.strictEqual(isCodexModelProviderNotConfiguredError(otherRequestError), false);

  const wrongCode = new CodexErrors.CodexAppServerRequestError({
    code: -32603,
    errorMessage: "model provider is no longer configured",
  });
  assert.strictEqual(isCodexModelProviderNotConfiguredError(wrongCode), false);
  assert.strictEqual(isCodexModelProviderNotConfiguredError(new Error("other")), false);
});

it("builds thread/fork params without modelProvider while keeping threadId and runtime params", () => {
  const params = forkParamsForRemovedModelProvider("thr_old", {
    excludeTurns: true,
    cwd: "/workspace/project",
    modelProvider: "removed-custom-provider",
    model: "gpt-5.4",
  });
  assert.deepStrictEqual(params, {
    threadId: "thr_old",
    excludeTurns: true,
    cwd: "/workspace/project",
    model: "gpt-5.4",
  });
  assert.notProperty(params, "modelProvider");
});
