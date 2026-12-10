import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2SearchThreadsInput,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  ACTIVE_TITLE_SEARCH_MAX_ROWS,
  searchThreadsWithActiveTitles,
} from "./activeThreadTitleSearch.ts";

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId, deletedAt: string | null = null) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    });
    if (deletedAt !== null) {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE projection_projects
        SET deleted_at = ${deletedAt}
        WHERE project_id = ${projectId}
      `;
    }
  });

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: {
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
    readonly subagentOf?: ThreadId;
    readonly sideChatOf?: ThreadId;
    readonly workflowStep?: boolean;
    readonly delegatedFrom?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    };
    readonly departed?: boolean;
    readonly title?: string;
    readonly settledOverride?: "settled" | "active" | null;
    readonly settledAt?: DateTime.Utc;
    readonly createdMinute?: number;
  } = {},
): OrchestrationV2DomainEvent => {
  const settledOverride =
    overrides.settledOverride !== undefined
      ? overrides.settledOverride
      : overrides.settledAt === undefined
        ? null
        : "settled";
  return {
    id: EventId.make(`created:${threadId}`),
    type: "thread.created",
    threadId,
    providerInstanceId,
    occurredAt: at(overrides.createdMinute ?? 0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: overrides.title ?? threadId,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: null,
      ...(overrides.delegatedFrom === undefined ? {} : { delegatedFrom: overrides.delegatedFrom }),
      ...(overrides.departed === true
        ? {
            handoff: {
              handoffId: "handoff-1",
              state: "departed" as const,
              environmentId: EnvironmentId.make("env-target"),
              label: "Target",
              threadId: ThreadId.make(`moved:${threadId}`),
            },
          }
        : {}),
      lineage: overrides.subagentOf
        ? {
            parentThreadId: overrides.subagentOf,
            relationshipToParent: "subagent",
            rootThreadId: overrides.subagentOf,
          }
        : overrides.sideChatOf
          ? {
              parentThreadId: overrides.sideChatOf,
              relationshipToParent: "fork",
              rootThreadId: overrides.sideChatOf,
              sideChat: true,
            }
          : {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
              ...(overrides.workflowStep === true ? { workflowStep: true } : {}),
            },
      forkedFrom: null,
      createdAt: at(overrides.createdMinute ?? 0),
      updatedAt: at(overrides.createdMinute ?? 0),
      archivedAt: overrides.archivedAt ?? null,
      settledOverride,
      settledAt: overrides.settledAt ?? null,
      lastVisitedAt: null,
      deletedAt: overrides.deletedAt ?? null,
    },
  };
};

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant",
  text: string,
  minute = 1,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(minute),
  payload: {
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    id: MessageId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: at(minute),
    updatedAt: at(minute),
  },
});

it.layer(layerTest)("Lazurio.searchThreadsWithActiveTitles", (it) => {
  it.effect(
    "finds active thread titles without message hits, strips message snippets, and preserves default behavior when omitted",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:alpha");
        yield* createProject(project);

        const activeExact = ThreadId.make("thread:active-exact");
        const activeDiacritics = ThreadId.make("thread:active-diacritics");
        const activeExplicit = ThreadId.make("thread:active-explicit");
        const activeMessageOnly = ThreadId.make("thread:active-message-only");
        const boundarySettled = ThreadId.make("thread:boundary-settled");
        const recentSettled = ThreadId.make("thread:recent-settled");
        const olderSettled = ThreadId.make("thread:older-settled");
        const secretSnippet = "CONFIDENTIAL_SECRET_SNIPPET_DO_NOT_LEAK";
        const matchingMessageSecret = "MATCHING_MESSAGE_prehled_SECRET_SNIPPET";

        yield* Effect.forEach(
          [
            thread(activeExact, project, {
              title: "Přehled fakturace",
              createdMinute: 5,
            }),
            message(activeExact, "m-exact", "user", secretSnippet, 6),
            thread(activeDiacritics, project, {
              title: "Kontrola přehledu Q4",
              createdMinute: 3,
            }),
            message(activeDiacritics, "m-diacritics", "assistant", "unrelated body", 4),
            thread(activeExplicit, project, {
              title: "Přehled skladu",
              settledOverride: "active",
              createdMinute: 7,
            }),
            thread(activeMessageOnly, project, {
              title: "Interní poznámky",
              createdMinute: 8,
            }),
            message(activeMessageOnly, "m-matching-body", "user", matchingMessageSecret, 9),
            thread(boundarySettled, project, {
              title: "Přehled přesně na hranici",
              settledAt: at(30),
              createdMinute: 2,
            }),
            thread(recentSettled, project, {
              title: "Přehled po uzávěrce",
              settledAt: at(50),
              createdMinute: 2,
            }),
            thread(olderSettled, project, {
              title: "Přehled starý",
              settledAt: at(10),
              createdMinute: 1,
            }),
            message(olderSettled, "m-older", "user", "OLD_SECRET_SNIPPET", 2),
          ],
          projections.apply,
          { discard: true },
        );

        const run = (request: OrchestrationV2SearchThreadsInput) =>
          searchThreadsWithActiveTitles({
            request,
            search: search.search,
            searchOlderSettled: search.searchOlderSettled,
            sql,
            readThreads: (threadIds) =>
              projections.readShellSnapshot({ location: "active", threadIds }),
            latestSequence: Effect.succeed(42),
          });

        // 1. Active title-only search without olderSettledBefore returns active threads only,
        //    zero message matches even when a message matches the query, and zero snippets.
        const activeOnly = yield* run({
          query: "prehled",
          includeActiveTitles: true,
          titlesOnly: true,
        });
        assert.deepEqual(activeOnly.matches, []);
        assert.equal(activeOnly.snapshotSequence, 42);
        const activeOnlyIds = activeOnly.threads?.map((row) => row.id) ?? [];
        assert.sameMembers(activeOnlyIds, [activeExact, activeDiacritics, activeExplicit]);
        assert.notInclude(activeOnlyIds, activeMessageOnly);
        assert.notInclude(activeOnlyIds, boundarySettled);
        assert.notInclude(activeOnlyIds, recentSettled);
        assert.notInclude(activeOnlyIds, olderSettled);
        for (const row of activeOnly.threads ?? []) {
          assert.isNull(row.latestVisibleMessage);
        }
        assert.notInclude(JSON.stringify(activeOnly), secretSnippet);
        assert.notInclude(JSON.stringify(activeOnly), matchingMessageSecret);

        // Sanity check: without titlesOnly, the same query does match the message body,
        // proving titlesOnly: true actively skipped message search above.
        const withMessageHits = yield* run({
          query: "prehled",
          includeActiveTitles: true,
        });
        assert.include(
          withMessageHits.matches.map((match) => match.threadId),
          activeMessageOnly,
        );

        // 2. With olderSettledBefore + includeActiveTitles, active threads, threads settled
        //    strictly at the exact cutoff (settledAt === olderSettledBefore), recently settled
        //    threads (> before), and older settled threads (< before) are all returned without
        //    gaps or duplicates, and active threads come before older settled threads.
        const withCutoff = yield* run({
          query: "prehled",
          olderSettledBefore: DateTime.formatIso(at(30)),
          includeActiveTitles: true,
          titlesOnly: true,
        });
        assert.deepEqual(withCutoff.matches, []);
        const withCutoffIds = withCutoff.threads?.map((row) => row.id) ?? [];
        assert.sameMembers(withCutoffIds, [
          activeExact,
          activeDiacritics,
          activeExplicit,
          boundarySettled,
          recentSettled,
          olderSettled,
        ]);
        assert.equal(new Set(withCutoffIds).size, withCutoffIds.length);
        assert.isBelow(withCutoffIds.indexOf(activeExact), withCutoffIds.indexOf(olderSettled));
        for (const row of withCutoff.threads ?? []) {
          assert.isNull(row.latestVisibleMessage);
        }
        assert.notInclude(JSON.stringify(withCutoff), secretSnippet);
        assert.notInclude(JSON.stringify(withCutoff), matchingMessageSecret);
        assert.notInclude(JSON.stringify(withCutoff), "OLD_SECRET_SNIPPET");

        // 3. Default (includeActiveTitles omitted) stays identical to upstream behavior:
        //    olderSettledBefore returns only settled threads < before (active titles omitted).
        const legacy = yield* run({
          query: "prehled",
          olderSettledBefore: DateTime.formatIso(at(30)),
          titlesOnly: true,
        });
        assert.deepEqual(
          legacy.threads?.map((row) => row.id),
          [olderSettled],
        );

        // 4. Even if a shell reader populates latestVisibleMessage, includeActiveTitles strips it
        //    so no message text can leak through active-title shell rows.
        const withPopulatedSnippet = yield* searchThreadsWithActiveTitles({
          request: { query: "prehled", includeActiveTitles: true, titlesOnly: true },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }).pipe(
              Effect.map((decode) =>
                decode.pipe(
                  Effect.map((snapshot) => ({
                    ...snapshot,
                    threads: snapshot.threads.map((row) => ({
                      ...row,
                      latestVisibleMessage: {
                        id: MessageId.make("m-injected"),
                        role: "user" as const,
                        text: secretSnippet,
                        updatedAt: at(10),
                      },
                    })),
                  })),
                ),
              ),
            ),
          latestSequence: Effect.succeed(43),
        });
        assert.isAbove(withPopulatedSnippet.threads?.length ?? 0, 0);
        for (const row of withPopulatedSnippet.threads ?? []) {
          assert.isNull(row.latestVisibleMessage);
        }
        assert.notInclude(JSON.stringify(withPopulatedSnippet), secretSnippet);
      }),
  );

  it.effect("enforces explicit limit and hard ACTIVE_TITLE_SEARCH_MAX_ROWS ceiling", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:bounded");
      yield* createProject(project);

      yield* Effect.forEach(
        Array.from({ length: ACTIVE_TITLE_SEARCH_MAX_ROWS + 15 }, (_, index) =>
          thread(ThreadId.make(`thread:bound-${index}`), project, {
            title: `Release checklist item ${index}`,
            createdMinute: index % 50,
          }),
        ),
        projections.apply,
        { discard: true },
      );

      const run = (limit?: number) =>
        searchThreadsWithActiveTitles({
          request: {
            query: "Release checklist",
            includeActiveTitles: true,
            titlesOnly: true,
            ...(limit === undefined ? {} : { limit }),
          },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(9),
        });

      const cappedSmall = yield* run(4);
      assert.lengthOf(cappedSmall.threads ?? [], 4);

      const cappedMax = yield* run(50);
      assert.lengthOf(cappedMax.threads ?? [], ACTIVE_TITLE_SEARCH_MAX_ROWS);

      const cappedDefault = yield* run(undefined);
      assert.lengthOf(cappedDefault.threads ?? [], ACTIVE_TITLE_SEARCH_MAX_ROWS);
    }),
  );

  it.effect(
    "applies the exact same thread filtering and project scoping as searchThreads and shell snapshots",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const projectA = ProjectId.make("project:scope-a");
        const projectB = ProjectId.make("project:scope-b");
        const deletedProject = ProjectId.make("project:scope-deleted");
        yield* createProject(projectA);
        yield* createProject(projectB);
        yield* createProject(deletedProject, DateTime.formatIso(at(5)));

        const visibleA = ThreadId.make("thread:visible-a");
        const visibleB = ThreadId.make("thread:visible-b");
        const deletedThread = ThreadId.make("thread:deleted");
        const archivedThread = ThreadId.make("thread:archived");
        const subagentThread = ThreadId.make("thread:subagent");
        const sideChatThread = ThreadId.make("thread:side-chat");
        const workflowThread = ThreadId.make("thread:workflow");
        const delegatedThread = ThreadId.make("thread:delegated");
        const departedThread = ThreadId.make("thread:departed");
        const inDeletedProject = ThreadId.make("thread:in-deleted-project");

        yield* Effect.forEach(
          [
            thread(visibleA, projectA, { title: "Quartz roadmap A" }),
            thread(visibleB, projectB, { title: "Quartz roadmap B" }),
            thread(deletedThread, projectA, { title: "Quartz deleted", deletedAt: at(10) }),
            thread(archivedThread, projectA, { title: "Quartz archived", archivedAt: at(10) }),
            thread(subagentThread, projectA, { title: "Quartz subagent", subagentOf: visibleA }),
            thread(sideChatThread, projectA, { title: "Quartz side chat", sideChatOf: visibleA }),
            thread(workflowThread, projectA, { title: "Quartz workflow", workflowStep: true }),
            thread(delegatedThread, projectA, {
              title: "Quartz delegated",
              delegatedFrom: {
                environmentId: EnvironmentId.make("env-remote"),
                threadId: ThreadId.make("thread:remote-1"),
                title: "Remote parent",
              },
            }),
            thread(departedThread, projectA, { title: "Quartz departed", departed: true }),
            thread(inDeletedProject, deletedProject, { title: "Quartz deleted project" }),
          ],
          projections.apply,
          { discard: true },
        );

        const run = (projectIds?: ReadonlyArray<ProjectId>) =>
          searchThreadsWithActiveTitles({
            request: {
              query: "Quartz",
              includeActiveTitles: true,
              titlesOnly: true,
              ...(projectIds === undefined ? {} : { projectIds }),
            },
            search: search.search,
            searchOlderSettled: search.searchOlderSettled,
            sql,
            readThreads: (threadIds) =>
              projections.readShellSnapshot({ location: "active", threadIds }),
            latestSequence: Effect.succeed(11),
          });

        const all = yield* run(undefined);
        assert.sameMembers(all.threads?.map((row) => row.id) ?? [], [visibleA, visibleB]);

        const onlyA = yield* run([projectA]);
        assert.deepEqual(
          onlyA.threads?.map((row) => row.id),
          [visibleA],
        );

        const emptyScope = yield* run([]);
        assert.deepEqual(emptyScope.threads, []);
      }),
  );
});

it.effect("keeps orchestration.searchThreads authorization scope and optional wire schema", () =>
  Effect.gen(function* () {
    assert.equal(
      RPC_REQUIRED_SCOPES[ORCHESTRATION_V2_WS_METHODS.searchThreads],
      AuthOrchestrationReadScope,
    );
    const decode = Schema.decodeUnknownEffect(OrchestrationV2SearchThreadsInput);
    const withFlag = yield* decode({
      query: "release",
      limit: 20,
      includeActiveTitles: true,
      titlesOnly: true,
    });
    assert.equal(withFlag.includeActiveTitles, true);
    assert.equal(withFlag.titlesOnly, true);

    const withoutFlag = yield* decode({ query: "release" });
    assert.isUndefined(withoutFlag.includeActiveTitles);
  }),
);

it.effect("searches active titles on the reader worker while the writer is busy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-active-title-" });
    const layerFile = Layer.mergeAll(
      ThreadSearch.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ProjectStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      Layer.provide(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:reader-active");
      const threadId = ThreadId.make("thread:reader-active");
      yield* createProject(project);
      yield* projections.apply(
        thread(threadId, project, { title: "Active title on reader worker" }),
      );

      const writerHeld = yield* Deferred.make<void>();
      const releaseWriter = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(writerHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWriter)),
          ),
        ),
      );
      yield* Deferred.await(writerHeld);
      const result = yield* searchThreadsWithActiveTitles({
        request: { query: "reader worker", includeActiveTitles: true, titlesOnly: true },
        search: search.search,
        searchOlderSettled: search.searchOlderSettled,
        sql,
        readThreads: (threadIds) =>
          projections.readShellSnapshot({ location: "active", threadIds }),
        latestSequence: Effect.succeed(1),
      });
      yield* Deferred.succeed(releaseWriter, undefined);
      yield* Fiber.join(writer);

      assert.deepEqual(
        result.threads?.map((row) => row.id),
        [threadId],
      );
    }).pipe(Effect.provide(layerFile));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
