import {
  ORCHESTRATION_V2_WS_METHODS,
  RpcScopeAuthorization,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type HostedChatActions,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { RpcMiddleware } from "effect/rpc";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";

// Exercise the same payload-sensitive middleware as a real call, without its
// analytics callback, instrumentation, handler, or any command identifiers.
export const hostedChatActions = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  metadata: Omit<Parameters<RpcScopeAuthorization["Service"]>[1], "rpc" | "payload">,
) => Effect.gen(function* () {
  const authorize = yield* RpcScopeAuthorization;
  const allowed = (method: string, payload: unknown) => {
    const rpc = WsRpcGroup.requests.get(method);
    if (!rpc) return Effect.die("Missing hosted Chat RPC");
    return authorize(Effect.succeed({} as RpcMiddleware.SuccessValue), {
      ...metadata, rpc, payload,
    }).pipe(Effect.isSuccess);
  };
  const { dispatchCommand, launchThread } = ORCHESTRATION_V2_WS_METHODS;
  const message = { text: "message", attachments: [] };
  const logout = { text: "/logout", attachments: [] };
  return {
    create: yield* allowed(dispatchCommand, { type: "thread.create" }),
    launch: yield* allowed(launchThread, {}),
    launchMessage: yield* allowed(launchThread, { initialMessage: message }),
    launchSignOut: yield* allowed(launchThread, { initialMessage: logout }),
    send: yield* allowed(dispatchCommand, { type: "message.dispatch", ...message }),
    sendSignOut: yield* allowed(dispatchCommand, { type: "message.dispatch", ...logout }),
    settle: yield* allowed(dispatchCommand, { type: "thread.settle" }),
    upload: yield* allowed(WS_METHODS.attachmentsCreateUploadUrl, {}),
    persist: yield* allowed(WS_METHODS.assetsPersistChatAttachments, {}),
    deleteAttachment: yield* allowed(WS_METHODS.attachmentsDelete, {}),
  } satisfies HostedChatActions;
}).pipe(
  Effect.provide(RpcAuthorization.layer(scopes)),
  Effect.catchDefect(() => Effect.undefined),
);
