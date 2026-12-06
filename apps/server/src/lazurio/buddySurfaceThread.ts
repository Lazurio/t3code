/**
 * Lazurio overlay (root decision 0210): Buddy GEN4's one endless conversation on the shared
 * server, hosted in the declared Buddy folder (`T3CODE_LAZURIO_BUDDY_FOLDER`). Its id and command
 * derive from Buddy's project, so two first visits make one thread, and the project is created
 * lazily if the folder appeared after startup.
 */
import {
  CommandId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import * as ServerConfig from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ensureBuddyProjectIfPresent } from "./managedFolderStartup.ts";

export const BUDDY_THREAD_ROUTE = "/api/lazurio/buddy/thread";

export const BuddyThread = Schema.Struct({ threadId: ThreadId, projectId: ProjectId });
export type BuddyThread = typeof BuddyThread.Type;

export class BuddyThreadUnavailable extends Schema.TaggedError<BuddyThreadUnavailable>()(
  "BuddyThreadUnavailable",
  {
    reason: Schema.Literals(["not-buddy", "no-project", "thread-conflict", "unavailable"]),
    detail: Schema.String,
  },
) {
  override get message() {
    return this.detail;
  }
}

const unavailable = (cause: unknown) =>
  new BuddyThreadUnavailable({
    reason: "unavailable",
    detail: `Buddy's thread could not be read or made: ${String(cause)}`,
  });

/**
 * Buddy GEN4: on the shared Chat server Buddy's project is the one over the declared Buddy folder,
 * and Buddy's thread is its oldest root thread. Archiving one is refused and making the project
 * brings archived ones back, so this is the conversation the person had.
 */
const sharedBuddyProject = Effect.fn("LazurioBuddySurface.sharedBuddyProject")(function* (
  buddyFolder: string,
) {
  const projects = yield* (yield* ProjectStoreV2).list().pipe(Effect.mapError(unavailable));
  const project = projects.find((candidate) => candidate.workspaceRoot === buddyFolder);
  if (project === undefined)
    return yield* new BuddyThreadUnavailable({
      reason: "no-project",
      detail: `Buddy's project ${buddyFolder} is not in this T3 Code yet.`,
    });
  return project;
});

/** Buddy's thread on the shared server: the oldest root thread of Buddy's project, if any. */
export const findSharedBuddyThread = Effect.fn("LazurioBuddySurface.findSharedThread")(function* (
  buddyFolder: string,
) {
  const project = yield* sharedBuddyProject(buddyFolder);
  const { threads } = yield* (yield* OrchestratorV2)
    .getShellSnapshot({ projectId: project.projectId })
    .pipe(Effect.mapError(unavailable));
  const roots = threads.filter(
    (thread) =>
      thread.projectId === project.projectId &&
      thread.lineage.parentThreadId === null &&
      thread.delegatedFrom === undefined,
  );
  const oldest = roots.toSorted(
    (left, right) =>
      DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
  )[0];
  return { project, thread: oldest ?? null };
});

/**
 * Buddy's thread is one endless conversation, never done: the first time the overlay finds it
 * still under upstream's auto-settlement, it turns that off and reopens a thread it settled. A
 * Settle by hand later stays, since these fixed commands replay once they ran.
 */
const keepBuddysThreadOpen = Effect.fn("LazurioBuddySurface.keepThreadOpen")(function* (
  thread: Pick<OrchestrationV2ThreadShell, "id" | "autoSettleDisabledAt" | "settledOverride">,
) {
  if (thread.autoSettleDisabledAt != null) return;
  const orchestrator = yield* OrchestratorV2;
  if (thread.settledOverride === "settled")
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make(`lazurio:buddy-thread:reopen:${thread.id}`),
      threadId: thread.id,
      reason: "user",
    });
  yield* orchestrator.dispatch({
    type: "thread.auto-settle.set",
    commandId: CommandId.make(`lazurio:buddy-thread:endless:${thread.id}`),
    threadId: thread.id,
    enabled: false,
  });
}, Effect.mapError(unavailable));

/**
 * `findSharedBuddyThread`, which first makes Buddy's project as the startup does when the Buddy
 * folder appeared only after the startup ran. Of two first visits at once, one bootstrap loses to
 * the other's on the folder's lock; that visit finds the other's project.
 */
const findSharedBuddyThreadMakingProject = Effect.fn(
  "LazurioBuddySurface.findSharedThreadMakingProject",
)(function* (buddyFolder: string) {
  const found = yield* findSharedBuddyThread(buddyFolder).pipe(Effect.result);
  if (Result.isSuccess(found)) return found.success;
  if (found.failure.reason !== "no-project") return yield* found.failure;
  const made = yield* ensureBuddyProjectIfPresent(buddyFolder).pipe(Effect.result);
  if (Result.isSuccess(made) && !made.success) return yield* found.failure;
  const again = yield* findSharedBuddyThread(buddyFolder).pipe(Effect.result);
  if (Result.isSuccess(again)) return again.success;
  return yield* Result.isFailure(made) ? unavailable(made.failure) : again.failure;
});

/**
 * Buddy's thread on the shared server, made on the project's default model the first time anyone
 * asks. Its id and command derive from the project, so two first visits make one thread.
 */
const resolveSharedBuddyThread = Effect.fn("LazurioBuddySurface.resolveSharedThread")(function* (
  buddyFolder: string,
) {
  const { project, thread } = yield* findSharedBuddyThreadMakingProject(buddyFolder);
  if (thread !== null) {
    yield* keepBuddysThreadOpen(thread);
    return { threadId: thread.id, projectId: project.projectId } satisfies BuddyThread;
  }
  const settingsService = yield* Effect.serviceOption(ServerSettingsService);
  if (Option.isNone(settingsService))
    return yield* new BuddyThreadUnavailable({
      reason: "unavailable",
      detail: "This T3 Code cannot read its settings for Buddy's first thread.",
    });
  const settings = yield* settingsService.value.getSettings.pipe(Effect.mapError(unavailable));
  // Buddy's project's own model, else the Environment's default, else the Lazurio project's, where
  // a hosted Environment keeps the Platform's recommended model (modelRecommendation.ts).
  const folder = (yield* ServerConfig.ServerConfig).lazurioFolder;
  const folderProject = (yield* (yield* ProjectStoreV2)
    .list()
    .pipe(Effect.mapError(unavailable))).find((candidate) => candidate.workspaceRoot === folder);
  const modelSelection =
    resolveProjectSettings(settings, project.projectId).settings.defaultModelSelection ??
    (folderProject === undefined
      ? null
      : resolveProjectSettings(settings, folderProject.projectId).settings.defaultModelSelection);
  if (modelSelection === null)
    return yield* new BuddyThreadUnavailable({
      reason: "unavailable",
      detail: "This Environment has no default model for Buddy's first thread.",
    });
  const threadId = ThreadId.make(`lazurio-buddy:${project.projectId}`);
  const orchestrator = yield* OrchestratorV2;
  yield* orchestrator
    .dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "server",
      commandId: CommandId.make(`lazurio:buddy-thread:create:${project.projectId}`),
      threadId,
      projectId: project.projectId,
      title: "Buddy",
      modelSelection,
      // Buddy works with the Osobní Prostředí's full rights (root decision 0210).
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    })
    .pipe(Effect.mapError(unavailable));
  const created = yield* orchestrator.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (created === null)
    return yield* new BuddyThreadUnavailable({
      reason: "unavailable",
      detail: "Buddy's thread was deleted.",
    });
  yield* keepBuddysThreadOpen(created);
  return { threadId, projectId: project.projectId } satisfies BuddyThread;
});

/** The Buddy folder of a shared server that declares one (GEN4), or undefined. */
export const sharedBuddyFolder = Effect.map(ServerConfig.ServerConfig, (config) =>
  typeof config.lazurioFolder === "string" && typeof config.lazurioBuddyFolder === "string"
    ? config.lazurioBuddyFolder
    : undefined,
);

/** Buddy's thread, made in Buddy's project the first time anyone asks. */
export const resolveBuddyThread = Effect.fn("LazurioBuddySurface.resolveThread")(function* () {
  const buddyFolder = yield* sharedBuddyFolder;
  if (buddyFolder !== undefined) return yield* resolveSharedBuddyThread(buddyFolder);
  return yield* new BuddyThreadUnavailable({
    reason: "not-buddy",
    detail: "This T3 Code is not Buddy's.",
  });
});
