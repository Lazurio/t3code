import {
  ORCHESTRATION_V2_WS_METHODS,
  RpcScopeAuthorization,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type HostedChatActions,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Rpc, RpcMiddleware } from "effect/rpc";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";

// Exercise the same payload-sensitive middleware as a real call, without its
// analytics callback, instrumentation, handler, or any command identifiers.
export const hostedChatActions = Effect.fn("ws.hostedChatActions")(
  function* (
    scopes: ReadonlyArray<AuthEnvironmentScope>,
    metadata: Omit<Parameters<RpcScopeAuthorization["Service"]>[1], "rpc" | "payload">,
  ) {
    const authorize = yield* RpcScopeAuthorization.pipe(
      Effect.provide(RpcAuthorization.layer(scopes)),
    );
    const allowed = (
      method: keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      payload: unknown,
    ) => {
      const rpc = WsRpcGroup.requests.get(method);
      if (!rpc) return Effect.die("Missing hosted Chat RPC");
      return authorize(Effect.succeed({} as RpcMiddleware.SuccessValue), {
        ...metadata,
        // RpcServer erases the middleware service types at the same dispatch boundary.
        rpc: rpc as unknown as Rpc.AnyWithProps,
        payload,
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
      unsettle: yield* allowed(dispatchCommand, { type: "thread.unsettle", reason: "user" }),
      upload: yield* allowed(WS_METHODS.attachmentsCreateUploadUrl, {}),
      persist: yield* allowed(WS_METHODS.assetsPersistChatAttachments, {}),
      deleteAttachment: yield* allowed(WS_METHODS.attachmentsDelete, {}),
    } satisfies HostedChatActions;
  },
  Effect.catchDefect(() => Effect.undefined),
);
