import { installLazurioRemoteDesktopBridge } from "./lazurio/remoteDesktopBridge";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Install the narrow remote-only DesktopBridge adapter before main/env evaluate isElectron.
function bootApp(): Promise<unknown> {
  try {
    installLazurioRemoteDesktopBridge();
  } catch (error: unknown) {
    showBootError(error);
    return Promise.resolve();
  }

  // Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
  return import("./main")
    .then(({ startup }) => startup)
    .catch((error: unknown) => {
      if (!chunkLoadState.reloadScheduled) showBootError(error);
    });
}

export const boot = bootApp();
