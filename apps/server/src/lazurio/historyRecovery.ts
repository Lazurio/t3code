/**
 * Lazurio overlay (Lazurio/t3code#383): offline selective export, dry-run preview, atomic restore
 * via EventSinkV2, and crash recovery for a single completed standalone conversation thread.
 */
// @effect-diagnostics nodeBuiltinImport:off - Offline SQLite read-only inspection and atomic filesystem staging.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  attachmentRelativePath,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  HISTORY_ARCHIVE_FORMAT,
  HISTORY_ARCHIVE_FORMAT_VERSION,
  HISTORY_JOURNAL_FORMAT,
  HISTORY_PORTABLE_CONTINUATION_NOTE,
  type HistoryArchiveAttachmentEntry,
  type HistoryArchiveContinuation,
  type HistoryArchiveManifest,
  type HistoryArchiveMessage,
  type HistoryArchiveThread,
  type HistoryRestoreJournal,
  type HistoryRestoreJournalFile,
  type HistorySchemaProfile,
  SupportedHistoryAttachment,
  matchHistorySchemaProfile,
  normalizeWorkspacePathForMatch,
  parseStrictHistoryManifest,
  parseStrictHistoryThread,
  parseStrictRestoreJournal,
  sha256Hex,
} from "./historyArchive.ts";

const HISTORY_EVENT_PREFIX = "lazurio-history:v1";
const JOURNAL_DIR_NAME = "lazurio-history-restore";
const JOURNAL_FILE_NAME = "pending.json";
const DEFAULT_RESTORE_RUNTIME_MODE: RuntimeMode = "approval-required";

const ACTIVE_OR_DISALLOWED_RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "rolled_back",
]);

const REQUIRED_CORE_TABLES = [
  "effect_sql_migrations",
  "projection_projects",
  "orchestration_events",
  "orchestration_v2_projection_metadata",
  "orchestration_v2_projection_threads",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_legacy_imports",
  "orchestration_v2_effect_outbox",
  "orchestration_v2_thread_launch_workflows",
  "scheduled_tasks",
] as const;

const STAGED_DIR_PATTERN = /^op-[0-9a-f-]+$/i;
const JOURNAL_TMP_PATTERN = /^pending\.json\.tmp-[0-9a-f-]+$/i;

type HistoryRecoveryErrorCode =
  | "server_running"
  | "database_missing"
  | "pending_recovery_journal"
  | "unsupported_schema"
  | "schema_mismatch"
  | "thread_not_found"
  | "thread_ineligible"
  | "project_not_found"
  | "project_mismatch"
  | "archive_invalid"
  | "archive_exists"
  | "attachment_invalid"
  | "collision"
  | "recovery_ambiguous"
  | "write_failed";

export class HistoryRecoveryError extends Schema.TaggedError<HistoryRecoveryError>()(
  "HistoryRecoveryError",
  {
    code: Schema.Literals([
      "server_running",
      "database_missing",
      "pending_recovery_journal",
      "unsupported_schema",
      "schema_mismatch",
      "thread_not_found",
      "thread_ineligible",
      "project_not_found",
      "project_mismatch",
      "archive_invalid",
      "archive_exists",
      "attachment_invalid",
      "collision",
      "recovery_ambiguous",
      "write_failed",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isHistoryRecoveryError = Schema.is(HistoryRecoveryError);

export type RestoreCrashPhase =
  | "after-stage"
  | "after-journal"
  | "mid-link"
  | "after-link-before-commit"
  | "after-commit-before-cleanup";

interface ExportThreadHistoryInput {
  readonly stateDir: string;
  readonly threadId: ThreadId;
  readonly outputDir: string;
}

interface ExportThreadHistoryResult {
  readonly outputDir: string;
  readonly schemaProfile: HistorySchemaProfile;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly messageCount: number;
  readonly attachmentCount: number;
  readonly continuation: HistoryArchiveContinuation;
}

interface RestoreThreadHistoryInput {
  readonly stateDir: string;
  readonly archiveDir: string;
  readonly dryRun?: boolean;
  readonly onPhase?: (phase: RestoreCrashPhase) => void;
}

interface RestoreThreadHistoryResult {
  readonly dryRun: boolean;
  readonly schemaProfile: HistorySchemaProfile;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly messageCount: number;
  readonly attachmentCount: number;
  readonly createdEventId: EventId;
  readonly destinationProviderInstanceId: ProviderInstanceId;
  readonly destinationRuntimeMode: RuntimeMode;
  readonly continuation: HistoryArchiveContinuation;
}

interface RecoverHistoryRestoreResult {
  readonly status: "clean" | "completed_cleanup" | "rolled_back";
  readonly threadId: ThreadId | null;
  readonly preservedFiles: number;
  readonly removedFiles: number;
}

interface HistoryStatePaths {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly attachmentsDir: string;
  readonly serverRuntimeStatePath: string;
  readonly settingsPath: string;
  readonly journalDir: string;
  readonly journalPath: string;
}

const resolveHistoryPaths = (stateDir: string): HistoryStatePaths => {
  const journalDir = NodePath.join(stateDir, JOURNAL_DIR_NAME);
  return {
    stateDir,
    dbPath: NodePath.join(stateDir, "statev2.sqlite"),
    attachmentsDir: NodePath.join(stateDir, "attachments"),
    serverRuntimeStatePath: NodePath.join(stateDir, "server-runtime.json"),
    settingsPath: NodePath.join(stateDir, "settings.json"),
    journalDir,
    journalPath: NodePath.join(journalDir, JOURNAL_FILE_NAME),
  };
};

const failRecovery = (code: HistoryRecoveryErrorCode, detail: string) =>
  Effect.fail(new HistoryRecoveryError({ code, detail }));

const decodeSupportedAttachment = Schema.decodeUnknownSync(SupportedHistoryAttachment);
const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const decodeDestinationSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.Struct({
      defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
      defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
      projectSettingsOverrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

const decodeDestinationProjectOverride = Schema.decodeUnknownOption(
  Schema.Struct({
    defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  }),
);

function fsyncDirectory(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(dirPath, "r");
    NodeFS.fsyncSync(fd);
  } catch {
    // Some filesystems do not allow fsync on directory descriptors.
  } finally {
    if (fd !== undefined) NodeFS.closeSync(fd);
  }
}

function writePrivateFileSynced(filePath: string, data: Uint8Array | string): void {
  const fd = NodeFS.openSync(filePath, "wx", 0o600);
  try {
    if (typeof data === "string") {
      NodeFS.writeFileSync(fd, data, "utf8");
    } else {
      NodeFS.writeFileSync(fd, data);
    }
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HistoryRecoveryError({
      code: "thread_ineligible",
      detail: `Stored ${label} JSON is malformed.`,
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new HistoryRecoveryError({
      code: "thread_ineligible",
      detail: `Stored ${label} payload must be a JSON object.`,
    });
  }
  return parsed;
}

function withReadOnlyDatabase<A>(dbPath: string, run: (db: NodeSqlite.DatabaseSync) => A): A {
  if (!NodeFS.existsSync(dbPath)) {
    throw new HistoryRecoveryError({
      code: "database_missing",
      detail: `Database file not found at ${dbPath}.`,
    });
  }
  const hasWalFile = NodeFS.existsSync(`${dbPath}-wal`);
  const target = hasWalFile
    ? dbPath
    : `file:${dbPath
        .split(NodePath.sep)
        .map((segment) => encodeURIComponent(segment))
        .join("/")}?immutable=1`;
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(target, { readOnly: true });
    db.exec("BEGIN DEFERRED");
    try {
      return run(db);
    } finally {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure on read-only handle.
      }
    }
  } catch (cause) {
    if (isHistoryRecoveryError(cause)) throw cause;
    throw new HistoryRecoveryError({
      code: "unsupported_schema",
      detail: `Could not open database read-only: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  } finally {
    db?.close();
  }
}

function inspectSchemaProfile(db: NodeSqlite.DatabaseSync): {
  readonly profile: HistorySchemaProfile;
  readonly tables: ReadonlySet<string>;
} {
  const tables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ readonly name: string }>
    ).map((row) => row.name),
  );
  for (const required of REQUIRED_CORE_TABLES) {
    if (!tables.has(required)) {
      throw new HistoryRecoveryError({
        code: "unsupported_schema",
        detail: `Database is missing required table "${required}".`,
      });
    }
  }
  const migrations = db
    .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC")
    .all() as Array<{ readonly migration_id: number; readonly name: string }>;
  const profile = matchHistorySchemaProfile(migrations);
  if (profile === null) {
    throw new HistoryRecoveryError({
      code: "unsupported_schema",
      detail: `Database migration history (${migrations.length} entries) does not match a supported schema profile (0.1.10-lazurio.7 or 0.1.14-lazurio.1).`,
    });
  }
  if (profile === "0.1.14-lazurio.1" && !tables.has("workflow_steps")) {
    throw new HistoryRecoveryError({
      code: "unsupported_schema",
      detail: 'Database profile 0.1.14-lazurio.1 is missing required table "workflow_steps".',
    });
  }
  return { profile, tables };
}

function countQuery(
  db: NodeSqlite.DatabaseSync,
  sql: string,
  ...params: ReadonlyArray<string | number>
): number {
  const row = db.prepare(sql).get(...params) as { readonly count: number } | undefined;
  return Number(row?.count ?? 0);
}

function parseAttachmentsArray(
  raw: unknown,
  label: string,
): ReadonlyArray<SupportedHistoryAttachment> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new HistoryRecoveryError({
      code: "attachment_invalid",
      detail: `${label} attachments field is not an array.`,
    });
  }
  const decoded: SupportedHistoryAttachment[] = [];
  for (const entry of raw) {
    try {
      decoded.push(decodeSupportedAttachment(entry, { onExcessProperty: "error" }));
    } catch {
      throw new HistoryRecoveryError({
        code: "attachment_invalid",
        detail: `${label} contains an unsupported or malformed attachment.`,
      });
    }
  }
  return decoded;
}

function mergeMessageAndItemAttachments(
  messageAttachments: ReadonlyArray<SupportedHistoryAttachment>,
  itemAttachments: ReadonlyArray<SupportedHistoryAttachment>,
  messageId: string,
): ReadonlyArray<SupportedHistoryAttachment> {
  const byId = new Map<string, SupportedHistoryAttachment>();
  for (const att of [...messageAttachments, ...itemAttachments]) {
    const prev = byId.get(att.id);
    if (prev !== undefined) {
      if (JSON.stringify(prev) !== JSON.stringify(att)) {
        throw new HistoryRecoveryError({
          code: "attachment_invalid",
          detail: `Conflicting attachment metadata for attachment ${att.id} in message ${messageId}.`,
        });
      }
      continue;
    }
    byId.set(att.id, att);
  }
  return [...byId.values()];
}

function resolveDestinationThreadDefaults(
  settingsPath: string,
  projectId: ProjectId,
): {
  readonly modelSelection: ModelSelection;
  readonly providerInstanceId: ProviderInstanceId;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: typeof DEFAULT_PROVIDER_INTERACTION_MODE;
} {
  let modelSelection: ModelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: DEFAULT_MODEL,
  };
  let runtimeMode: RuntimeMode = DEFAULT_RESTORE_RUNTIME_MODE;

  if (NodeFS.existsSync(settingsPath)) {
    const raw = NodeFS.readFileSync(settingsPath, "utf8");
    const parsed = decodeDestinationSettings(raw);
    if (Option.isSome(parsed)) {
      if (parsed.value.defaultModelSelection) {
        modelSelection = parsed.value.defaultModelSelection;
      }
      if (parsed.value.defaultRuntimeMode) {
        runtimeMode = parsed.value.defaultRuntimeMode;
      }
      const projOverride = decodeDestinationProjectOverride(
        parsed.value.projectSettingsOverrides?.[projectId],
      );
      if (Option.isSome(projOverride)) {
        if (projOverride.value.defaultModelSelection) {
          modelSelection = projOverride.value.defaultModelSelection;
        }
        if (projOverride.value.defaultRuntimeMode) {
          runtimeMode = projOverride.value.defaultRuntimeMode;
        }
      }
    }
  }

  return {
    modelSelection,
    providerInstanceId: modelSelection.instanceId,
    runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  };
}

const withStoppedServerLock = Effect.fn("LazurioHistoryRecovery.withStoppedServerLock")(function* <
  A,
  E,
  R,
>(
  stateDir: string,
  effect: Effect.Effect<A, E, R>,
  options?: { readonly allowMissingLockFileForDryRun?: boolean },
) {
  const paths = resolveHistoryPaths(stateDir);
  if (!NodeFS.existsSync(paths.dbPath)) {
    return yield* failRecovery("database_missing", `Database file not found at ${paths.dbPath}.`);
  }
  const lockPath = NodePath.join(paths.stateDir, "server-owner.sqlite");
  if (options?.allowMissingLockFileForDryRun === true && !NodeFS.existsSync(lockPath)) {
    if (ServerOwnership.isServerOwnershipHeld(paths.serverRuntimeStatePath)) {
      return yield* failRecovery(
        "server_running",
        `A T3 Code server already owns ${paths.stateDir}. Stop that server, then retry.`,
      );
    }
    return yield* effect;
  }
  return yield* Effect.scoped(
    ServerOwnership.holdServerOwnershipLock(paths.serverRuntimeStatePath).pipe(
      Effect.mapError(
        (cause) =>
          new HistoryRecoveryError({
            code: "server_running",
            detail: cause.message,
          }),
      ),
      Effect.andThen(effect),
    ),
  );
});

function buildRestoreEvents(
  thread: HistoryArchiveThread,
  defaults: ReturnType<typeof resolveDestinationThreadDefaults>,
): {
  readonly createdEventId: EventId;
  readonly allEventIds: ReadonlyArray<EventId>;
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
} {
  const createdAtOpt = DateTime.make(thread.createdAt);
  const updatedAtOpt = DateTime.make(thread.updatedAt);
  if (Option.isNone(createdAtOpt) || Option.isNone(updatedAtOpt)) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive thread timestamps are not valid UTC ISO-8601 values.",
    });
  }
  const createdEventId = EventId.make(`${HISTORY_EVENT_PREFIX}:${thread.threadId}:created`);
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "server",
    id: thread.threadId,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: defaults.providerInstanceId,
    modelSelection: defaults.modelSelection,
    runtimeMode: defaults.runtimeMode,
    interactionMode: defaults.interactionMode,
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: null,
    historyOrigin: "v1_import",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: thread.threadId,
    },
    forkedFrom: null,
    createdAt: createdAtOpt.value,
    updatedAt: updatedAtOpt.value,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: null,
    deletedAt: null,
  };

  const events: OrchestrationV2DomainEvent[] = [
    {
      id: createdEventId,
      type: "thread.created",
      threadId: thread.threadId,
      providerInstanceId: defaults.providerInstanceId,
      occurredAt: createdAtOpt.value,
      payload: appThread,
    },
  ];

  for (const msg of thread.messages) {
    const msgCreated = DateTime.make(msg.createdAt);
    const msgUpdated = DateTime.make(msg.updatedAt);
    if (Option.isNone(msgCreated) || Option.isNone(msgUpdated)) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive message ${msg.messageId} has an invalid UTC timestamp.`,
      });
    }
    const messagePayload: OrchestrationV2ConversationMessage = {
      createdBy: msg.role === "user" ? "user" : "agent",
      creationSource: "server",
      id: msg.messageId,
      threadId: thread.threadId,
      runId: null,
      nodeId: null,
      role: msg.role,
      text: msg.text,
      attachments: msg.attachments,
      streaming: false,
      createdAt: msgCreated.value,
      updatedAt: msgUpdated.value,
    };
    const baseItem = {
      id: msg.turnItemId,
      threadId: thread.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: msg.sequenceIndex,
      status: "completed" as const,
      title: null,
      startedAt: msgCreated.value,
      completedAt: msgUpdated.value,
      updatedAt: msgUpdated.value,
    };
    const turnItemPayload: OrchestrationV2TurnItem =
      msg.role === "user"
        ? {
            ...baseItem,
            createdBy: "user",
            creationSource: "server",
            type: "user_message",
            messageId: msg.messageId,
            inputIntent: "turn_start",
            text: msg.text,
            attachments: msg.attachments,
          }
        : {
            ...baseItem,
            type: "assistant_message",
            messageId: msg.messageId,
            text: msg.text,
            ...(msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
            streaming: false,
          };

    events.push(
      {
        id: EventId.make(`${HISTORY_EVENT_PREFIX}:${thread.threadId}:message:${msg.messageId}`),
        type: "message.updated",
        threadId: thread.threadId,
        occurredAt: msgUpdated.value,
        payload: messagePayload,
      },
      {
        id: EventId.make(`${HISTORY_EVENT_PREFIX}:${thread.threadId}:turn-item:${msg.turnItemId}`),
        type: "turn-item.updated",
        threadId: thread.threadId,
        occurredAt: msgUpdated.value,
        payload: turnItemPayload,
      },
    );
  }

  return {
    createdEventId,
    allEventIds: events.map((event) => event.id),
    events,
  };
}

interface VerifiedArchiveBundle {
  readonly manifest: HistoryArchiveManifest;
  readonly thread: HistoryArchiveThread;
  readonly attachmentBytesByRelativePath: ReadonlyMap<string, Uint8Array>;
}

function readAndVerifyArchive(archiveDir: string): VerifiedArchiveBundle {
  let rootStat: NodeFS.Stats;
  try {
    rootStat = NodeFS.lstatSync(archiveDir);
  } catch {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: `Archive directory not found at ${archiveDir}.`,
    });
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive path must be a regular directory.",
    });
  }

  const rootEntries = NodeFS.readdirSync(archiveDir).sort();
  for (const name of rootEntries) {
    if (name !== "manifest.json" && name !== "thread.json" && name !== "attachments") {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive contains unexpected top-level entry "${name}".`,
      });
    }
  }
  if (!rootEntries.includes("manifest.json") || !rootEntries.includes("thread.json")) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive is incomplete: manifest.json and thread.json are required.",
    });
  }

  const manifestPath = NodePath.join(archiveDir, "manifest.json");
  if (!NodeFS.lstatSync(manifestPath).isFile()) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive manifest.json must be a regular file.",
    });
  }
  const manifestParsed = parseStrictHistoryManifest(NodeFS.readFileSync(manifestPath, "utf8"));
  if (!manifestParsed.ok) {
    throw new HistoryRecoveryError({ code: "archive_invalid", detail: manifestParsed.reason });
  }
  const manifest = manifestParsed.value;

  const threadPath = NodePath.join(archiveDir, "thread.json");
  if (!NodeFS.lstatSync(threadPath).isFile()) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive thread.json must be a regular file.",
    });
  }
  const threadBytes = NodeFS.readFileSync(threadPath);
  if (threadBytes.length !== manifest.threadFile.sizeBytes) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive thread.json byte size does not match manifest.",
    });
  }
  if (sha256Hex(threadBytes) !== manifest.threadFile.sha256) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive thread.json SHA-256 checksum mismatch.",
    });
  }

  const threadParsed = parseStrictHistoryThread(threadBytes.toString("utf8"));
  if (!threadParsed.ok) {
    throw new HistoryRecoveryError({ code: "archive_invalid", detail: threadParsed.reason });
  }
  const thread = threadParsed.value;

  if (
    thread.threadId !== manifest.threadId ||
    thread.projectId !== manifest.projectId ||
    thread.projectWorkspaceRoot !== manifest.projectWorkspaceRoot ||
    thread.messages.length !== manifest.messageCount
  ) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive manifest metadata does not match thread.json.",
    });
  }

  const seenMessageIds = new Set<string>();
  const seenTurnItemIds = new Set<string>();
  const referencedByRelPath = new Map<string, SupportedHistoryAttachment>();
  for (let i = 0; i < thread.messages.length; i++) {
    const msg = thread.messages[i]!;
    if (msg.sequenceIndex !== i + 1) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive message sequenceIndex must be contiguous 1..N (got ${msg.sequenceIndex} at index ${i}).`,
      });
    }
    if (seenMessageIds.has(msg.messageId)) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive contains duplicate messageId ${msg.messageId}.`,
      });
    }
    if (seenTurnItemIds.has(msg.turnItemId)) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive contains duplicate turnItemId ${msg.turnItemId}.`,
      });
    }
    seenMessageIds.add(msg.messageId);
    seenTurnItemIds.add(msg.turnItemId);

    for (const att of msg.attachments) {
      if (parseThreadSegmentFromAttachmentId(att.id) === PENDING_ATTACHMENT_THREAD_SEGMENT) {
        throw new HistoryRecoveryError({
          code: "attachment_invalid",
          detail: `Archive references pending attachment ${att.id}.`,
        });
      }
      const rel = attachmentRelativePath(att);
      if (rel === null || rel.includes("/") || rel.includes("\\") || rel.includes("..")) {
        throw new HistoryRecoveryError({
          code: "attachment_invalid",
          detail: `Archive attachment ${att.id} has an invalid relative path.`,
        });
      }
      const prev = referencedByRelPath.get(rel);
      if (prev !== undefined && JSON.stringify(prev) !== JSON.stringify(att)) {
        throw new HistoryRecoveryError({
          code: "attachment_invalid",
          detail: `Archive contains conflicting attachment definitions for ${rel}.`,
        });
      }
      referencedByRelPath.set(rel, att);
    }
  }

  if (
    manifest.attachments.length !== manifest.attachmentCount ||
    manifest.attachments.length !== referencedByRelPath.size
  ) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive attachment count does not match manifest and message references.",
    });
  }

  const archiveAttachmentsDir = NodePath.join(archiveDir, "attachments");
  const expectedRelPaths = new Set<string>();
  const attachmentBytesByRelativePath = new Map<string, Uint8Array>();
  for (const entry of manifest.attachments) {
    const referenced = referencedByRelPath.get(entry.relativePath);
    if (referenced === undefined || referenced.id !== entry.attachmentId) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive manifest attachment entry ${entry.attachmentId} is not referenced by thread.json.`,
      });
    }
    if (expectedRelPaths.has(entry.relativePath)) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive manifest lists duplicate attachment path ${entry.relativePath}.`,
      });
    }
    expectedRelPaths.add(entry.relativePath);

    const filePath = NodePath.join(archiveAttachmentsDir, entry.relativePath);
    let fileStat: NodeFS.Stats;
    try {
      fileStat = NodeFS.lstatSync(filePath);
    } catch {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive is missing attachment file for ${entry.attachmentId}.`,
      });
    }
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new HistoryRecoveryError({
        code: "attachment_invalid",
        detail: `Archive attachment ${entry.attachmentId} must be a regular file.`,
      });
    }
    const bytes = NodeFS.readFileSync(filePath);
    if (bytes.length !== entry.sizeBytes || bytes.length !== referenced.sizeBytes) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive attachment ${entry.attachmentId} size mismatch.`,
      });
    }
    if (sha256Hex(bytes) !== entry.sha256) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: `Archive attachment ${entry.attachmentId} SHA-256 checksum mismatch.`,
      });
    }
    attachmentBytesByRelativePath.set(entry.relativePath, bytes);
  }

  if (NodeFS.existsSync(archiveAttachmentsDir)) {
    const attDirStat = NodeFS.lstatSync(archiveAttachmentsDir);
    if (!attDirStat.isDirectory() || attDirStat.isSymbolicLink()) {
      throw new HistoryRecoveryError({
        code: "archive_invalid",
        detail: "Archive attachments entry must be a regular directory.",
      });
    }
    for (const fileName of NodeFS.readdirSync(archiveAttachmentsDir)) {
      if (!expectedRelPaths.has(fileName)) {
        throw new HistoryRecoveryError({
          code: "archive_invalid",
          detail: `Archive attachments directory contains unexpected file "${fileName}".`,
        });
      }
    }
  } else if (expectedRelPaths.size > 0) {
    throw new HistoryRecoveryError({
      code: "archive_invalid",
      detail: "Archive is missing attachments directory.",
    });
  }

  return { manifest, thread, attachmentBytesByRelativePath };
}

function verifyDestinationTargetAndCollisionsReadOnly(
  db: NodeSqlite.DatabaseSync,
  attachmentsDir: string,
  bundle: VerifiedArchiveBundle,
  allEventIds: ReadonlyArray<EventId>,
): void {
  const { profile, tables } = inspectSchemaProfile(db);
  if (profile !== bundle.manifest.schemaProfile) {
    throw new HistoryRecoveryError({
      code: "schema_mismatch",
      detail: `Archive schema profile (${bundle.manifest.schemaProfile}) does not match destination database (${profile}). Cross-version restore is not supported.`,
    });
  }

  const projectRow = db
    .prepare(
      "SELECT project_id, title, workspace_root, deleted_at FROM projection_projects WHERE project_id = ?",
    )
    .get(bundle.thread.projectId) as
    | {
        readonly project_id: string;
        readonly title: string;
        readonly workspace_root: string;
        readonly deleted_at: string | null;
      }
    | undefined;

  if (projectRow === undefined || projectRow.deleted_at !== null) {
    throw new HistoryRecoveryError({
      code: "project_not_found",
      detail: `Destination project ${bundle.thread.projectId} does not exist or is deleted.`,
    });
  }
  const destRoot = normalizeWorkspacePathForMatch(projectRow.workspace_root);
  const srcRoot = normalizeWorkspacePathForMatch(bundle.thread.projectWorkspaceRoot);
  if (destRoot !== srcRoot) {
    throw new HistoryRecoveryError({
      code: "project_mismatch",
      detail: `Destination project ${bundle.thread.projectId} workspace root does not match archive project workspace.`,
    });
  }
  if (!NodeFS.existsSync(projectRow.workspace_root)) {
    throw new HistoryRecoveryError({
      code: "project_mismatch",
      detail: `Destination project ${bundle.thread.projectId} workspace directory does not exist on disk.`,
    });
  }

  const tid = bundle.thread.threadId;
  if (
    countQuery(
      db,
      "SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads WHERE thread_id = ?",
      tid,
    ) > 0 ||
    countQuery(db, "SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = ?", tid) >
      0 ||
    (tables.has("orchestration_v2_events") &&
      countQuery(
        db,
        "SELECT COUNT(*) AS count FROM orchestration_v2_events WHERE thread_id = ?",
        tid,
      ) > 0) ||
    countQuery(
      db,
      "SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ?",
      tid,
    ) > 0 ||
    countQuery(
      db,
      "SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items WHERE thread_id = ?",
      tid,
    ) > 0 ||
    countQuery(
      db,
      "SELECT COUNT(*) AS count FROM orchestration_v2_turn_item_positions WHERE thread_id = ?",
      tid,
    ) > 0 ||
    countQuery(
      db,
      "SELECT COUNT(*) AS count FROM orchestration_v2_legacy_imports WHERE thread_id = ?",
      tid,
    ) > 0
  ) {
    throw new HistoryRecoveryError({
      code: "collision",
      detail: `Destination database already contains records or a tombstone for thread ${tid}.`,
    });
  }
  if (
    countQuery(db, "SELECT COUNT(*) AS count FROM scheduled_tasks WHERE thread_id = ?", tid) > 0
  ) {
    throw new HistoryRecoveryError({
      code: "collision",
      detail: `Destination scheduled_tasks already references thread ${tid}.`,
    });
  }
  if (
    tables.has("workflow_steps") &&
    countQuery(db, "SELECT COUNT(*) AS count FROM workflow_steps WHERE thread_id = ?", tid) > 0
  ) {
    throw new HistoryRecoveryError({
      code: "collision",
      detail: `Destination workflow_steps already references thread ${tid}.`,
    });
  }

  for (const msg of bundle.thread.messages) {
    if (
      countQuery(
        db,
        "SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE message_id = ?",
        msg.messageId,
      ) > 0
    ) {
      throw new HistoryRecoveryError({
        code: "collision",
        detail: `Destination database already contains message ${msg.messageId}.`,
      });
    }
    if (
      countQuery(
        db,
        "SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ?",
        msg.turnItemId,
      ) > 0 ||
      countQuery(
        db,
        "SELECT COUNT(*) AS count FROM orchestration_v2_turn_item_positions WHERE turn_item_id = ?",
        msg.turnItemId,
      ) > 0
    ) {
      throw new HistoryRecoveryError({
        code: "collision",
        detail: `Destination database already contains turn item ${msg.turnItemId}.`,
      });
    }
  }
  for (const eventId of allEventIds) {
    if (
      countQuery(
        db,
        "SELECT COUNT(*) AS count FROM orchestration_events WHERE event_id = ?",
        eventId,
      ) > 0 ||
      (tables.has("orchestration_v2_events") &&
        countQuery(
          db,
          "SELECT COUNT(*) AS count FROM orchestration_v2_events WHERE event_id = ?",
          eventId,
        ) > 0)
    ) {
      throw new HistoryRecoveryError({
        code: "collision",
        detail: `Destination database already contains event ${eventId}.`,
      });
    }
  }

  for (const entry of bundle.manifest.attachments) {
    const targetPath = NodePath.join(attachmentsDir, entry.relativePath);
    if (NodeFS.existsSync(targetPath)) {
      throw new HistoryRecoveryError({
        code: "collision",
        detail: `Destination attachments directory already contains file for attachment ${entry.attachmentId}.`,
      });
    }
  }
}

const verifyDestinationInTransaction = Effect.fn("LazurioHistoryRecovery.verifyInTransaction")(
  function* (
    sql: SqlClient.SqlClient,
    attachmentsDir: string,
    bundle: VerifiedArchiveBundle,
    allEventIds: ReadonlyArray<EventId>,
  ) {
    const migrations = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
    `;
    const profile = matchHistorySchemaProfile(migrations);
    if (profile !== bundle.manifest.schemaProfile) {
      return yield* failRecovery(
        "schema_mismatch",
        `Destination database schema profile changed or does not match archive (${bundle.manifest.schemaProfile}).`,
      );
    }

    const projectRows = yield* sql<{
      readonly project_id: string;
      readonly workspace_root: string;
      readonly deleted_at: string | null;
    }>`
      SELECT project_id, workspace_root, deleted_at
      FROM projection_projects
      WHERE project_id = ${bundle.thread.projectId}
    `;
    const project = projectRows[0];
    if (project === undefined || project.deleted_at !== null) {
      return yield* failRecovery(
        "project_not_found",
        `Destination project ${bundle.thread.projectId} does not exist or is deleted.`,
      );
    }
    if (
      normalizeWorkspacePathForMatch(project.workspace_root) !==
      normalizeWorkspacePathForMatch(bundle.thread.projectWorkspaceRoot)
    ) {
      return yield* failRecovery(
        "project_mismatch",
        `Destination project ${bundle.thread.projectId} workspace root does not match archive.`,
      );
    }

    const tid = bundle.thread.threadId;
    const countSql = (rows: ReadonlyArray<{ readonly count: number }>) =>
      Number(rows[0]?.count ?? 0);
    const hasLegacyV2EventsTable =
      countSql(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM sqlite_master
          WHERE type = 'table' AND name = 'orchestration_v2_events'
        `,
      ) > 0;

    if (
      countSql(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads WHERE thread_id = ${tid}
        `,
      ) > 0 ||
      countSql(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = ${tid}
        `,
      ) > 0 ||
      (hasLegacyV2EventsTable &&
        countSql(
          yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_events WHERE thread_id = ${tid}
          `,
        ) > 0) ||
      countSql(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${tid}
        `,
      ) > 0 ||
      countSql(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items WHERE thread_id = ${tid}
        `,
      ) > 0 ||
      countSql(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_turn_item_positions WHERE thread_id = ${tid}
        `,
      ) > 0 ||
      countSql(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_legacy_imports WHERE thread_id = ${tid}
        `,
      ) > 0 ||
      countSql(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM scheduled_tasks WHERE thread_id = ${tid}
        `,
      ) > 0
    ) {
      return yield* failRecovery(
        "collision",
        `Destination database has a collision or schedule reference for thread ${tid}.`,
      );
    }

    if (profile === "0.1.14-lazurio.1") {
      if (
        countSql(
          yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM workflow_steps WHERE thread_id = ${tid}
          `,
        ) > 0
      ) {
        return yield* failRecovery(
          "collision",
          `Destination workflow_steps already references thread ${tid}.`,
        );
      }
    }

    for (const msg of bundle.thread.messages) {
      if (
        countSql(
          yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE message_id = ${msg.messageId}
          `,
        ) > 0
      ) {
        return yield* failRecovery(
          "collision",
          `Destination database already contains message ${msg.messageId}.`,
        );
      }
      if (
        countSql(
          yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${msg.turnItemId}
          `,
        ) > 0 ||
        countSql(
          yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_turn_item_positions WHERE turn_item_id = ${msg.turnItemId}
          `,
        ) > 0
      ) {
        return yield* failRecovery(
          "collision",
          `Destination database already contains turn item ${msg.turnItemId}.`,
        );
      }
    }

    for (const eventId of allEventIds) {
      if (
        countSql(
          yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_events WHERE event_id = ${eventId}
          `,
        ) > 0 ||
        (hasLegacyV2EventsTable &&
          countSql(
            yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM orchestration_v2_events WHERE event_id = ${eventId}
            `,
          ) > 0)
      ) {
        return yield* failRecovery(
          "collision",
          `Destination database already contains event ${eventId}.`,
        );
      }
    }

    for (const entry of bundle.manifest.attachments) {
      if (NodeFS.existsSync(NodePath.join(attachmentsDir, entry.relativePath))) {
        return yield* failRecovery(
          "collision",
          `Destination attachments directory already contains file for attachment ${entry.attachmentId}.`,
        );
      }
    }
  },
);

function hasPendingJournalArtifacts(paths: HistoryStatePaths): boolean {
  if (NodeFS.existsSync(paths.journalPath)) {
    return true;
  }
  if (!NodeFS.existsSync(paths.journalDir)) {
    return false;
  }
  const stat = NodeFS.lstatSync(paths.journalDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return true;
  }
  return NodeFS.readdirSync(paths.journalDir).length > 0;
}

function removeJournalArtifacts(paths: HistoryStatePaths, stagedDirName: string): void {
  const stagedDir = NodePath.join(paths.journalDir, stagedDirName);
  NodeFS.rmSync(stagedDir, { recursive: true, force: true });
  NodeFS.rmSync(paths.journalPath, { force: true });
  if (NodeFS.existsSync(paths.journalDir)) {
    for (const entry of NodeFS.readdirSync(paths.journalDir)) {
      if (JOURNAL_TMP_PATTERN.test(entry)) {
        NodeFS.rmSync(NodePath.join(paths.journalDir, entry), { force: true });
      }
    }
  }
  fsyncDirectory(paths.journalDir);
  try {
    if (NodeFS.existsSync(paths.journalDir) && NodeFS.readdirSync(paths.journalDir).length === 0) {
      NodeFS.rmdirSync(paths.journalDir);
    }
  } catch {
    // Leave journalDir if non-empty.
  }
}

export const exportThreadHistory = Effect.fn("LazurioHistoryRecovery.export")(function* (
  input: ExportThreadHistoryInput,
) {
  const paths = resolveHistoryPaths(input.stateDir);
  const exportedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* withStoppedServerLock(
    input.stateDir,
    Effect.try({
      try: (): ExportThreadHistoryResult => {
        if (hasPendingJournalArtifacts(paths)) {
          throw new HistoryRecoveryError({
            code: "pending_recovery_journal",
            detail:
              "An interrupted history restore journal exists in this T3 home. Run `t3 lazurio history recover` before exporting.",
          });
        }
        const resolvedOutputDir = NodePath.resolve(input.outputDir);
        if (NodeFS.existsSync(resolvedOutputDir)) {
          throw new HistoryRecoveryError({
            code: "archive_exists",
            detail: `Output path already exists: ${resolvedOutputDir}.`,
          });
        }

        const extracted = withReadOnlyDatabase(paths.dbPath, (db) => {
          const { profile, tables } = inspectSchemaProfile(db);
          const tid = input.threadId;

          const threadRow = db
            .prepare(
              `SELECT thread_id, project_id, title, active_provider_thread_id, created_at, updated_at, deleted_at, payload_json
               FROM orchestration_v2_projection_threads
               WHERE thread_id = ?`,
            )
            .get(tid) as
            | {
                readonly thread_id: string;
                readonly project_id: string;
                readonly title: string;
                readonly active_provider_thread_id: string | null;
                readonly created_at: string;
                readonly updated_at: string;
                readonly deleted_at: string | null;
                readonly payload_json: string;
              }
            | undefined;

          if (threadRow === undefined) {
            throw new HistoryRecoveryError({
              code: "thread_not_found",
              detail: `Thread ${tid} was not found in statev2.sqlite.`,
            });
          }
          const threadPayload = parseJsonObject(threadRow.payload_json, "thread");
          if (threadRow.deleted_at !== null || threadPayload.deletedAt !== null) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} is deleted and cannot be exported.`,
            });
          }

          const lineage = isPlainRecord(threadPayload.lineage) ? threadPayload.lineage : null;
          if (
            lineage === null ||
            lineage.parentThreadId !== null ||
            lineage.relationshipToParent !== null ||
            lineage.rootThreadId !== tid ||
            lineage.sideChat === true ||
            lineage.workflowStep === true ||
            threadPayload.forkedFrom !== null
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} is not a standalone root thread (fork, subagent, side chat, or workflow step).`,
            });
          }
          if (
            threadPayload.linkOrigin != null ||
            threadPayload.delegatedFrom != null ||
            threadPayload.workflowRun != null ||
            threadPayload.handoff != null
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} has linked-environment, delegated, workflow, or handoff metadata not supported by V1 recovery.`,
            });
          }

          if (
            countQuery(
              db,
              "SELECT COUNT(*) AS count FROM orchestration_v2_projection_subagents WHERE thread_id = ? OR child_thread_id = ?",
              tid,
              tid,
            ) > 0
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} is associated with subagent activity and cannot be exported.`,
            });
          }

          const childThreads = countQuery(
            db,
            `SELECT COUNT(*) AS count
             FROM orchestration_v2_projection_threads
             WHERE deleted_at IS NULL
               AND (
                 json_extract(payload_json, '$.lineage.parentThreadId') = ?
                 OR (json_extract(payload_json, '$.lineage.rootThreadId') = ? AND thread_id != ?)
               )`,
            tid,
            tid,
            tid,
          );
          if (childThreads > 0) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} has dependent child or forked threads.`,
            });
          }

          const projectRow = db
            .prepare(
              "SELECT project_id, title, workspace_root, deleted_at FROM projection_projects WHERE project_id = ?",
            )
            .get(threadRow.project_id) as
            | {
                readonly project_id: string;
                readonly title: string;
                readonly workspace_root: string;
                readonly deleted_at: string | null;
              }
            | undefined;
          if (
            projectRow === undefined ||
            projectRow.deleted_at !== null ||
            projectRow.workspace_root.trim() === ""
          ) {
            throw new HistoryRecoveryError({
              code: "project_not_found",
              detail: `Project ${threadRow.project_id} for thread ${tid} is missing or deleted.`,
            });
          }

          if (
            countQuery(
              db,
              "SELECT COUNT(*) AS count FROM orchestration_v2_legacy_imports WHERE thread_id = ? AND transcript_imported_at IS NULL",
              tid,
            ) > 0
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} has an unfinished V1 legacy transcript import.`,
            });
          }

          const runs = db
            .prepare(
              "SELECT run_id, status, payload_json FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal ASC",
            )
            .all(tid) as Array<{
            readonly run_id: string;
            readonly status: string;
            readonly payload_json: string;
          }>;
          for (const run of runs) {
            if (ACTIVE_OR_DISALLOWED_RUN_STATUSES.has(run.status)) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Thread ${tid} has a non-completed or rolled-back run (${run.status}).`,
              });
            }
            const runPayload = parseJsonObject(run.payload_json, `run ${run.run_id}`);
            const cancelledBeforeStart =
              run.status === "cancelled" &&
              (runPayload.startedAt === null || runPayload.startedAt === undefined);
            if (runPayload.freshContext === true && !cancelledBeforeStart) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Thread ${tid} contains a clean-context boundary and cannot be flattened into portable history.`,
              });
            }
          }

          if (
            countQuery(
              db,
              "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ? AND (status = 'pending' OR resolved_at IS NULL)",
              tid,
            ) > 0
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} has unresolved runtime requests.`,
            });
          }

          if (
            countQuery(
              db,
              "SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox WHERE thread_id = ? AND status IN ('pending', 'running')",
              tid,
            ) > 0
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} has pending or running outbox effects.`,
            });
          }

          if (
            countQuery(
              db,
              `SELECT COUNT(*) AS count
               FROM orchestration_v2_thread_launch_workflows
               WHERE thread_id = ? AND status NOT IN ('completed', 'failed', 'cancelled')`,
              tid,
            ) > 0
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} has an active launch workflow.`,
            });
          }

          if (
            countQuery(
              db,
              "SELECT COUNT(*) AS count FROM scheduled_tasks WHERE thread_id = ?",
              tid,
            ) > 0
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} is bound to a scheduled task.`,
            });
          }
          if (
            tables.has("workflow_steps") &&
            countQuery(
              db,
              "SELECT COUNT(*) AS count FROM workflow_steps WHERE thread_id = ?",
              tid,
            ) > 0
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} is bound to a workflow step.`,
            });
          }

          if (
            countQuery(
              db,
              `SELECT COUNT(*) AS count
               FROM orchestration_v2_projection_turn_items
               WHERE thread_id = ? AND status IN ('pending', 'running', 'in_progress', 'streaming')`,
              tid,
            ) > 0
          ) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} contains active or incomplete turn items.`,
            });
          }

          const messageRows = db
            .prepare(
              `SELECT message_id, role, streaming, created_at, updated_at, payload_json
               FROM orchestration_v2_projection_messages
               WHERE thread_id = ?`,
            )
            .all(tid) as Array<{
            readonly message_id: string;
            readonly role: string;
            readonly streaming: number;
            readonly created_at: string;
            readonly updated_at: string;
            readonly payload_json: string;
          }>;
          const messageById = new Map<
            string,
            {
              readonly row: (typeof messageRows)[number];
              readonly payload: Record<string, unknown>;
            }
          >();
          for (const row of messageRows) {
            const payload = parseJsonObject(row.payload_json, `message ${row.message_id}`);
            if (row.streaming !== 0 || payload.streaming === true) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Thread ${tid} contains a streaming message (${row.message_id}).`,
              });
            }
            if (row.role !== "user" && row.role !== "assistant") {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Thread ${tid} contains unsupported message role "${row.role}".`,
              });
            }
            messageById.set(row.message_id, { row, payload });
          }

          const itemRows = db
            .prepare(
              `SELECT item.turn_item_id, item.type, item.status, item.ordinal AS item_ordinal,
                      pos.ordinal AS pos_ordinal, item.updated_at, item.payload_json
               FROM orchestration_v2_projection_turn_items item
               LEFT JOIN orchestration_v2_turn_item_positions pos
                 ON pos.thread_id = item.thread_id AND pos.turn_item_id = item.turn_item_id
               WHERE item.thread_id = ? AND item.type IN ('user_message', 'assistant_message')
               ORDER BY COALESCE(pos.ordinal, item.ordinal) ASC, item.turn_item_id ASC`,
            )
            .all(tid) as Array<{
            readonly turn_item_id: string;
            readonly type: "user_message" | "assistant_message";
            readonly status: string;
            readonly item_ordinal: number;
            readonly pos_ordinal: number | null;
            readonly updated_at: string;
            readonly payload_json: string;
          }>;

          const messages: HistoryArchiveMessage[] = [];
          const consumedMessageIds = new Set<string>();
          const attachmentsByRelPath = new Map<
            string,
            { readonly entry: HistoryArchiveAttachmentEntry; readonly bytes: Uint8Array }
          >();

          for (const item of itemRows) {
            if (item.status !== "completed") {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Thread ${tid} contains incomplete conversation item ${item.turn_item_id} (${item.status}).`,
              });
            }
            const itemPayload = parseJsonObject(
              item.payload_json,
              `turn item ${item.turn_item_id}`,
            );
            if (itemPayload.streaming === true) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Thread ${tid} contains streaming turn item ${item.turn_item_id}.`,
              });
            }
            if (itemPayload.scheduledTaskId !== undefined) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Thread ${tid} contains scheduled-task generated message ${item.turn_item_id}.`,
              });
            }
            const messageId =
              typeof itemPayload.messageId === "string" ? itemPayload.messageId : null;
            if (messageId === null) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Conversation turn item ${item.turn_item_id} is missing messageId.`,
              });
            }
            if (consumedMessageIds.has(messageId)) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Multiple turn items reference the same message ${messageId}.`,
              });
            }
            const msgRecord = messageById.get(messageId);
            if (msgRecord === undefined) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Conversation turn item ${item.turn_item_id} references missing message ${messageId}.`,
              });
            }
            consumedMessageIds.add(messageId);

            const expectedRole = item.type === "user_message" ? "user" : "assistant";
            if (msgRecord.row.role !== expectedRole) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Role mismatch between message ${messageId} and turn item ${item.turn_item_id}.`,
              });
            }

            const msgText =
              typeof msgRecord.payload.text === "string" ? msgRecord.payload.text : null;
            const itemText = typeof itemPayload.text === "string" ? itemPayload.text : null;
            const resolvedText = itemPayload.textOmitted === true ? msgText : (msgText ?? itemText);
            if (resolvedText === null) {
              throw new HistoryRecoveryError({
                code: "thread_ineligible",
                detail: `Message ${messageId} has missing text payload.`,
              });
            }

            const msgAtts = parseAttachmentsArray(
              msgRecord.payload.attachments,
              `message ${messageId}`,
            );
            const itemAtts = parseAttachmentsArray(
              itemPayload.attachments,
              `turn item ${item.turn_item_id}`,
            );
            const mergedAttachments = mergeMessageAndItemAttachments(msgAtts, itemAtts, messageId);

            for (const att of mergedAttachments) {
              if (
                parseThreadSegmentFromAttachmentId(att.id) === PENDING_ATTACHMENT_THREAD_SEGMENT
              ) {
                throw new HistoryRecoveryError({
                  code: "attachment_invalid",
                  detail: `Attachment ${att.id} is still pending.`,
                });
              }
              const relPath = attachmentRelativePath(att);
              const absPath = resolveAttachmentPath({
                attachmentsDir: paths.attachmentsDir,
                attachment: att,
              });
              if (relPath === null || absPath === null) {
                throw new HistoryRecoveryError({
                  code: "attachment_invalid",
                  detail: `Could not resolve safe path for attachment ${att.id}.`,
                });
              }
              let stat: NodeFS.Stats;
              try {
                stat = NodeFS.lstatSync(absPath);
              } catch {
                throw new HistoryRecoveryError({
                  code: "attachment_invalid",
                  detail: `Attachment file is missing on disk for ${att.id}.`,
                });
              }
              if (!stat.isFile() || stat.isSymbolicLink()) {
                throw new HistoryRecoveryError({
                  code: "attachment_invalid",
                  detail: `Attachment ${att.id} must be a regular file.`,
                });
              }
              const bytes = NodeFS.readFileSync(absPath);
              if (bytes.length !== att.sizeBytes) {
                throw new HistoryRecoveryError({
                  code: "attachment_invalid",
                  detail: `Attachment ${att.id} byte size on disk does not match metadata.`,
                });
              }
              const digest = sha256Hex(bytes);
              const existing = attachmentsByRelPath.get(relPath);
              if (existing !== undefined) {
                if (existing.entry.attachmentId !== att.id || existing.entry.sha256 !== digest) {
                  throw new HistoryRecoveryError({
                    code: "attachment_invalid",
                    detail: `Conflicting attachment files map to ${relPath}.`,
                  });
                }
              } else {
                attachmentsByRelPath.set(relPath, {
                  entry: {
                    attachmentId: att.id,
                    relativePath: relPath,
                    sizeBytes: bytes.length,
                    sha256: digest,
                  },
                  bytes,
                });
              }
            }

            messages.push({
              sequenceIndex: messages.length + 1,
              turnItemId: TurnItemId.make(item.turn_item_id),
              messageId: MessageId.make(messageId),
              role: expectedRole,
              createdAt: msgRecord.row.created_at,
              updatedAt: msgRecord.row.updated_at,
              text: resolvedText,
              attachments: mergedAttachments,
            });
          }

          if (consumedMessageIds.size !== messageById.size) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} has orphan message rows without matching timeline items.`,
            });
          }
          if (messages.length === 0) {
            throw new HistoryRecoveryError({
              code: "thread_ineligible",
              detail: `Thread ${tid} has no completed user or assistant messages to export.`,
            });
          }

          const title = threadRow.title.trim() === "" ? "Untitled thread" : threadRow.title;
          const projectTitle =
            projectRow.title.trim() === "" ? projectRow.project_id : projectRow.title;
          const continuation: HistoryArchiveContinuation = {
            mode: "portable_v1_import",
            hadNativeProviderBinding: threadRow.active_provider_thread_id !== null,
            note: HISTORY_PORTABLE_CONTINUATION_NOTE,
          };

          const archiveThread: HistoryArchiveThread = {
            threadId: tid,
            projectId: ProjectId.make(projectRow.project_id),
            projectTitle,
            projectWorkspaceRoot: projectRow.workspace_root,
            title,
            createdAt: threadRow.created_at,
            updatedAt: threadRow.updated_at,
            messages,
          };

          return {
            profile,
            archiveThread,
            continuation,
            attachments: [...attachmentsByRelPath.values()].sort((a, b) =>
              a.entry.relativePath.localeCompare(b.entry.relativePath),
            ),
          };
        });

        const parentDir = NodePath.dirname(resolvedOutputDir);
        NodeFS.mkdirSync(parentDir, { recursive: true });
        const stagingDir = NodePath.join(
          parentDir,
          `.lazurio-history-export-${NodeCrypto.randomUUID()}`,
        );
        NodeFS.mkdirSync(stagingDir, { mode: 0o700 });
        NodeFS.chmodSync(stagingDir, 0o700);

        try {
          if (extracted.attachments.length > 0) {
            const stagedAttachmentsDir = NodePath.join(stagingDir, "attachments");
            NodeFS.mkdirSync(stagedAttachmentsDir, { mode: 0o700 });
            NodeFS.chmodSync(stagedAttachmentsDir, 0o700);
            for (const att of extracted.attachments) {
              writePrivateFileSynced(
                NodePath.join(stagedAttachmentsDir, att.entry.relativePath),
                att.bytes,
              );
            }
            fsyncDirectory(stagedAttachmentsDir);
          }

          const threadJson = `${encodePrettyJson(extracted.archiveThread)}\n`;
          const threadBytes = Buffer.from(threadJson, "utf8");
          writePrivateFileSynced(NodePath.join(stagingDir, "thread.json"), threadBytes);

          const manifest: HistoryArchiveManifest = {
            format: HISTORY_ARCHIVE_FORMAT,
            formatVersion: HISTORY_ARCHIVE_FORMAT_VERSION,
            complete: true,
            schemaProfile: extracted.profile,
            exportedAt,
            threadId: extracted.archiveThread.threadId,
            projectId: extracted.archiveThread.projectId,
            projectWorkspaceRoot: extracted.archiveThread.projectWorkspaceRoot,
            messageCount: extracted.archiveThread.messages.length,
            attachmentCount: extracted.attachments.length,
            continuation: extracted.continuation,
            threadFile: {
              path: "thread.json",
              sizeBytes: threadBytes.length,
              sha256: sha256Hex(threadBytes),
            },
            attachments: extracted.attachments.map((att) => att.entry),
          };
          writePrivateFileSynced(
            NodePath.join(stagingDir, "manifest.json"),
            `${encodePrettyJson(manifest)}\n`,
          );
          fsyncDirectory(stagingDir);
          NodeFS.renameSync(stagingDir, resolvedOutputDir);
          fsyncDirectory(parentDir);

          return {
            outputDir: resolvedOutputDir,
            schemaProfile: extracted.profile,
            threadId: extracted.archiveThread.threadId,
            projectId: extracted.archiveThread.projectId,
            messageCount: extracted.archiveThread.messages.length,
            attachmentCount: extracted.attachments.length,
            continuation: extracted.continuation,
          };
        } catch (cause) {
          NodeFS.rmSync(stagingDir, { recursive: true, force: true });
          throw cause;
        }
      },
      catch: (cause) =>
        isHistoryRecoveryError(cause)
          ? cause
          : new HistoryRecoveryError({
              code: "write_failed",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
    }),
  );
});

export const recoverPendingHistoryRestore = Effect.fn("LazurioHistoryRecovery.recover")(
  function* (input: { readonly stateDir: string }) {
    const paths = resolveHistoryPaths(input.stateDir);
    return yield* withStoppedServerLock(
      input.stateDir,
      Effect.try({
        try: (): RecoverHistoryRestoreResult => {
          if (!NodeFS.existsSync(paths.journalDir)) {
            return { status: "clean", threadId: null, preservedFiles: 0, removedFiles: 0 };
          }
          const journalDirStat = NodeFS.lstatSync(paths.journalDir);
          if (!journalDirStat.isDirectory() || journalDirStat.isSymbolicLink()) {
            throw new HistoryRecoveryError({
              code: "recovery_ambiguous",
              detail: "Restore journal directory is not a regular directory.",
            });
          }
          const entries = NodeFS.readdirSync(paths.journalDir).sort();
          if (entries.length === 0) {
            NodeFS.rmdirSync(paths.journalDir);
            return { status: "clean", threadId: null, preservedFiles: 0, removedFiles: 0 };
          }

          for (const entry of entries) {
            if (entry === JOURNAL_FILE_NAME) continue;
            const full = NodePath.join(paths.journalDir, entry);
            const entryStat = NodeFS.lstatSync(full);
            if (
              JOURNAL_TMP_PATTERN.test(entry) &&
              entryStat.isFile() &&
              !entryStat.isSymbolicLink()
            ) {
              continue;
            }
            if (
              STAGED_DIR_PATTERN.test(entry) &&
              entryStat.isDirectory() &&
              !entryStat.isSymbolicLink()
            ) {
              continue;
            }
            throw new HistoryRecoveryError({
              code: "recovery_ambiguous",
              detail: `Restore journal directory contains unexpected entry "${entry}".`,
            });
          }

          if (!NodeFS.existsSync(paths.journalPath)) {
            // Crash occurred during staging or temporary journal write before pending.json was renamed
            // and before any target attachment link or database transaction could begin.
            withReadOnlyDatabase(paths.dbPath, (db) => {
              inspectSchemaProfile(db);
            });
            for (const entry of entries) {
              NodeFS.rmSync(NodePath.join(paths.journalDir, entry), {
                recursive: true,
                force: true,
              });
            }
            fsyncDirectory(paths.journalDir);
            if (NodeFS.readdirSync(paths.journalDir).length === 0) {
              NodeFS.rmdirSync(paths.journalDir);
            }
            return {
              status: "rolled_back",
              threadId: null,
              preservedFiles: 0,
              removedFiles: 0,
            };
          }

          const journalFileStat = NodeFS.lstatSync(paths.journalPath);
          if (!journalFileStat.isFile() || journalFileStat.isSymbolicLink()) {
            throw new HistoryRecoveryError({
              code: "recovery_ambiguous",
              detail: "Restore journal pending.json is not a regular file.",
            });
          }
          const parsed = parseStrictRestoreJournal(NodeFS.readFileSync(paths.journalPath, "utf8"));
          if (!parsed.ok) {
            throw new HistoryRecoveryError({
              code: "recovery_ambiguous",
              detail: `Restore journal is corrupt: ${parsed.reason}`,
            });
          }
          const journal = parsed.value;
          if (!STAGED_DIR_PATTERN.test(journal.stagedDirName)) {
            throw new HistoryRecoveryError({
              code: "recovery_ambiguous",
              detail: "Restore journal stagedDirName is unsafe.",
            });
          }
          for (const entry of entries) {
            if (
              entry !== JOURNAL_FILE_NAME &&
              entry !== journal.stagedDirName &&
              !JOURNAL_TMP_PATTERN.test(entry)
            ) {
              throw new HistoryRecoveryError({
                code: "recovery_ambiguous",
                detail: `Restore journal directory contains unrelated staging directory "${entry}".`,
              });
            }
          }
          for (const file of journal.files) {
            if (
              file.relativePath.includes("/") ||
              file.relativePath.includes("\\") ||
              file.relativePath.includes("..")
            ) {
              throw new HistoryRecoveryError({
                code: "recovery_ambiguous",
                detail: `Restore journal contains unsafe attachment path "${file.relativePath}".`,
              });
            }
            if (
              file.stagedName.includes("/") ||
              file.stagedName.includes("\\") ||
              file.stagedName.includes("..")
            ) {
              throw new HistoryRecoveryError({
                code: "recovery_ambiguous",
                detail: `Restore journal contains unsafe staged filename "${file.stagedName}".`,
              });
            }
          }

          const committedCount = withReadOnlyDatabase(paths.dbPath, (db) => {
            inspectSchemaProfile(db);
            return countQuery(
              db,
              `SELECT COUNT(*) AS count
             FROM orchestration_events
             WHERE event_id = ?
               AND aggregate_kind = 'thread'
               AND stream_id = ?
               AND application_event_version = 2`,
              journal.createdEventId,
              journal.threadId,
            );
          });

          if (committedCount === 1) {
            for (const file of journal.files) {
              const targetPath = NodePath.join(paths.attachmentsDir, file.relativePath);
              let stat: NodeFS.Stats;
              try {
                stat = NodeFS.lstatSync(targetPath);
              } catch {
                throw new HistoryRecoveryError({
                  code: "recovery_ambiguous",
                  detail: `Committed restore is missing expected attachment file for ${file.attachmentId}.`,
                });
              }
              if (!stat.isFile() || stat.isSymbolicLink()) {
                throw new HistoryRecoveryError({
                  code: "recovery_ambiguous",
                  detail: `Committed attachment target for ${file.attachmentId} is not a regular file.`,
                });
              }
              const bytes = NodeFS.readFileSync(targetPath);
              if (bytes.length !== file.sizeBytes || sha256Hex(bytes) !== file.sha256) {
                throw new HistoryRecoveryError({
                  code: "recovery_ambiguous",
                  detail: `Committed attachment ${file.attachmentId} checksum mismatch.`,
                });
              }
            }
            removeJournalArtifacts(paths, journal.stagedDirName);
            return {
              status: "completed_cleanup",
              threadId: journal.threadId,
              preservedFiles: journal.files.length,
              removedFiles: 0,
            };
          }

          if (committedCount !== 0) {
            throw new HistoryRecoveryError({
              code: "recovery_ambiguous",
              detail: `Unexpected event count (${committedCount}) for journaled restore event.`,
            });
          }

          const stagedDir = NodePath.join(paths.journalDir, journal.stagedDirName);
          const filesToRemove: string[] = [];
          for (const file of journal.files) {
            const targetPath = NodePath.join(paths.attachmentsDir, file.relativePath);
            const stat = NodeFS.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
            if (stat === undefined) continue;
            if (!stat.isFile() || stat.isSymbolicLink()) {
              throw new HistoryRecoveryError({
                code: "recovery_ambiguous",
                detail: `Uncommitted attachment target for ${file.attachmentId} is not a regular file.`,
              });
            }
            const stagedPath = NodePath.join(stagedDir, file.stagedName);
            const stagedStat = NodeFS.lstatSync(stagedPath, {
              bigint: true,
              throwIfNoEntry: false,
            });
            if (stagedStat === undefined || !stagedStat.isFile() || stagedStat.isSymbolicLink()) {
              throw new HistoryRecoveryError({
                code: "recovery_ambiguous",
                detail: `Refusing to delete target file for ${file.attachmentId}: staged file is missing or invalid.`,
              });
            }
            if (stat.dev !== stagedStat.dev || stat.ino !== stagedStat.ino) {
              throw new HistoryRecoveryError({
                code: "recovery_ambiguous",
                detail: `Refusing to delete target file for ${file.attachmentId}: target is not a hard link to this restore's staged file.`,
              });
            }
            const bytes = NodeFS.readFileSync(targetPath);
            if (bytes.length !== file.sizeBytes || sha256Hex(bytes) !== file.sha256) {
              throw new HistoryRecoveryError({
                code: "recovery_ambiguous",
                detail: `Refusing to delete target file for ${file.attachmentId}: checksum does not match journaled restore.`,
              });
            }
            filesToRemove.push(targetPath);
          }

          for (const targetPath of filesToRemove) {
            NodeFS.unlinkSync(targetPath);
          }
          if (filesToRemove.length > 0) {
            fsyncDirectory(paths.attachmentsDir);
          }
          removeJournalArtifacts(paths, journal.stagedDirName);

          return {
            status: "rolled_back",
            threadId: journal.threadId,
            preservedFiles: 0,
            removedFiles: filesToRemove.length,
          };
        },
        catch: (cause) =>
          isHistoryRecoveryError(cause)
            ? cause
            : new HistoryRecoveryError({
                code: "recovery_ambiguous",
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
      }),
    );
  },
);

export const restoreThreadHistory = Effect.fn("LazurioHistoryRecovery.restore")(function* (
  input: RestoreThreadHistoryInput,
) {
  const paths = resolveHistoryPaths(input.stateDir);
  const dryRun = input.dryRun === true;

  return yield* withStoppedServerLock(
    input.stateDir,
    Effect.gen(function* () {
      const prepared = yield* Effect.try({
        try: () => {
          if (hasPendingJournalArtifacts(paths)) {
            throw new HistoryRecoveryError({
              code: "pending_recovery_journal",
              detail:
                "An interrupted history restore journal exists in this T3 home. Run `t3 lazurio history recover` before restoring.",
            });
          }
          const bundle = readAndVerifyArchive(NodePath.resolve(input.archiveDir));
          const defaults = resolveDestinationThreadDefaults(
            paths.settingsPath,
            bundle.thread.projectId,
          );
          const built = buildRestoreEvents(bundle.thread, defaults);
          withReadOnlyDatabase(paths.dbPath, (db) => {
            verifyDestinationTargetAndCollisionsReadOnly(
              db,
              paths.attachmentsDir,
              bundle,
              built.allEventIds,
            );
          });
          return { bundle, defaults, built };
        },
        catch: (cause) =>
          isHistoryRecoveryError(cause)
            ? cause
            : new HistoryRecoveryError({
                code: "archive_invalid",
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
      });

      const summary: RestoreThreadHistoryResult = {
        dryRun,
        schemaProfile: prepared.bundle.manifest.schemaProfile,
        threadId: prepared.bundle.thread.threadId,
        projectId: prepared.bundle.thread.projectId,
        messageCount: prepared.bundle.thread.messages.length,
        attachmentCount: prepared.bundle.manifest.attachments.length,
        createdEventId: prepared.built.createdEventId,
        destinationProviderInstanceId: prepared.defaults.providerInstanceId,
        destinationRuntimeMode: prepared.defaults.runtimeMode,
        continuation: prepared.bundle.manifest.continuation,
      };

      if (dryRun) {
        return summary;
      }

      const operationId = NodeCrypto.randomUUID();
      const stagedDirName = `op-${operationId}`;
      const stagedDir = NodePath.join(paths.journalDir, stagedDirName);
      const journalFiles: HistoryRestoreJournalFile[] = [];

      yield* Effect.try({
        try: () => {
          NodeFS.mkdirSync(paths.attachmentsDir, { recursive: true });
          NodeFS.mkdirSync(paths.journalDir, { recursive: true, mode: 0o700 });
          NodeFS.chmodSync(paths.journalDir, 0o700);
          NodeFS.mkdirSync(stagedDir, { mode: 0o700 });
          NodeFS.chmodSync(stagedDir, 0o700);

          for (let i = 0; i < prepared.bundle.manifest.attachments.length; i++) {
            const entry = prepared.bundle.manifest.attachments[i]!;
            const bytes = prepared.bundle.attachmentBytesByRelativePath.get(entry.relativePath)!;
            const stagedName = `att-${i}-${entry.relativePath}`;
            writePrivateFileSynced(NodePath.join(stagedDir, stagedName), bytes);
            journalFiles.push({
              attachmentId: entry.attachmentId,
              relativePath: entry.relativePath,
              stagedName,
              sizeBytes: entry.sizeBytes,
              sha256: entry.sha256,
            });
          }
          fsyncDirectory(stagedDir);
          input.onPhase?.("after-stage");

          const journal: HistoryRestoreJournal = {
            format: HISTORY_JOURNAL_FORMAT,
            formatVersion: HISTORY_ARCHIVE_FORMAT_VERSION,
            operationId,
            threadId: prepared.bundle.thread.threadId,
            createdEventId: prepared.built.createdEventId,
            stagedDirName,
            files: journalFiles,
          };
          const tmpJournal = `${paths.journalPath}.tmp-${operationId}`;
          writePrivateFileSynced(tmpJournal, `${encodePrettyJson(journal)}\n`);
          NodeFS.renameSync(tmpJournal, paths.journalPath);
          fsyncDirectory(paths.journalDir);
          input.onPhase?.("after-journal");
        },
        catch: (cause) =>
          isHistoryRecoveryError(cause)
            ? cause
            : new HistoryRecoveryError({
                code: "write_failed",
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
      });

      // Open statev2.sqlite directly without running migrations so 0.1.10-lazurio.7 stays at 96.
      const sqliteLayer = NodeSqliteClient.layer({ filename: paths.dbPath });
      const eventSinkLayer = EventSink.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
        Layer.provideMerge(sqliteLayer),
        Layer.provide(NodePlatformCrypto.layer),
      );

      let startedLinking = false;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        yield* sql`PRAGMA busy_timeout = 5000;`;
        yield* sql`PRAGMA foreign_keys = ON;`;

        yield* sink
          .withProviderBatch(
            Effect.gen(function* () {
              yield* verifyDestinationInTransaction(
                sql,
                paths.attachmentsDir,
                prepared.bundle,
                prepared.built.allEventIds,
              );
              yield* Effect.try({
                try: () => {
                  startedLinking = true;
                  for (let i = 0; i < journalFiles.length; i++) {
                    const file = journalFiles[i]!;
                    const stagedPath = NodePath.join(stagedDir, file.stagedName);
                    const targetPath = NodePath.join(paths.attachmentsDir, file.relativePath);
                    NodeFS.linkSync(stagedPath, targetPath);
                    if (i === 0) input.onPhase?.("mid-link");
                  }
                  if (journalFiles.length > 0) {
                    fsyncDirectory(paths.attachmentsDir);
                  }
                  input.onPhase?.("after-link-before-commit");
                },
                catch: (cause) => {
                  if (isHistoryRecoveryError(cause)) return cause;
                  const errCode =
                    typeof cause === "object" && cause !== null && "code" in cause
                      ? (cause as { readonly code?: unknown }).code
                      : undefined;
                  return new HistoryRecoveryError({
                    code: errCode === "EEXIST" ? "collision" : "write_failed",
                    detail: `Failed to place attachment files without overwrite: ${cause instanceof Error ? cause.message : String(cause)}`,
                  });
                },
              });
              yield* sink.write({ events: prepared.built.events }).pipe(
                Effect.mapError(
                  (cause) =>
                    new HistoryRecoveryError({
                      code: "write_failed",
                      detail: `EventSinkV2 write failed: ${cause.message}`,
                    }),
                ),
              );
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isHistoryRecoveryError(cause)
                ? cause
                : new HistoryRecoveryError({
                    code: "write_failed",
                    detail: `Restore transaction failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                  }),
            ),
          );
      }).pipe(
        Effect.provide(eventSinkLayer),
        Effect.tapError(() =>
          !startedLinking
            ? Effect.sync(() => {
                removeJournalArtifacts(paths, stagedDirName);
              })
            : Effect.void,
        ),
        Effect.mapError((cause) =>
          isHistoryRecoveryError(cause)
            ? cause
            : new HistoryRecoveryError({
                code: "write_failed",
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
        ),
      );

      yield* Effect.try({
        try: () => {
          input.onPhase?.("after-commit-before-cleanup");
          removeJournalArtifacts(paths, stagedDirName);
        },
        catch: (cause) =>
          isHistoryRecoveryError(cause)
            ? cause
            : new HistoryRecoveryError({
                code: "write_failed",
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
      });

      return summary;
    }),
    { allowMissingLockFileForDryRun: dryRun },
  );
});
