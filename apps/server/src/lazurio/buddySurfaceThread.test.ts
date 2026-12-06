// @effect-diagnostics nodeBuiltinImport:off - Buddy's layer is a temporary folder under a temporary home.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { BUDDY, addProject, layerBuddyServer } from "./buddySurface.testkit.ts";
import { resolveBuddyThread } from "./buddySurfaceThread.ts";
import { ensureManagedFolderProject } from "./managedFolderStartup.ts";

const refusal = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "succeeded";

describe("Buddy's thread", () => {
  describe("on the shared Chat server (GEN4)", () => {
    /** A managed Folder and a Buddy folder beside it, as the Environment declares them. */
    const makeShared = () => {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "buddy-shared-home-"));
      const folder = NodePath.join(home, "Lazurio");
      const buddy = NodePath.join(home, "Buddy");
      NodeFS.mkdirSync(folder);
      NodeFS.mkdirSync(buddy);
      return { home, folder, buddy };
    };
    const shared = (folder: string, buddy: string) =>
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        lazurioFolder: folder,
        lazurioBuddyFolder: buddy,
      }));
    const withShared = <A, E, R>(effect: Effect.Effect<A, E, R>, folder: string, buddy: string) =>
      Effect.flatMap(shared(folder, buddy), (config) =>
        effect.pipe(Effect.provideService(ServerConfig.ServerConfig, config)),
      );

    it.live("makes one thread in Buddy's project on the Environment's default model", () => {
      const { home, folder, buddy } = makeShared();
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        // No Environment default yet: the Lazurio project's model (the Platform's recommendation).
        const recommended = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
        yield* settings.updateSettings({
          projectSettingsOverrides: {
            [ProjectId.make("project:lazurio")]: { defaultModelSelection: recommended },
          },
        });
        yield* addProject(ProjectId.make("project:lazurio"), folder);
        yield* addProject(ProjectId.make("project:buddy"), buddy);
        const [first, second] = yield* Effect.all(
          [
            withShared(resolveBuddyThread(), folder, buddy),
            withShared(resolveBuddyThread(), folder, buddy),
          ],
          { concurrency: 2 },
        );
        assert.deepStrictEqual(second, first);
        assert.strictEqual(first.projectId, "project:buddy");
        const shell = yield* orchestrator.getThreadShell(first.threadId);
        assert.deepStrictEqual(shell?.modelSelection, recommended);
        assert.notStrictEqual(shell?.providerInstanceId, BUDDY);
        assert.isNotNull(shell?.autoSettleDisabledAt);
        const snapshot = yield* orchestrator.getShellSnapshot({
          projectId: ProjectId.make("project:buddy"),
        });
        assert.lengthOf(snapshot.threads, 1);
      }).pipe(
        Effect.provide(Layer.merge(layerBuddyServer, ServerSettings.layerTest())),
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, { HOME: home }),
      );
    });

    it.live("adopts the thread the project already has, reopened once if it settled", () => {
      const { home, folder, buddy } = makeShared();
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* addProject(ProjectId.make("project:buddy"), buddy);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("test:pilot-thread"),
          threadId: ThreadId.make("pilot-thread"),
          projectId: ProjectId.make("project:buddy"),
          title: "Buddy",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-model",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const pilot = ThreadId.make("pilot-thread");
        // Upstream's sweep settled it while nobody wrote to it.
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("test:swept"),
          threadId: pilot,
        });
        assert.deepStrictEqual(yield* withShared(resolveBuddyThread(), folder, buddy), {
          threadId: pilot,
          projectId: ProjectId.make("project:buddy"),
        });
        const reopened = yield* orchestrator.getThreadShell(pilot);
        assert.strictEqual(reopened?.settledOverride, "active");
        assert.isNotNull(reopened?.autoSettleDisabledAt);
        // A Settle by hand afterwards stays.
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("test:by-hand"),
          threadId: pilot,
        });
        yield* withShared(resolveBuddyThread(), folder, buddy);
        assert.strictEqual((yield* orchestrator.getThreadShell(pilot))?.settledOverride, "settled");
      }).pipe(
        Effect.provide(Layer.merge(layerBuddyServer, ServerSettings.layerTest())),
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, { HOME: home }),
      );
    });

    it.live(
      "answers no-project while the Buddy folder is absent, and not-buddy without one declared",
      () => {
        const { home, folder, buddy } = makeShared();
        NodeFS.rmSync(buddy, { recursive: true });
        return Effect.gen(function* () {
          const reason = (exit: Exit.Exit<unknown, unknown>) =>
            Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "succeeded";
          assert.include(
            reason(yield* Effect.exit(withShared(resolveBuddyThread(), folder, buddy))),
            "no-project",
          );
          assert.include(reason(yield* Effect.exit(resolveBuddyThread())), "not-buddy");
          assert.lengthOf((yield* (yield* ProjectService.ProjectService).snapshot).projects, 0);
        }).pipe(
          Effect.provide(Layer.merge(layerBuddyServer, ServerSettings.layerTest())),
          Effect.scoped,
          Effect.provideService(HostProcess.Environment, { HOME: home }),
        );
      },
    );

    it.live(
      "makes Buddy's project on the first visit when the Buddy folder appeared after the startup",
      () => {
        const { home, folder, buddy } = makeShared();
        NodeFS.rmSync(buddy, { recursive: true });
        return Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projects = yield* ProjectService.ProjectService;
          const { bootstrapProjectId } = yield* withShared(
            ensureManagedFolderProject,
            folder,
            buddy,
          );
          const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
          yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
            projectSettingsOverrides: {
              [bootstrapProjectId!]: { defaultModelSelection: model },
            },
          });
          NodeFS.mkdirSync(buddy);
          const [first, second] = yield* Effect.all(
            [
              withShared(resolveBuddyThread(), folder, buddy),
              withShared(resolveBuddyThread(), folder, buddy),
            ],
            { concurrency: 2 },
          );
          assert.deepStrictEqual(second, first);
          const buddysProjects = (yield* projects.snapshot).projects.filter(
            (project) => project.workspaceRoot === buddy,
          );
          assert.deepStrictEqual(
            buddysProjects.map((project) => [project.id, project.title, project.archivedAt]),
            [[first.projectId, "Buddy", null]],
          );
          const shell = yield* orchestrator.getThreadShell(first.threadId);
          assert.strictEqual(shell?.projectId, first.projectId);
          assert.deepStrictEqual(shell?.modelSelection, model);
          assert.lengthOf(
            (yield* orchestrator.getShellSnapshot({ projectId: first.projectId })).threads,
            1,
          );
        }).pipe(
          Effect.provide(Layer.merge(layerBuddyServer, ServerSettings.layerTest())),
          Effect.scoped,
          Effect.provideService(HostProcess.Environment, { HOME: home }),
        );
      },
    );
  });
});
