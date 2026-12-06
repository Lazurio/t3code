// Lazurio overlay: a managed Environment's dev stack with Buddy's window on its own origin beside
// Chat's, as on a hosted Environment: Chat at `localhost` (the dev URL) and Buddy's window at
// `127.0.0.1`, both served by one web dev server. Its own T3 home: the managed Folder would change
// every other scenario's server.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { ScenarioError } from "./shell.ts";
import { prepareHome, start } from "./start-app.ts";
import { makeState, runPromise } from "./t3.ts";

// Mirror of BASE_WEB_PORT in dev-runner.ts, as start-app.ts mirrors it.
const BASE_WEB_PORT = 5733;

export interface BuddyStack {
  /** Buddy's window: the whole page there is Buddy's surface. */
  readonly buddyOrigin: string;
  /** Chat on the same server, under another loopback name. */
  readonly chatOrigin: string;
  /** The server's environment id, which every thread link starts with. */
  readonly environmentId: string;
  readonly folder: string;
  readonly buddyFolder: string;
  /** Seeds threads and runs the app's CLI against this stack's home. */
  readonly state: ReturnType<typeof makeState>;
  /** A one-time sign-in link for `origin`, which a browser there opens once. */
  readonly pairingUrl: (origin: string) => Promise<string>;
  readonly stop: () => Promise<void>;
}

const decodeIssued = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ pairUrl: Schema.String })),
);

/**
 * Starts the stack on `name`'s own home. `buddyFolderAtStart` false makes the Buddy folder only
 * after the server started (the scenario creates it).
 */
export function startBuddyStack(input: {
  readonly name: string;
  readonly buddyFolderAtStart?: boolean;
}): Promise<BuddyStack> {
  const home = `${T3_HOME}-${input.name}`;
  const folders = `${home}-folders`;
  const folder = `${folders}/Lazurio`;
  const buddyFolder = `${folders}/Buddy`;
  const started = Promise.withResolvers<{
    readonly buddyOrigin: string;
    readonly chatOrigin: string;
    readonly env: Readonly<Record<string, string>>;
    readonly environmentId: string;
  }>();
  const run = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const net = yield* NetService.NetService;
    const node = yield* HostProcess.ExecutablePath;
    const hostEnvironment = yield* HostProcess.Environment;
    yield* prepareHome(home);
    yield* fs.remove(folders, { recursive: true, force: true });
    yield* fs.makeDirectory(folder, { recursive: true });
    if (input.buddyFolderAtStart !== false) yield* fs.makeDirectory(buddyFolder);
    const webPort = yield* net.reserveLoopbackPort();
    const buddyOrigin = `http://127.0.0.1:${webPort}`;
    const chatOrigin = `http://localhost:${webPort}`;
    const ports = ["--port", String(yield* net.reserveLoopbackPort()), "--dev-url", chatOrigin];
    const devRunner = (mode: string, args: ReadonlyArray<string>) => [
      "scripts/dev-runner.ts",
      mode,
      "--home-dir",
      home,
      "--no-seed",
      ...args,
    ];
    // Named in full: the shell that runs the scenario may be a managed Environment itself.
    const env = {
      PATH: `${path.join(home, "bin")}:${hostEnvironment.PATH ?? ""}`,
      HOME: hostEnvironment.HOME ?? "",
      ...(hostEnvironment.TMPDIR === undefined ? {} : { TMPDIR: hostEnvironment.TMPDIR }),
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
      T3CODE_PORT_OFFSET: String(webPort - BASE_WEB_PORT),
      T3CODE_LAZURIO_FOLDER: folder,
      T3CODE_LAZURIO_BUDDY_FOLDER: buddyFolder,
      T3CODE_LAZURIO_BUDDY_ORIGIN: buddyOrigin,
    };
    const listening = yield* Deferred.make<void>();
    const server = yield* start({
      cwd: APP_DIR,
      command: node,
      args: devRunner("dev:server", ports),
      env: { ...env, T3CODE_DEV_ALLOWED_ORIGINS: `${buddyOrigin},${chatOrigin}` },
      onLine: (line) =>
        /pairingUrl:/.test(line)
          ? Deferred.succeed(listening, undefined).pipe(Effect.asVoid)
          : Effect.void,
    });
    const web = yield* start({
      cwd: APP_DIR,
      command: node,
      args: devRunner("dev:web", [...ports, "--", "--host", "127.0.0.1"]),
      env,
      onLine: () => Effect.void,
    });
    const exited = Effect.raceFirst(server.exitCode, web.exitCode);
    const up = Effect.gen(function* () {
      yield* Deferred.await(listening);
      return yield* HttpClient.get(`${buddyOrigin}/.well-known/t3/environment`).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(
          HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: Schema.String })),
        ),
        Effect.map((environment) => environment.environmentId),
        Effect.mapError(() => new ScenarioError({ message: "The Buddy stack is not up yet." })),
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 300 }),
        Effect.provide(FetchHttpClient.layer),
      );
    });
    const stopped = exited.pipe(
      Effect.flatMap((code) =>
        Effect.fail(new ScenarioError({ message: `The Buddy stack exited with ${code}.` })),
      ),
    );
    const environmentId = yield* Effect.raceFirst(up, stopped);
    started.resolve({ buddyOrigin, chatOrigin, env, environmentId });
    return yield* exited;
  });
  const fiber = Effect.runFork(
    run.pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, NodeCrypto.layer, NetService.layer]),
    ),
  );
  fiber.addObserver((exit) =>
    started.reject(
      new Error(
        Exit.isFailure(exit)
          ? `The Buddy stack stopped: ${Cause.pretty(exit.cause)}`
          : "The Buddy stack stopped.",
      ),
    ),
  );
  return started.promise.then(({ buddyOrigin, chatOrigin, env, environmentId }) => {
    const state = makeState(home, env);
    return {
      buddyOrigin,
      chatOrigin,
      environmentId,
      folder,
      buddyFolder,
      state,
      pairingUrl: (origin: string) =>
        runPromise(
          state.cli(["auth", "pairing", "create", "--base-url", origin, "--json"]).pipe(
            Effect.flatMap((result) => decodeIssued(result.stdout)),
            Effect.map((issued) => issued.pairUrl),
          ),
        ),
      stop: () => Effect.runPromise(Fiber.interrupt(fiber)).then(() => undefined),
    };
  });
}
