import { useAtomValue } from "@effect/atom-react";
import { type RpcSession, hostedMessageAction } from "@t3tools/client-runtime/rpc";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type HostedChatActions,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { isHostedChat } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession, readEnvironmentScope } from "../state/session";
import { environmentServerConfigsAtom } from "../state/server";

const ordinary = Atom.make<RpcSession | null>(null);
const liveSocket = Atom.family((id: EnvironmentId) =>
  isHostedChat
    ? Atom.make((get) => {
        const result = get(environmentSession.transportSessionAtom(id));
        return AsyncResult.isSuccess(result) ? Option.getOrNull(result.value) : null;
      })
    : ordinary,
);

export function readHostedSocket(id: EnvironmentId) {
  return appAtomRegistry.get(liveSocket(id));
}
const empty = () => undefined;
const subscribeEmpty = () => empty;

export function useHostedActions(id: EnvironmentId) {
  const socket = useAtomValue(liveSocket(id));
  return useSyncExternalStore(
    socket?.hostedChat?.subscribe ?? subscribeEmpty,
    socket?.hostedChat?.read ?? empty,
  );
}

export function canStartTurn(id: EnvironmentId) {
  return isHostedChat
    ? readHostedSocket(id)?.hostedChat?.read() !== undefined
    : readEnvironmentScope(id, AuthOrchestrationOperateScope);
}

export function canSendOn(
  owner: RpcSession | null,
  id: EnvironmentId,
  launch: boolean,
  text: string,
  attachments: number,
) {
  if (!isHostedChat) return readEnvironmentScope(id, AuthOrchestrationOperateScope);
  return (
    !!owner &&
    owner === readHostedSocket(id) &&
    owner.hostedChat?.read()?.[hostedMessageAction(launch, text, attachments)] === true
  );
}

export function watchHostedSocket(id: EnvironmentId, owner: RpcSession, check: () => void) {
  const stop = appAtomRegistry.subscribe(liveSocket(id), check);
  const unsubscribe = owner.hostedChat?.subscribe(check);
  return () => {
    stop();
    unsubscribe?.();
  };
}

export const hostedSidebarActions = Atom.make((get) => {
  if (!isHostedChat) return null;
  const actions = new Map<EnvironmentId, HostedChatActions | undefined>();
  for (const id of get(environmentServerConfigsAtom).keys()) {
    const chat = get(liveSocket(id))?.hostedChat;
    if (!chat) continue;
    actions.set(id, chat.read());
    get.addFinalizer(chat.subscribe(() => get.refreshSelf()));
  }
  return actions;
});
