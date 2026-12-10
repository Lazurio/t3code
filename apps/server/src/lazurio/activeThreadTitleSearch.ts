/**
 * Bounded active-thread title search for clients whose HTTP shell snapshot was truncated
 * (Lazurio/t3code#348). Lives in the Lazurio overlay and wraps upstream's
 * `ThreadSearch.searchThreadsWithOlderSettledRows` with zero changes to upstream `ThreadSearch.ts`.
 */

import {
  IsoDateTime,
  OrchestrationV2ThreadOpens,
  ProjectId,
  ThreadId,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  foldSearchQuery,
  rankSearchItems,
  scoreThreadSearch,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { loadOlderSettledThreadsPage } from "../orchestration-v2/ShellStream.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { searchableThreadCondition } from "../orchestration-v2/messageSearchIndex.ts";

/** Hard ceiling on active/unsettled title rows returned by a single search request. */
export const ACTIVE_TITLE_SEARCH_MAX_ROWS = 25;

const TokenList = Schema.fromJsonString(Schema.Array(Schema.String));

const decodeThreadOpens = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ThreadOpens),
);

const ActiveTitleRow = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  pullRequests: Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadPullRequestLink))),
  linkedPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  branchPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  opens: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  createdBy: Schema.NullOr(Schema.String),
  settledOverride: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.String),
  projectTitle: Schema.String,
});

const LatestUserMessageRow = Schema.Struct({
  threadId: ThreadId,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasAnyUserRoleMessage: Schema.Number,
});

const latestUserMessageAt = (sql: SqlClient.SqlClient) => sql`(
  SELECT messages.updated_at
  FROM orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
    AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
    AND json_extract(messages.payload_json, '$.scheduledTaskId') IS NULL
  ORDER BY messages.updated_at DESC, messages.message_id DESC
  LIMIT 1
)`;

const hasAnyUserRoleMessage = (sql: SqlClient.SqlClient) => sql`EXISTS (
  SELECT 1
  FROM orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
)`;

const isUntouchedAutomated = (
  createdBy: string | null | undefined,
  latestUserMessageAtValue: string | null,
  hasAnyUserRoleMessageCount: number,
  opens: ThreadSearchSubject["opens"],
): boolean =>
  latestUserMessageAtValue === null &&
  opens === null &&
  ((createdBy !== null && createdBy !== undefined && createdBy !== "user") ||
    hasAnyUserRoleMessageCount > 0);

const emptyLatest = { latestUserMessageAt: null, hasAnyUserRoleMessage: 0 } as const;

const readOnly = <A, E, R>(sql: SqlClient.SqlClient, effect: Effect.Effect<A, E, R>) =>
  sql.withTransaction(effect).pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError(
      (cause) =>
        new ThreadSearch.ThreadSearchError({
          operation: Schema.isSchemaError(cause) ? "decode" : "query",
          cause,
        }),
    ),
  );

/**
 * Ranks searchable active/unsettled threads (and, when `olderSettledBefore` is given, settled
 * threads at or after that cutoff so no gap exists next to `searchOlderSettled`) by title/metadata
 * only, returning at most `min(limit, ACTIVE_TITLE_SEARCH_MAX_ROWS)` thread ids.
 */
export const searchActiveTitleIds = Effect.fn("Lazurio.searchActiveTitleIds")(function* (input: {
  readonly sql: SqlClient.SqlClient;
  readonly query: string;
  readonly olderSettledBefore?: string | undefined;
  readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly environmentLabel?: string | undefined;
  readonly limit?: number | undefined;
}) {
  const normalizedQuery = foldSearchQuery(input.query);
  if (normalizedQuery === "") return [] as ReadonlyArray<ThreadId>;
  if (input.projectIds !== undefined && input.projectIds.length === 0) {
    return [] as ReadonlyArray<ThreadId>;
  }
  const activeLimit = Math.max(
    1,
    Math.min(input.limit ?? ACTIVE_TITLE_SEARCH_MAX_ROWS, ACTIVE_TITLE_SEARCH_MAX_ROWS),
  );
  const { sql } = input;

  const activeTitleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({
      olderSettledBefore: Schema.NullOr(Schema.String),
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: ActiveTitleRow,
    execute: ({ olderSettledBefore, projectIds }) => sql`
      SELECT
        threads.thread_id AS id,
        COALESCE(json_extract(threads.payload_json, '$.title'), '') AS title,
        json_extract(threads.payload_json, '$.branch') AS branch,
        json_extract(threads.payload_json, '$.pullRequests') AS "pullRequests",
        json_extract(threads.payload_json, '$.linkedPullRequest') AS "linkedPullRequest",
        json_extract(threads.payload_json, '$.branchPullRequest') AS "branchPullRequest",
        json_extract(threads.payload_json, '$.opens') AS opens,
        json_extract(threads.payload_json, '$.createdAt') AS "createdAt",
        json_extract(threads.payload_json, '$.createdBy') AS "createdBy",
        json_extract(threads.payload_json, '$.settledOverride') AS "settledOverride",
        json_extract(threads.payload_json, '$.pinnedAt') AS "pinnedAt",
        projects.title AS "projectTitle"
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${searchableThreadCondition(sql, "threads")}
        AND json_valid(threads.payload_json) IS 1
        AND projects.deleted_at IS NULL
        AND (
          json_extract(threads.payload_json, '$.settledOverride') IS NOT 'settled'
          OR json_extract(threads.payload_json, '$.settledAt') IS NULL
          OR (
            ${olderSettledBefore} IS NOT NULL
            AND json_extract(threads.payload_json, '$.settledAt') >= ${olderSettledBefore}
          )
        )
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
    `,
  });

  const latestUserMessagesByThread = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: LatestUserMessageRow,
    execute: ({ threadIds }) => sql`
      SELECT
        threads.thread_id AS "threadId",
        ${latestUserMessageAt(sql)} AS "latestUserMessageAt",
        ${hasAnyUserRoleMessage(sql)} AS "hasAnyUserRoleMessage"
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
    `,
  });

  const candidates = yield* readOnly(
    sql,
    activeTitleCandidates({
      olderSettledBefore: input.olderSettledBefore ?? null,
      projectIds: input.projectIds ?? null,
    }),
  );
  if (candidates.length === 0) return [] as ReadonlyArray<ThreadId>;

  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const subjectOf = (
    row: typeof ActiveTitleRow.Type,
    latest: {
      readonly latestUserMessageAt: string | null;
      readonly hasAnyUserRoleMessage: number;
    },
  ): ThreadSearchSubject => {
    const opens = Option.getOrNull(decodeThreadOpens(row.opens));
    return {
      id: row.id,
      title: row.title,
      branch: row.branch,
      projectTitle: row.projectTitle,
      environmentLabel: input.environmentLabel ?? null,
      pullRequests: threadSearchPullRequests({
        pullRequests: row.pullRequests ?? undefined,
        linkedPullRequest: row.linkedPullRequest,
        branchPullRequest: row.branchPullRequest,
      }),
      activityAt: Date.parse(latest.latestUserMessageAt ?? row.createdAt),
      opens,
      untouchedAutomated: isUntouchedAutomated(
        row.createdBy,
        latest.latestUserMessageAt,
        latest.hasAnyUserRoleMessage,
        opens,
      ),
      settled: row.settledOverride === "settled",
      pinned: row.pinnedAt !== null,
    };
  };

  // Filter matches first so latestUserMessageAt only scans matched threads.
  const matched = rankSearchItems(candidates, (row, options) =>
    scoreThreadSearch(normalizedQuery, subjectOf(row, emptyLatest), now, {
      ...options,
      picks: true,
    }),
  );
  if (matched.length <= 1) {
    return matched.slice(0, activeLimit).map(({ item }) => item.id);
  }
  const latestRows = yield* readOnly(
    sql,
    latestUserMessagesByThread({ threadIds: matched.map(({ item }) => item.id) }),
  );
  const latestById = new Map(latestRows.map((row) => [row.threadId, row] as const));
  const ranked = rankSearchItems(
    matched.map(({ item }) => item),
    (row, options) =>
      scoreThreadSearch(
        normalizedQuery,
        subjectOf(row, latestById.get(row.id) ?? emptyLatest),
        now,
        {
          ...options,
          picks: true,
        },
      ),
  );
  return ranked.slice(0, activeLimit).map(({ item }) => item.id);
});

/**
 * Wraps `ThreadSearch.searchThreadsWithOlderSettledRows` so clients requesting
 * `includeActiveTitles: true` also receive bounded shell rows (with `latestVisibleMessage`
 * stripped so no message snippets leak in shell rows) for active/unsettled title matches.
 */
export const searchThreadsWithActiveTitles = Effect.fn("Lazurio.searchThreadsWithActiveTitles")(
  function* <E1, E2, E3, E4, E5>(input: {
    readonly request: OrchestrationV2SearchThreadsInput;
    readonly search: (
      input: Parameters<ThreadSearch.ThreadSearch["Service"]["search"]>[0],
    ) => Effect.Effect<OrchestrationSearchThreadsResult, E1>;
    readonly searchOlderSettled: (
      input: Parameters<ThreadSearch.ThreadSearch["Service"]["searchOlderSettled"]>[0],
    ) => Effect.Effect<ReadonlyArray<ThreadId>, E2>;
    readonly sql: SqlClient.SqlClient;
    readonly readThreads: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E4>, E3>;
    readonly latestSequence: Effect.Effect<number, E5>;
  }) {
    if (input.request.includeActiveTitles !== true) {
      return yield* ThreadSearch.searchThreadsWithOlderSettledRows(input);
    }

    const {
      olderSettledBefore,
      environmentLabel,
      titlesOnly,
      includeActiveTitles: _includeActiveTitles,
      ...request
    } = input.request;

    const messages: OrchestrationV2SearchThreadsResult =
      titlesOnly === true ? { matches: [] } : yield* input.search(request);

    // Rank before the rows' transaction so scoring never holds the shared reader.
    const activeThreadIds = yield* searchActiveTitleIds({
      sql: input.sql,
      query: request.query,
      olderSettledBefore,
      projectIds: request.projectIds,
      environmentLabel,
      limit: request.limit,
    });

    const olderThreadIds =
      olderSettledBefore === undefined
        ? ([] as ReadonlyArray<ThreadId>)
        : yield* input.searchOlderSettled({
            query: request.query,
            before: olderSettledBefore,
            projectIds: request.projectIds,
            environmentLabel,
            messageThreadIds: messages.matches.map((match) => match.threadId),
          });

    const seen = new Set<ThreadId>();
    const threadIds: Array<ThreadId> = [];
    for (const id of activeThreadIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      threadIds.push(id);
    }
    for (const id of olderThreadIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      threadIds.push(id);
    }

    const loaded = yield* loadOlderSettledThreadsPage({
      sql: input.sql,
      listThreads: Effect.succeed({ threadIds, counts: [] }),
      readThreads: input.readThreads,
      latestSequence: input.latestSequence,
    });

    // Never include message text in active-title shell rows.
    const threads = loaded.threads.map((row) => ({
      ...row,
      latestVisibleMessage: null,
    }));

    return {
      ...messages,
      snapshotSequence: loaded.snapshotSequence,
      threads,
    };
  },
);
