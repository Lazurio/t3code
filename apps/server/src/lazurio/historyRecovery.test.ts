import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics nodeBuiltinImport:off - Offline SQLite and filesystem test fixtures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { Command } from "effect/cli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";

import { createAttachmentId } from "../attachmentStore.ts";
import { cli } from "../binCli.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  type HistorySchemaProfile,
  parseStrictHistoryManifest,
  sha256Hex,
} from "./historyArchive.ts";
import {
  exportThreadHistory,
  recoverPendingHistoryRestore,
  restoreThreadHistory,
  type RestoreCrashPhase,
} from "./historyRecovery.ts";

const PROFILES: ReadonlyArray<{
  readonly profile: HistorySchemaProfile;
  readonly toMigrationInclusive: number;
}> = [
  { profile: "0.1.10-lazurio.7", toMigrationInclusive: 96 },
  { profile: "0.1.14-lazurio.1", toMigrationInclusive: 130 },
];

const SHARED_PROJECT_ID = ProjectId.make("project:synthetic-history");
const TARGET_THREAD_ID = ThreadId.make("thread:synthetic-restore-001");
const LATER_DEST_THREAD_ID = ThreadId.make("thread:synthetic-dest-later-002");
const EQUAL_TS = "2026-12-10T12:00:00.000Z";
const MSG_ID_1 = MessageId.make("msg-z-001");
const MSG_ID_2 = MessageId.make("msg-m-002");
const MSG_ID_3 = MessageId.make("msg-b-003");
const MSG_ID_4 = MessageId.make("msg-a-004");
const ITEM_ID_1 = TurnItemId.make("item-z-001");
const ITEM_ID_2 = TurnItemId.make("item-m-002");
const ITEM_ID_3 = TurnItemId.make("item-b-003");
const ITEM_ID_4 = TurnItemId.make("item-a-004");

const USER_IMG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
const ASST_FILE_BYTES = Buffer.from("synthetic assistant attachment report v1\n", "utf8");
const USER_FILE_BYTES = Buffer.from('{"synthetic":"pasted-json","ok":true}\n', "utf8");
const ASST_IMG_BYTES = Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 synthetic", "binary");

const makeTempDir = (prefix: string) => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));

const snapshotTree = (rootDir: string): Readonly<Record<string, string>> => {
  const result: Record<string, string> = {};
  const walk = (dir: string, relPrefix: string) => {
    for (const entry of NodeFS.readdirSync(dir).sort()) {
      const full = NodePath.join(dir, entry);
      const rel = relPrefix === "" ? entry : `${relPrefix}/${entry}`;
      const stat = NodeFS.lstatSync(full);
      if (stat.isDirectory()) {
        result[rel] = "DIR";
        walk(full, rel);
      } else if (stat.isFile()) {
        result[rel] = `FILE:${sha256Hex(NodeFS.readFileSync(full))}`;
      } else {
        result[rel] = "OTHER";
      }
    }
  };
  if (NodeFS.existsSync(rootDir)) walk(rootDir, "");
  return result;
};

const listAllFiles = (rootDir: string): ReadonlyArray<string> => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir).sort()) {
      const full = NodePath.join(dir, entry);
      const stat = NodeFS.lstatSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) files.push(full);
    }
  };
  if (NodeFS.existsSync(rootDir)) walk(rootDir);
  return files;
};

interface SeededHome {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly attachmentsDir: string;
  readonly workspaceDir: string;
  readonly attachmentIds: {
    readonly userImage: string;
    readonly assistantFile: string;
    readonly userFile: string;
    readonly assistantImage: string;
  };
}

const seedSyntheticHome = (input: {
  readonly role: "source" | "destination";
  readonly toMigrationInclusive: number;
  readonly workspaceDir: string;
  readonly includeTargetThread?: boolean;
}) =>
  Effect.gen(function* () {
    const baseDir = makeTempDir(`t3-history-${input.role}-`);
    const stateDir = NodePath.join(baseDir, "userdata");
    const dbPath = NodePath.join(stateDir, "statev2.sqlite");
    const attachmentsDir = NodePath.join(stateDir, "attachments");
    const secretsDir = NodePath.join(stateDir, "secrets");
    NodeFS.mkdirSync(attachmentsDir, { recursive: true });
    NodeFS.mkdirSync(secretsDir, { recursive: true });

    // Create database at the exact requested release migration ceiling.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA busy_timeout = 5000;`;
        yield* sql`PRAGMA foreign_keys = ON;`;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations({ toMigrationInclusive: input.toMigrationInclusive });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))),
    );

    const tag = input.role === "source" ? "SRC_SECRET" : "DEST_SECRET";
    NodeFS.writeFileSync(NodePath.join(secretsDir, "token.bin"), `${tag}_FILE_SECRET_VALUE`);
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "settings.json"),
      JSON.stringify(
        input.role === "source"
          ? {
              defaultRuntimeMode: "full-access",
              defaultModelSelection: { instanceId: "claudeAgent", model: "claude-src-secret" },
            }
          : {
              defaultRuntimeMode: "approval-required",
              defaultModelSelection: { instanceId: "codex", model: "gpt-5.4" },
              projectSettingsOverrides: {
                [SHARED_PROJECT_ID]: {
                  defaultRuntimeMode: "approval-required",
                  defaultModelSelection: { instanceId: "codex", model: "gpt-5.4" },
                },
              },
            },
      ),
    );

    const userImgId = createAttachmentId(TARGET_THREAD_ID)!;
    const asstFileId = createAttachmentId(TARGET_THREAD_ID, ".txt")!;
    const userFileId = createAttachmentId(TARGET_THREAD_ID, ".json")!;
    const asstImgId = createAttachmentId(TARGET_THREAD_ID)!;

    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA foreign_keys = ON;");

      // Seed project with distinct scripts_json per side to verify scripts are never copied.
      db.prepare(
        `INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        SHARED_PROJECT_ID,
        input.role === "source" ? "Source Project" : "Destination Project",
        input.workspaceDir,
        input.role === "source"
          ? JSON.stringify([
              {
                id: "src-script",
                name: "SRC_SECRET_SCRIPT",
                command: "echo src",
                icon: "play",
                runOnWorktreeCreate: false,
              },
            ])
          : JSON.stringify([
              {
                id: "dest-script",
                name: "DEST_KEEP_SCRIPT",
                command: "echo dest",
                icon: "play",
                runOnWorktreeCreate: false,
              },
            ]),
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
      );

      // Seed sensitive & unrelated operational tables on both sides.
      db.prepare(
        `INSERT INTO auth_sessions (
          session_id, subject, scopes, method, client_label, client_ip_address, client_user_agent,
          client_device_type, client_os, client_browser, issued_at, expires_at, last_connected_at,
          revoked_at
        ) VALUES (?, ?, '["orchestration:read"]', 'bearer-access-token', ?, NULL, NULL, 'desktop', 'Linux', 'Chrome', ?, ?, NULL, NULL)`,
      ).run(
        `sess-${input.role}`,
        `${tag}_SUBJECT`,
        `${tag}_CLIENT`,
        "2026-12-01T00:00:00.000Z",
        "2027-12-01T00:00:00.000Z",
      );
      db.prepare(
        `INSERT INTO auth_pairing_links (
          id, credential, method, scopes, subject, label, created_at, expires_at, consumed_at, revoked_at
        ) VALUES (?, ?, 'one-time-token', '["orchestration:read"]', ?, ?, ?, ?, NULL, NULL)`,
      ).run(
        `pair-${input.role}`,
        `${tag}_PAIR_CREDENTIAL`,
        `${tag}_PAIR_SUBJECT`,
        `${tag}_PAIR_LABEL`,
        "2026-12-01T00:00:00.000Z",
        "2027-12-01T00:00:00.000Z",
      );
      db.prepare(
        `INSERT INTO auth_connect_devices (
          proof_key_thumbprint, client_json, approved_at
        ) VALUES (?, ?, ?)`,
      ).run(`${tag}_THUMBPRINT`, `{"deviceLabel":"${tag}_DEVICE"}`, "2026-12-01T00:00:00.000Z");
      db.prepare(
        `INSERT INTO peer_environment_links (
          environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
          last_reached_at, last_error
        ) VALUES (?, ?, ?, ?, 'full-access', ?, ?, NULL, NULL)`,
      ).run(
        `env-${input.role}`,
        `${tag}_PEER_SECRET_NAME`,
        `${tag}_PEER`,
        `["https://${input.role}.example.invalid"]`,
        "2026-12-01T00:00:00.000Z",
        "2027-12-01T00:00:00.000Z",
      );
      db.prepare(
        `INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
          last_run_status, last_run_error, run_count
        ) VALUES (?, ?, ?, 1, '{"kind":"cron","expression":"0 9 * * *"}', ?, NULL, '{"type":"project_root"}', '{"instanceId":"codex","model":"gpt-5.4"}', 'approval-required', 'default', 'user', 'web', ?, ?, NULL, NULL, 'idle', NULL, 0)`,
      ).run(
        `sched-${input.role}`,
        `${tag}_SCHED`,
        `${tag}_SCHED_PROMPT`,
        SHARED_PROJECT_ID,
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
      );

      if (input.toMigrationInclusive >= 130) {
        db.prepare(
          `INSERT INTO issue_tracker_accounts (
            tracker, account_id, created_at
          ) VALUES ('github', ?, ?)`,
        ).run(`${tag}_TRACKER_ACCOUNT`, "2026-12-01T00:00:00.000Z");
      }

      if (input.role === "destination") {
        // Seed subsequent work on destination that must remain untouched.
        const destThreadPayload = {
          createdBy: "user",
          creationSource: "server",
          id: LATER_DEST_THREAD_ID,
          projectId: SHARED_PROJECT_ID,
          title: "Destination newer thread",
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          linkedPullRequest: null,
          branchPullRequest: null,
          activeProviderThreadId: null,
          historyOrigin: "v1_import",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: LATER_DEST_THREAD_ID,
          },
          forkedFrom: null,
          createdAt: "2026-12-15T10:00:00.000Z",
          updatedAt: "2026-12-15T10:01:00.000Z",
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
        db.prepare(
          `INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
            interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at,
            deleted_at, payload_json
          ) VALUES (?, ?, ?, 'codex', 'codex', 'approval-required', 'default', NULL, ?, ?, NULL, NULL, ?)`,
        ).run(
          LATER_DEST_THREAD_ID,
          SHARED_PROJECT_ID,
          "Destination newer thread",
          "2026-12-15T10:00:00.000Z",
          "2026-12-15T10:01:00.000Z",
          JSON.stringify(destThreadPayload),
        );
        const destMsgPayload = {
          createdBy: "user",
          creationSource: "server",
          id: "msg-dest-later-1",
          threadId: LATER_DEST_THREAD_ID,
          runId: null,
          nodeId: null,
          role: "user",
          text: "DEST_SUBSEQUENT_WORK_MUST_SURVIVE",
          attachments: [],
          streaming: false,
          createdAt: "2026-12-15T10:01:00.000Z",
          updatedAt: "2026-12-15T10:01:00.000Z",
        };
        db.prepare(
          `INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json, search_text
          ) VALUES (?, ?, NULL, NULL, 'user', 0, ?, ?, ?, ?)`,
        ).run(
          "msg-dest-later-1",
          LATER_DEST_THREAD_ID,
          "2026-12-15T10:01:00.000Z",
          "2026-12-15T10:01:00.000Z",
          JSON.stringify(destMsgPayload),
          "DEST_SUBSEQUENT_WORK_MUST_SURVIVE",
        );
        NodeFS.writeFileSync(
          NodePath.join(attachmentsDir, "dest-existing-attachment.txt"),
          "DEST_KEEP_FILE",
        );
      }

      if (input.includeTargetThread === true) {
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${userImgId}.png`), USER_IMG_BYTES);
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${asstFileId}.txt`), ASST_FILE_BYTES);
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${userFileId}.json`), USER_FILE_BYTES);
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${asstImgId}.webp`), ASST_IMG_BYTES);

        const userImgAtt = {
          type: "image" as const,
          id: userImgId,
          name: "user-shot.png",
          mimeType: "image/png",
          sizeBytes: USER_IMG_BYTES.length,
        };
        const asstFileAtt = {
          type: "file" as const,
          id: asstFileId,
          name: "assistant-report.txt",
          mimeType: "text/plain",
          sizeBytes: ASST_FILE_BYTES.length,
        };
        const userFileAtt = {
          type: "file" as const,
          id: userFileId,
          name: "user-snippet.json",
          mimeType: "application/json",
          sizeBytes: USER_FILE_BYTES.length,
          source: { _tag: "pasted-text" as const },
        };
        const asstImgAtt = {
          type: "image" as const,
          id: asstImgId,
          name: "assistant-chart.webp",
          mimeType: "image/webp",
          sizeBytes: ASST_IMG_BYTES.length,
        };

        const srcThreadPayload = {
          createdBy: "user",
          creationSource: "web",
          id: TARGET_THREAD_ID,
          projectId: SHARED_PROJECT_ID,
          title: "Synthetic Standalone Thread",
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-src-secret" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature/old-worktree",
          worktreePath: "/nonexistent/old/worktree",
          linkedPullRequest: null,
          branchPullRequest: null,
          activeProviderThreadId: "provider-thread:src-native-session",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: TARGET_THREAD_ID,
          },
          forkedFrom: null,
          createdAt: EQUAL_TS,
          updatedAt: EQUAL_TS,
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
        db.prepare(
          `INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
            interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at,
            deleted_at, payload_json
          ) VALUES (?, ?, ?, 'claudeAgent', 'claudeAgent', 'full-access', 'default', ?, ?, ?, NULL, NULL, ?)`,
        ).run(
          TARGET_THREAD_ID,
          SHARED_PROJECT_ID,
          "Synthetic Standalone Thread",
          "provider-thread:src-native-session",
          EQUAL_TS,
          EQUAL_TS,
          JSON.stringify(srcThreadPayload),
        );

        // Completed run so eligibility passes.
        db.prepare(
          `INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
            status, requested_at, completed_at, payload_json
          ) VALUES ('run-src-1', ?, 1, 'claudeAgent', 'claudeAgent', 'provider-thread:src-native-session', 'completed', ?, ?, ?)`,
        ).run(
          TARGET_THREAD_ID,
          EQUAL_TS,
          EQUAL_TS,
          JSON.stringify({
            id: "run-src-1",
            threadId: TARGET_THREAD_ID,
            ordinal: 1,
            status: "completed",
            startedAt: EQUAL_TS,
            completedAt: EQUAL_TS,
          }),
        );

        // Four messages with identical timestamps and lexicographically reversed IDs.
        const seededMessages = [
          {
            posOrdinal: 10,
            messageId: MSG_ID_1,
            turnItemId: ITEM_ID_1,
            role: "user" as const,
            text: "FIRST_USER_MSG: analyze the synthetic build artifact",
            textOmitted: false,
            attachments: [userImgAtt],
          },
          {
            posOrdinal: 20,
            messageId: MSG_ID_2,
            turnItemId: ITEM_ID_2,
            role: "assistant" as const,
            text: "FULL_DEDUP_ASSISTANT_TEXT: report attached with findings",
            textOmitted: true,
            attachments: [asstFileAtt],
          },
          {
            posOrdinal: 30,
            messageId: MSG_ID_3,
            turnItemId: ITEM_ID_3,
            role: "user" as const,
            text: "SECOND_USER_MSG: confirm JSON snippet and chart",
            textOmitted: false,
            attachments: [userFileAtt],
          },
          {
            posOrdinal: 40,
            messageId: MSG_ID_4,
            turnItemId: ITEM_ID_4,
            role: "assistant" as const,
            text: "SECOND_ASSISTANT_MSG: verified JSON and chart attached",
            textOmitted: false,
            attachments: [asstImgAtt],
          },
        ];

        for (const msg of seededMessages) {
          const msgPayload = {
            createdBy: msg.role === "user" ? "user" : "agent",
            creationSource: "server",
            id: msg.messageId,
            threadId: TARGET_THREAD_ID,
            runId: "run-src-1",
            nodeId: null,
            role: msg.role,
            text: msg.text,
            attachments: msg.attachments,
            streaming: false,
            createdAt: EQUAL_TS,
            updatedAt: EQUAL_TS,
          };
          db.prepare(
            `INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json, search_text
            ) VALUES (?, ?, 'run-src-1', NULL, ?, 0, ?, ?, ?, ?)`,
          ).run(
            msg.messageId,
            TARGET_THREAD_ID,
            msg.role,
            EQUAL_TS,
            EQUAL_TS,
            JSON.stringify(msgPayload),
            msg.text,
          );

          const itemType = msg.role === "user" ? "user_message" : "assistant_message";
          const itemPayload =
            msg.role === "user"
              ? {
                  id: msg.turnItemId,
                  threadId: TARGET_THREAD_ID,
                  runId: "run-src-1",
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: msg.posOrdinal,
                  status: "completed",
                  title: null,
                  startedAt: EQUAL_TS,
                  completedAt: EQUAL_TS,
                  updatedAt: EQUAL_TS,
                  createdBy: "user",
                  creationSource: "server",
                  type: "user_message",
                  messageId: msg.messageId,
                  inputIntent: "turn_start",
                  text: msg.text,
                  attachments: msg.attachments,
                }
              : {
                  id: msg.turnItemId,
                  threadId: TARGET_THREAD_ID,
                  runId: "run-src-1",
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: msg.posOrdinal,
                  status: "completed",
                  title: null,
                  startedAt: EQUAL_TS,
                  completedAt: EQUAL_TS,
                  updatedAt: EQUAL_TS,
                  type: "assistant_message",
                  messageId: msg.messageId,
                  text: msg.textOmitted ? "" : msg.text,
                  ...(msg.textOmitted ? { textOmitted: true } : {}),
                  attachments: msg.attachments,
                  streaming: false,
                };

          db.prepare(
            `INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
              parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
            ) VALUES (?, ?, 'run-src-1', NULL, NULL, NULL, NULL, ?, ?, 'completed', ?, ?, 0)`,
          ).run(
            msg.turnItemId,
            TARGET_THREAD_ID,
            msg.posOrdinal,
            itemType,
            EQUAL_TS,
            JSON.stringify(itemPayload),
          );
          db.prepare(
            `INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
             VALUES (?, ?, ?)`,
          ).run(TARGET_THREAD_ID, msg.turnItemId, msg.posOrdinal);
        }

        // Non-message completed reasoning item should be ignored on export.
        db.prepare(
          `INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
          ) VALUES ('item-reasoning-1', ?, 'run-src-1', NULL, NULL, NULL, NULL, 15, 'reasoning', 'completed', ?, ?, 0)`,
        ).run(
          TARGET_THREAD_ID,
          EQUAL_TS,
          JSON.stringify({
            id: "item-reasoning-1",
            threadId: TARGET_THREAD_ID,
            type: "reasoning",
            status: "completed",
            text: "internal thought",
          }),
        );
      }
    } finally {
      db.close();
    }

    return {
      baseDir,
      stateDir,
      dbPath,
      attachmentsDir,
      workspaceDir: input.workspaceDir,
      attachmentIds: {
        userImage: userImgId,
        assistantFile: asstFileId,
        userFile: userFileId,
        assistantImage: asstImgId,
      },
    } satisfies SeededHome;
  });

const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, NetService.layer)),
  );

describe("lazurio offline history recovery (#383)", () => {
  it.effect.each(PROFILES)(
    "$profile: exports without secrets, dry-runs with zero mutations, restores atomically preserving order/textOmitted/attachments and destination state",
    ({ profile, toMigrationInclusive }) =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir(`t3-history-ws-${profile}-`);
        const src = yield* seedSyntheticHome({
          role: "source",
          toMigrationInclusive,
          workspaceDir,
          includeTargetThread: true,
        });
        const dest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive,
          workspaceDir,
        });

        const archiveDir = NodePath.join(makeTempDir("t3-history-archive-parent-"), "bundle");
        const exported = yield* exportThreadHistory({
          stateDir: src.stateDir,
          threadId: TARGET_THREAD_ID,
          outputDir: archiveDir,
        });

        assert.strictEqual(exported.schemaProfile, profile);
        assert.strictEqual(exported.threadId, TARGET_THREAD_ID);
        assert.strictEqual(exported.projectId, SHARED_PROJECT_ID);
        assert.strictEqual(exported.messageCount, 4);
        assert.strictEqual(exported.attachmentCount, 4);
        assert.isTrue(exported.continuation.hadNativeProviderBinding);
        assert.include(exported.continuation.note, "docs/user/portable-handoffs.md");

        // Verify zero sensitive source strings or SQLite copies inside the archive.
        const archiveFiles = listAllFiles(archiveDir);
        assert.isFalse(archiveFiles.some((f) => f.endsWith(".sqlite")));
        for (const file of archiveFiles) {
          const raw = NodeFS.readFileSync(file).toString("utf8");
          assert.notInclude(raw, "SRC_SECRET");
        }

        // Dry-run must make zero filesystem or DB mutations on destination.
        const beforeDryRun = snapshotTree(dest.stateDir);
        const dryRunResult = yield* restoreThreadHistory({
          stateDir: dest.stateDir,
          archiveDir,
          dryRun: true,
        });
        assert.isTrue(dryRunResult.dryRun);
        assert.strictEqual(dryRunResult.schemaProfile, profile);
        assert.strictEqual(dryRunResult.destinationRuntimeMode, "approval-required");
        assert.strictEqual(dryRunResult.destinationProviderInstanceId, "codex");
        assert.deepStrictEqual(snapshotTree(dest.stateDir), beforeDryRun);

        // Real restore commits via EventSinkV2 without migrating schema.
        const restored = yield* restoreThreadHistory({
          stateDir: dest.stateDir,
          archiveDir,
        });
        assert.isFalse(restored.dryRun);
        assert.strictEqual(restored.threadId, TARGET_THREAD_ID);
        assert.strictEqual(restored.messageCount, 4);
        assert.strictEqual(restored.attachmentCount, 4);
        assert.strictEqual(restored.destinationRuntimeMode, "approval-required");
        assert.strictEqual(restored.destinationProviderInstanceId, "codex");

        // Verify journal directory cleaned up.
        assert.isFalse(NodeFS.existsSync(NodePath.join(dest.stateDir, "lazurio-history-restore")));

        // Inspect destination SQLite and attachments directly.
        const db = new NodeSqlite.DatabaseSync(dest.dbPath, { readOnly: true });
        try {
          const migCount = db
            .prepare("SELECT COUNT(*) AS count FROM effect_sql_migrations")
            .get() as { readonly count: number };
          assert.strictEqual(migCount.count, toMigrationInclusive);

          const threadRow = db
            .prepare(
              `SELECT thread_id, project_id, runtime_mode, provider_instance_id,
                        active_provider_thread_id, payload_json
                 FROM orchestration_v2_projection_threads
                 WHERE thread_id = ?`,
            )
            .get(TARGET_THREAD_ID) as {
            readonly thread_id: string;
            readonly project_id: string;
            readonly runtime_mode: string;
            readonly provider_instance_id: string;
            readonly active_provider_thread_id: string | null;
            readonly payload_json: string;
          };
          assert.strictEqual(threadRow.project_id, SHARED_PROJECT_ID);
          assert.strictEqual(threadRow.runtime_mode, "approval-required");
          assert.strictEqual(threadRow.provider_instance_id, "codex");
          assert.isNull(threadRow.active_provider_thread_id);
          const parsedThread = JSON.parse(threadRow.payload_json) as Record<string, unknown>;
          assert.strictEqual(parsedThread.historyOrigin, "v1_import");
          assert.isNull(parsedThread.worktreePath);
          assert.isNull(parsedThread.branch);

          // Ordered timeline items preserve exact 1..4 order even with equal timestamps and reversed IDs.
          const items = db
            .prepare(
              `SELECT item.turn_item_id, item.ordinal, item.type, item.run_id, item.payload_json
                 FROM orchestration_v2_projection_turn_items item
                 JOIN orchestration_v2_turn_item_positions pos
                   ON pos.thread_id = item.thread_id AND pos.turn_item_id = item.turn_item_id
                 WHERE item.thread_id = ?
                 ORDER BY pos.ordinal ASC`,
            )
            .all(TARGET_THREAD_ID) as Array<{
            readonly turn_item_id: string;
            readonly ordinal: number;
            readonly type: string;
            readonly run_id: string | null;
            readonly payload_json: string;
          }>;
          assert.deepStrictEqual(
            items.map((i) => i.turn_item_id),
            [ITEM_ID_1, ITEM_ID_2, ITEM_ID_3, ITEM_ID_4],
          );
          assert.deepStrictEqual(
            items.map((i) => i.ordinal),
            [1, 2, 3, 4],
          );
          assert.isTrue(items.every((i) => i.run_id === null));

          const item2Payload = JSON.parse(items[1]!.payload_json) as {
            readonly text: string;
            readonly attachments: ReadonlyArray<{ readonly id: string; readonly type: string }>;
          };
          assert.strictEqual(
            item2Payload.text,
            "FULL_DEDUP_ASSISTANT_TEXT: report attached with findings",
          );
          assert.strictEqual(item2Payload.attachments[0]?.id, src.attachmentIds.assistantFile);

          // Outbox remains empty (zero auto-replayed effects).
          const outboxCount = db
            .prepare("SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox")
            .get() as { readonly count: number };
          assert.strictEqual(outboxCount.count, 0);

          // Destination scripts, sign-ins, schedules, and subsequent thread stay intact.
          const destProj = db
            .prepare("SELECT scripts_json FROM projection_projects WHERE project_id = ?")
            .get(SHARED_PROJECT_ID) as { readonly scripts_json: string };
          assert.include(destProj.scripts_json, "DEST_KEEP_SCRIPT");
          assert.notInclude(destProj.scripts_json, "SRC_SECRET_SCRIPT");

          const destSession = db
            .prepare("SELECT subject FROM auth_sessions WHERE session_id = 'sess-destination'")
            .get() as { readonly subject: string };
          assert.strictEqual(destSession.subject, "DEST_SECRET_SUBJECT");

          const laterRow = db
            .prepare(
              "SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ?",
            )
            .get(LATER_DEST_THREAD_ID) as { readonly payload_json: string } | undefined;
          assert.isDefined(laterRow);
          assert.include(laterRow.payload_json, "DEST_SUBSEQUENT_WORK_MUST_SURVIVE");

          // Check per-run item counts trigger worked on both 96 and 130 (and thread counts on 130).
          const runlessCount = db
            .prepare(
              "SELECT item_count FROM orchestration_v2_projection_turn_item_counts WHERE thread_id = ? AND run_key = ''",
            )
            .get(TARGET_THREAD_ID) as { readonly item_count: number };
          assert.strictEqual(runlessCount.item_count, 4);
          if (toMigrationInclusive >= 130) {
            const threadCount = db
              .prepare(
                "SELECT item_count FROM orchestration_v2_projection_thread_item_counts WHERE thread_id = ?",
              )
              .get(TARGET_THREAD_ID) as { readonly item_count: number };
            assert.strictEqual(threadCount.item_count, 4);
          }
        } finally {
          db.close();
        }

        // Verify all 4 restored attachment bytes (user + assistant, image + file) match SHA-256.
        const checks = [
          [`${src.attachmentIds.userImage}.png`, USER_IMG_BYTES],
          [`${src.attachmentIds.assistantFile}.txt`, ASST_FILE_BYTES],
          [`${src.attachmentIds.userFile}.json`, USER_FILE_BYTES],
          [`${src.attachmentIds.assistantImage}.webp`, ASST_IMG_BYTES],
        ] as const;
        for (const [rel, expected] of checks) {
          const actual = NodeFS.readFileSync(NodePath.join(dest.attachmentsDir, rel));
          assert.strictEqual(sha256Hex(actual), sha256Hex(expected), rel);
        }
        assert.strictEqual(
          NodeFS.readFileSync(
            NodePath.join(dest.attachmentsDir, "dest-existing-attachment.txt"),
            "utf8",
          ),
          "DEST_KEEP_FILE",
        );

        // Second restore of the same archive refuses cleanly with collision.
        const duplicateErr = yield* Effect.flip(
          restoreThreadHistory({ stateDir: dest.stateDir, archiveDir }),
        );
        assert.strictEqual(duplicateErr.code, "collision");
      }),
  );

  it.effect("refuses cross-version restores (0.1.10 <-> 0.1.14) and unsupported schemas", () =>
    Effect.gen(function* () {
      const workspaceDir = makeTempDir("t3-history-cross-ws-");
      const home10 = yield* seedSyntheticHome({
        role: "source",
        toMigrationInclusive: 96,
        workspaceDir,
        includeTargetThread: true,
      });
      const home14 = yield* seedSyntheticHome({
        role: "destination",
        toMigrationInclusive: 130,
        workspaceDir,
      });
      const src14 = yield* seedSyntheticHome({
        role: "source",
        toMigrationInclusive: 130,
        workspaceDir,
        includeTargetThread: true,
      });
      const dest10 = yield* seedSyntheticHome({
        role: "destination",
        toMigrationInclusive: 96,
        workspaceDir,
      });

      const arch10 = NodePath.join(makeTempDir("t3-arch10-"), "bundle");
      const arch14 = NodePath.join(makeTempDir("t3-arch14-"), "bundle");
      yield* exportThreadHistory({
        stateDir: home10.stateDir,
        threadId: TARGET_THREAD_ID,
        outputDir: arch10,
      });
      yield* exportThreadHistory({
        stateDir: src14.stateDir,
        threadId: TARGET_THREAD_ID,
        outputDir: arch14,
      });

      const snap14 = snapshotTree(home14.stateDir);
      const err10to14 = yield* Effect.flip(
        restoreThreadHistory({ stateDir: home14.stateDir, archiveDir: arch10 }),
      );
      assert.strictEqual(err10to14.code, "schema_mismatch");
      // Only lock file may be created on non-dry-run; database must remain unchanged.
      assert.strictEqual(snapshotTree(home14.stateDir)["statev2.sqlite"], snap14["statev2.sqlite"]);

      const err14to10 = yield* Effect.flip(
        restoreThreadHistory({ stateDir: dest10.stateDir, archiveDir: arch14 }),
      );
      assert.strictEqual(err14to10.code, "schema_mismatch");

      // Unsupported schema (95 migrations) refuses both export and restore.
      const unsupported = yield* seedSyntheticHome({
        role: "source",
        toMigrationInclusive: 95,
        workspaceDir,
      });
      const exportErr = yield* Effect.flip(
        exportThreadHistory({
          stateDir: unsupported.stateDir,
          threadId: TARGET_THREAD_ID,
          outputDir: NodePath.join(makeTempDir("t3-unsup-"), "bundle"),
        }),
      );
      assert.strictEqual(exportErr.code, "unsupported_schema");
      const restoreErr = yield* Effect.flip(
        restoreThreadHistory({ stateDir: unsupported.stateDir, archiveDir: arch10 }),
      );
      assert.strictEqual(restoreErr.code, "unsupported_schema");
    }),
  );

  it.effect(
    "refuses export, restore, dry-run, and recover while server ownership lock is held",
    () =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir("t3-history-lock-ws-");
        const src = yield* seedSyntheticHome({
          role: "source",
          toMigrationInclusive: 130,
          workspaceDir,
          includeTargetThread: true,
        });
        const dest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const arch = NodePath.join(makeTempDir("t3-history-lock-arch-"), "bundle");
        yield* exportThreadHistory({
          stateDir: src.stateDir,
          threadId: TARGET_THREAD_ID,
          outputDir: arch,
        });

        const destRuntimeState = NodePath.join(dest.stateDir, "server-runtime.json");
        const srcRuntimeState = NodePath.join(src.stateDir, "server-runtime.json");

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* ServerOwnership.holdServerOwnershipLock(srcRuntimeState);
            yield* ServerOwnership.holdServerOwnershipLock(destRuntimeState);

            const e1 = yield* Effect.flip(
              exportThreadHistory({
                stateDir: src.stateDir,
                threadId: TARGET_THREAD_ID,
                outputDir: NodePath.join(makeTempDir("t3-history-lock-out-"), "bundle"),
              }),
            );
            assert.strictEqual(e1.code, "server_running");

            const e2 = yield* Effect.flip(
              restoreThreadHistory({ stateDir: dest.stateDir, archiveDir: arch, dryRun: true }),
            );
            assert.strictEqual(e2.code, "server_running");

            const e3 = yield* Effect.flip(
              restoreThreadHistory({ stateDir: dest.stateDir, archiveDir: arch }),
            );
            assert.strictEqual(e3.code, "server_running");

            const e4 = yield* Effect.flip(
              recoverPendingHistoryRestore({ stateDir: dest.stateDir }),
            );
            assert.strictEqual(e4.code, "server_running");
          }),
        );
      }),
  );

  it.effect(
    "refuses corrupt, incomplete, extra-key, extra-file, tampered, and mismatched-project archives",
    () =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir("t3-history-valid-ws-");
        const src = yield* seedSyntheticHome({
          role: "source",
          toMigrationInclusive: 130,
          workspaceDir,
          includeTargetThread: true,
        });
        const dest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const baseArchive = NodePath.join(makeTempDir("t3-history-base-arch-"), "bundle");
        yield* exportThreadHistory({
          stateDir: src.stateDir,
          threadId: TARGET_THREAD_ID,
          outputDir: baseArchive,
        });

        const cloneArchive = (mutate: (dir: string) => void) => {
          const copy = NodePath.join(makeTempDir("t3-history-mut-"), "bundle");
          NodeFS.cpSync(baseArchive, copy, { recursive: true });
          mutate(copy);
          return copy;
        };

        const invalidCases: ReadonlyArray<readonly [string, (dir: string) => void]> = [
          ["missing manifest", (d) => NodeFS.rmSync(NodePath.join(d, "manifest.json"))],
          ["missing thread.json", (d) => NodeFS.rmSync(NodePath.join(d, "thread.json"))],
          [
            "extra top-level file",
            (d) => NodeFS.writeFileSync(NodePath.join(d, "unexpected.txt"), "nope"),
          ],
          [
            "extra file in attachments",
            (d) => NodeFS.writeFileSync(NodePath.join(d, "attachments", "extra.png"), "nope"),
          ],
          [
            "unknown key in manifest",
            (d) => {
              const m = JSON.parse(NodeFS.readFileSync(NodePath.join(d, "manifest.json"), "utf8"));
              m.extraField = true;
              NodeFS.writeFileSync(NodePath.join(d, "manifest.json"), JSON.stringify(m));
            },
          ],
          [
            "complete=false in manifest",
            (d) => {
              const m = JSON.parse(NodeFS.readFileSync(NodePath.join(d, "manifest.json"), "utf8"));
              m.complete = false;
              NodeFS.writeFileSync(NodePath.join(d, "manifest.json"), JSON.stringify(m));
            },
          ],
          [
            "tampered thread.json checksum",
            (d) => {
              const raw = NodeFS.readFileSync(NodePath.join(d, "thread.json"), "utf8");
              NodeFS.writeFileSync(
                NodePath.join(d, "thread.json"),
                raw.replace("FIRST_USER_MSG", "TAMPERED_U_MSG"),
              );
            },
          ],
          [
            "unknown key inside attachment metadata (re-signed)",
            (d) => {
              const t = JSON.parse(NodeFS.readFileSync(NodePath.join(d, "thread.json"), "utf8"));
              t.messages[0].attachments[0].unexpectedKey = "bad";
              const bytes = Buffer.from(JSON.stringify(t), "utf8");
              NodeFS.writeFileSync(NodePath.join(d, "thread.json"), bytes);
              const m = JSON.parse(NodeFS.readFileSync(NodePath.join(d, "manifest.json"), "utf8"));
              m.threadFile.sizeBytes = bytes.length;
              m.threadFile.sha256 = sha256Hex(bytes);
              NodeFS.writeFileSync(NodePath.join(d, "manifest.json"), JSON.stringify(m));
            },
          ],
          [
            "tampered attachment bytes",
            (d) => {
              const target = NodePath.join(d, "attachments", `${src.attachmentIds.userImage}.png`);
              const b = Buffer.from(NodeFS.readFileSync(target));
              b[0] = (b[0]! ^ 0xff) & 0xff;
              NodeFS.writeFileSync(target, b);
            },
          ],
        ];

        for (const [label, mutate] of invalidCases) {
          const mutated = cloneArchive(mutate);
          const err = yield* Effect.flip(
            restoreThreadHistory({ stateDir: dest.stateDir, archiveDir: mutated }),
          );
          assert.strictEqual(err.code, "archive_invalid", label);
        }

        // Missing project on destination.
        const otherWs = makeTempDir("t3-history-other-ws-");
        const missingProjDest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir: otherWs,
        });
        const dbMismatch = new NodeSqlite.DatabaseSync(missingProjDest.dbPath);
        dbMismatch
          .prepare("UPDATE projection_projects SET workspace_root = ? WHERE project_id = ?")
          .run(otherWs, SHARED_PROJECT_ID);
        dbMismatch.close();
        const wsMismatchErr = yield* Effect.flip(
          restoreThreadHistory({ stateDir: missingProjDest.stateDir, archiveDir: baseArchive }),
        );
        assert.strictEqual(wsMismatchErr.code, "project_mismatch");

        const dbDeleted = new NodeSqlite.DatabaseSync(missingProjDest.dbPath);
        dbDeleted
          .prepare("UPDATE projection_projects SET deleted_at = ? WHERE project_id = ?")
          .run("2026-12-16T00:00:00.000Z", SHARED_PROJECT_ID);
        dbDeleted.close();
        const deletedProjErr = yield* Effect.flip(
          restoreThreadHistory({ stateDir: missingProjDest.stateDir, archiveDir: baseArchive }),
        );
        assert.strictEqual(deletedProjErr.code, "project_not_found");
      }),
  );

  it.effect(
    "refuses ineligible threads and invalid attachments on export with zero archive created",
    () =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir("t3-history-inelig-ws-");
        const cases: ReadonlyArray<
          readonly [
            string,
            "thread_ineligible" | "attachment_invalid",
            (home: SeededHome, db: NodeSqlite.DatabaseSync) => void,
          ]
        > = [
          [
            "deleted thread",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                "UPDATE orchestration_v2_projection_threads SET deleted_at = ? WHERE thread_id = ?",
              ).run(EQUAL_TS, TARGET_THREAD_ID);
            },
          ],
          [
            "forked thread",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `UPDATE orchestration_v2_projection_threads
               SET payload_json = json_set(payload_json, '$.forkedFrom', json('{"type":"run","threadId":"parent","runId":"r1"}'))
               WHERE thread_id = ?`,
              ).run(TARGET_THREAD_ID);
            },
          ],
          [
            "side chat thread",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `UPDATE orchestration_v2_projection_threads
               SET payload_json = json_set(payload_json, '$.lineage.sideChat', json('true'))
               WHERE thread_id = ?`,
              ).run(TARGET_THREAD_ID);
            },
          ],
          [
            "linked environment thread",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `UPDATE orchestration_v2_projection_threads
               SET payload_json = json_set(payload_json, '$.linkOrigin', json('{"sessionId":"s1","label":"L"}'))
               WHERE thread_id = ?`,
              ).run(TARGET_THREAD_ID);
            },
          ],
          [
            "thread with subagent row",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_projection_subagents (
                subagent_id, thread_id, run_id, parent_node_id, provider, driver,
                provider_instance_id, provider_thread_id, child_thread_id, origin,
                status, started_at, completed_at, updated_at, completion_delivery_state, payload_json
              ) VALUES ('sub-1', ?, 'run-src-1', 'n1', 'codex', 'codex', 'codex', NULL, 'child-1', 'native', 'completed', ?, ?, ?, NULL, '{}')`,
              ).run(TARGET_THREAD_ID, EQUAL_TS, EQUAL_TS, EQUAL_TS);
            },
          ],
          [
            "active running run",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                "UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE thread_id = ?",
              ).run(TARGET_THREAD_ID);
            },
          ],
          [
            "clean-context boundary (freshContext=true)",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `UPDATE orchestration_v2_projection_runs
               SET payload_json = json_set(payload_json, '$.freshContext', json('true'))
               WHERE thread_id = ?`,
              ).run(TARGET_THREAD_ID);
            },
          ],
          [
            "streaming message",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                "UPDATE orchestration_v2_projection_messages SET streaming = 1 WHERE message_id = ?",
              ).run(MSG_ID_2);
            },
          ],
          [
            "scheduled task bound thread",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                "UPDATE scheduled_tasks SET thread_id = ? WHERE task_id = 'sched-source'",
              ).run(TARGET_THREAD_ID);
            },
          ],
          [
            "workflow_steps bound thread",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `INSERT INTO workflow_runs (
                run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at
              ) VALUES ('wf-run-1', 'test', 1, 'v1', 'k1', 'Test WF', 'completed', ?, ?)`,
              ).run(EQUAL_TS, EQUAL_TS);
              db.prepare(
                `INSERT INTO workflow_steps (
                run_id, name, kind, status, thread_id, started_at
              ) VALUES ('wf-run-1', 'step-1', 'agent', 'completed', ?, ?)`,
              ).run(TARGET_THREAD_ID, EQUAL_TS);
            },
          ],
          [
            "unfinished legacy import",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_legacy_imports (
                thread_id, source_updated_at, shell_imported_at, transcript_imported_at, last_error
              ) VALUES (?, ?, ?, NULL, NULL)`,
              ).run(TARGET_THREAD_ID, EQUAL_TS, EQUAL_TS);
            },
          ],
          [
            "missing attachment file on disk",
            "attachment_invalid",
            (h) => {
              NodeFS.rmSync(
                NodePath.join(h.attachmentsDir, `${h.attachmentIds.assistantFile}.txt`),
              );
            },
          ],
          [
            "symlink attachment file on disk",
            "attachment_invalid",
            (h) => {
              const target = NodePath.join(
                h.attachmentsDir,
                `${h.attachmentIds.assistantFile}.txt`,
              );
              const other = NodePath.join(h.baseDir, "outside.txt");
              NodeFS.writeFileSync(other, ASST_FILE_BYTES);
              NodeFS.rmSync(target);
              NodeFS.symlinkSync(other, target);
            },
          ],
          [
            "rolled_back run",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                "UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE thread_id = ?",
              ).run(TARGET_THREAD_ID);
            },
          ],
          [
            "unresolved runtime request",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_projection_runtime_requests (
                runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
                created_at, resolved_at, payload_json
              ) VALUES ('req-1', ?, 'n1', 'pt1', 'approval', 'pending', ?, NULL, '{}')`,
              ).run(TARGET_THREAD_ID, EQUAL_TS);
            },
          ],
          [
            "pending outbox effect",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_effect_outbox (
                effect_id, command_id, thread_id, effect_type, payload_json, status,
                attempt_count, available_at, lease_owner, lease_expires_at, created_at,
                updated_at, completed_at, last_error
              ) VALUES ('eff-1', 'cmd-1', ?, 'provider.start', '{}', 'pending', 0, ?, NULL, NULL, ?, ?, NULL, NULL)`,
              ).run(TARGET_THREAD_ID, EQUAL_TS, EQUAL_TS, EQUAL_TS);
            },
          ],
          [
            "active launch workflow",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_thread_launch_workflows (
                command_id, thread_id, project_id, status, title, created_at, updated_at
              ) VALUES ('cmd-launch-1', ?, ?, 'running', 'Launching', ?, ?)`,
              ).run(TARGET_THREAD_ID, SHARED_PROJECT_ID, EQUAL_TS, EQUAL_TS);
            },
          ],
          [
            "dependent child thread",
            "thread_ineligible",
            (_h, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
                interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at,
                deleted_at, payload_json
              ) VALUES ('thread:child-of-target', ?, 'Child', 'codex', 'codex', 'approval-required', 'default', NULL, ?, ?, NULL, NULL, ?)`,
              ).run(
                SHARED_PROJECT_ID,
                EQUAL_TS,
                EQUAL_TS,
                JSON.stringify({
                  lineage: {
                    parentThreadId: TARGET_THREAD_ID,
                    relationshipToParent: "fork",
                    rootThreadId: TARGET_THREAD_ID,
                  },
                }),
              );
            },
          ],
          [
            "pending attachment id",
            "attachment_invalid",
            (_h, db) => {
              db.prepare(
                `UPDATE orchestration_v2_projection_messages
               SET payload_json = json_set(payload_json, '$.attachments', json('[{"type":"image","id":"pending-00000000-0000-4000-8000-000000000001","name":"p.png","mimeType":"image/png","sizeBytes":10}]'))
               WHERE message_id = ?`,
              ).run(MSG_ID_1);
            },
          ],
          [
            "unsupported ChatUnknownAttachment",
            "attachment_invalid",
            (_h, db) => {
              db.prepare(
                `UPDATE orchestration_v2_projection_messages
               SET payload_json = json_set(payload_json, '$.attachments', json('[{"type":"audio","id":"att-audio","name":"clip.wav","mimeType":"audio/wav","sizeBytes":10}]'))
               WHERE message_id = ?`,
              ).run(MSG_ID_1);
            },
          ],
        ];

        for (const [label, expectedCode, mutate] of cases) {
          const home = yield* seedSyntheticHome({
            role: "source",
            toMigrationInclusive: 130,
            workspaceDir,
            includeTargetThread: true,
          });
          const db = new NodeSqlite.DatabaseSync(home.dbPath);
          try {
            mutate(home, db);
          } finally {
            db.close();
          }
          const outDir = NodePath.join(makeTempDir("t3-inelig-out-"), "bundle");
          const err = yield* Effect.flip(
            exportThreadHistory({
              stateDir: home.stateDir,
              threadId: TARGET_THREAD_ID,
              outputDir: outDir,
            }),
          );
          assert.strictEqual(err.code, expectedCode, label);
          assert.isFalse(NodeFS.existsSync(outDir), `${label} must not create archive`);
        }
      }),
  );

  it.effect(
    "refuses global ID and attachment file collisions across unrelated destination threads",
    () =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir("t3-history-coll-ws-");
        const src = yield* seedSyntheticHome({
          role: "source",
          toMigrationInclusive: 130,
          workspaceDir,
          includeTargetThread: true,
        });
        const archiveDir = NodePath.join(makeTempDir("t3-history-coll-arch-"), "bundle");
        yield* exportThreadHistory({
          stateDir: src.stateDir,
          threadId: TARGET_THREAD_ID,
          outputDir: archiveDir,
        });

        const collisionCases: ReadonlyArray<
          readonly [string, (dest: SeededHome, db: NodeSqlite.DatabaseSync) => void]
        > = [
          [
            "deleted thread tombstone",
            (_d, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
                interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at,
                deleted_at, payload_json
              ) VALUES (?, ?, 'Tombstone', 'codex', 'codex', 'approval-required', 'default', NULL, ?, ?, NULL, ?, '{}')`,
              ).run(TARGET_THREAD_ID, SHARED_PROJECT_ID, EQUAL_TS, EQUAL_TS, EQUAL_TS);
            },
          ],
          [
            "message_id collision on another thread",
            (_d, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_projection_messages (
                message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json, search_text
              ) VALUES (?, ?, NULL, NULL, 'user', 0, ?, ?, '{}', '')`,
              ).run(MSG_ID_3, LATER_DEST_THREAD_ID, EQUAL_TS, EQUAL_TS);
            },
          ],
          [
            "turn_item_id collision on another thread",
            (_d, db) => {
              db.prepare(
                `INSERT INTO orchestration_v2_projection_turn_items (
                turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
                parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
              ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 99, 'user_message', 'completed', ?, '{}', 0)`,
              ).run(ITEM_ID_2, LATER_DEST_THREAD_ID, EQUAL_TS);
            },
          ],
          [
            "event_id collision in orchestration_events",
            (_d, db) => {
              db.prepare(
                `INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
                command_id, causation_event_id, correlation_id, actor_kind, payload_json,
                metadata_json, application_event_version
              ) VALUES (?, 'thread', ?, 0, 'thread.created', ?, NULL, NULL, NULL, 'server', '{}', '{}', 2)`,
              ).run(
                `lazurio-history:v1:${TARGET_THREAD_ID}:created`,
                LATER_DEST_THREAD_ID,
                EQUAL_TS,
              );
            },
          ],
          [
            "scheduled_tasks.thread_id collision",
            (_d, db) => {
              db.prepare(
                "UPDATE scheduled_tasks SET thread_id = ? WHERE task_id = 'sched-destination'",
              ).run(TARGET_THREAD_ID);
            },
          ],
          [
            "workflow_steps.thread_id collision",
            (_d, db) => {
              db.prepare(
                `INSERT INTO workflow_runs (
                run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at
              ) VALUES ('wf-dest-1', 'test', 1, 'v1', 'k1', 'Test WF', 'completed', ?, ?)`,
              ).run(EQUAL_TS, EQUAL_TS);
              db.prepare(
                `INSERT INTO workflow_steps (
                run_id, name, kind, status, thread_id, started_at
              ) VALUES ('wf-dest-1', 'step-1', 'agent', 'completed', ?, ?)`,
              ).run(TARGET_THREAD_ID, EQUAL_TS);
            },
          ],
          [
            "target attachment file already exists",
            (d) => {
              NodeFS.writeFileSync(
                NodePath.join(d.attachmentsDir, `${src.attachmentIds.assistantImage}.webp`),
                "UNRELATED_EXISTING_FILE",
              );
            },
          ],
        ];

        for (const [label, mutate] of collisionCases) {
          const dest = yield* seedSyntheticHome({
            role: "destination",
            toMigrationInclusive: 130,
            workspaceDir,
          });
          const db = new NodeSqlite.DatabaseSync(dest.dbPath);
          try {
            mutate(dest, db);
          } finally {
            db.close();
          }
          const err = yield* Effect.flip(
            restoreThreadHistory({ stateDir: dest.stateDir, archiveDir }),
          );
          assert.strictEqual(err.code, "collision", label);
          assert.isFalse(
            NodeFS.existsSync(NodePath.join(dest.stateDir, "lazurio-history-restore")),
            `${label} must not leave journal behind`,
          );
        }
      }),
  );

  it.effect(
    "recovers cleanly from crashes at every phase and fails closed on ambiguous target files",
    () =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir("t3-history-crash-ws-");
        const src = yield* seedSyntheticHome({
          role: "source",
          toMigrationInclusive: 130,
          workspaceDir,
          includeTargetThread: true,
        });
        const archiveDir = NodePath.join(makeTempDir("t3-history-crash-arch-"), "bundle");
        yield* exportThreadHistory({
          stateDir: src.stateDir,
          threadId: TARGET_THREAD_ID,
          outputDir: archiveDir,
        });

        const preCommitPhases: ReadonlyArray<RestoreCrashPhase> = [
          "after-stage",
          "after-journal",
          "mid-link",
          "after-link-before-commit",
        ];

        for (const crashPhase of preCommitPhases) {
          const dest = yield* seedSyntheticHome({
            role: "destination",
            toMigrationInclusive: 130,
            workspaceDir,
          });
          const crashErr = yield* Effect.flip(
            restoreThreadHistory({
              stateDir: dest.stateDir,
              archiveDir,
              onPhase: (phase) => {
                if (phase === crashPhase) throw new Error(`simulated crash at ${phase}`);
              },
            }),
          );
          assert.include(crashErr.detail, `simulated crash at ${crashPhase}`);

          // Pending journal blocks export and restore until recover runs.
          const blocked = yield* Effect.flip(
            restoreThreadHistory({ stateDir: dest.stateDir, archiveDir }),
          );
          assert.strictEqual(blocked.code, "pending_recovery_journal", crashPhase);

          const recovered = yield* recoverPendingHistoryRestore({ stateDir: dest.stateDir });
          assert.strictEqual(recovered.status, "rolled_back", crashPhase);
          assert.strictEqual(recovered.preservedFiles, 0, crashPhase);
          if (crashPhase === "mid-link") assert.strictEqual(recovered.removedFiles, 1);
          if (crashPhase === "after-link-before-commit")
            assert.strictEqual(recovered.removedFiles, 4);
          assert.isFalse(
            NodeFS.existsSync(NodePath.join(dest.stateDir, "lazurio-history-restore")),
            crashPhase,
          );
          // Unrelated destination attachment survived rollback untouched.
          assert.strictEqual(
            NodeFS.readFileSync(
              NodePath.join(dest.attachmentsDir, "dest-existing-attachment.txt"),
              "utf8",
            ),
            "DEST_KEEP_FILE",
          );

          // Clean retry now succeeds completely.
          const retry = yield* restoreThreadHistory({ stateDir: dest.stateDir, archiveDir });
          assert.strictEqual(retry.threadId, TARGET_THREAD_ID);
        }

        // Post-commit crash preserves committed thread and attachments and cleans up journal.
        const postCommitDest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        yield* Effect.flip(
          restoreThreadHistory({
            stateDir: postCommitDest.stateDir,
            archiveDir,
            onPhase: (phase) => {
              if (phase === "after-commit-before-cleanup") {
                throw new Error("simulated crash after commit");
              }
            },
          }),
        );
        const completed = yield* recoverPendingHistoryRestore({
          stateDir: postCommitDest.stateDir,
        });
        assert.strictEqual(completed.status, "completed_cleanup");
        assert.strictEqual(completed.threadId, TARGET_THREAD_ID);
        assert.strictEqual(completed.preservedFiles, 4);
        assert.strictEqual(completed.removedFiles, 0);
        assert.isFalse(
          NodeFS.existsSync(NodePath.join(postCommitDest.stateDir, "lazurio-history-restore")),
        );
        // Second recover reports clean.
        const secondRecover = yield* recoverPendingHistoryRestore({
          stateDir: postCommitDest.stateDir,
        });
        assert.strictEqual(secondRecover.status, "clean");

        // Ambiguous rollback: if target file bytes do not match journal SHA-256, refuse to delete it!
        const ambigDest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        yield* Effect.flip(
          restoreThreadHistory({
            stateDir: ambigDest.stateDir,
            archiveDir,
            onPhase: (phase) => {
              if (phase === "mid-link") throw new Error("simulated mid-link crash");
            },
          }),
        );
        const linkedFiles = NodeFS.readdirSync(ambigDest.attachmentsDir).filter(
          (name) => name !== "dest-existing-attachment.txt",
        );
        assert.lengthOf(linkedFiles, 1);
        const foreignPath = NodePath.join(ambigDest.attachmentsDir, linkedFiles[0]!);
        NodeFS.rmSync(foreignPath);
        NodeFS.writeFileSync(foreignPath, "FOREIGN_REPLACED_CONTENT");

        const ambigErr = yield* Effect.flip(
          recoverPendingHistoryRestore({ stateDir: ambigDest.stateDir }),
        );
        assert.strictEqual(ambigErr.code, "recovery_ambiguous");
        assert.strictEqual(NodeFS.readFileSync(foreignPath, "utf8"), "FOREIGN_REPLACED_CONTENT");

        // Identical-byte separate file (different inode) placed after `after-journal` must NOT be deleted on rollback.
        const sameBytesDest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const targetUserImgPath = NodePath.join(
          sameBytesDest.attachmentsDir,
          `${src.attachmentIds.userImage}.png`,
        );
        yield* Effect.flip(
          restoreThreadHistory({
            stateDir: sameBytesDest.stateDir,
            archiveDir,
            onPhase: (phase) => {
              if (phase === "after-journal") {
                NodeFS.writeFileSync(targetUserImgPath, USER_IMG_BYTES);
                throw new Error("simulated interrupt after unrelated identical-byte copy appeared");
              }
            },
          }),
        );
        const sameBytesErr = yield* Effect.flip(
          recoverPendingHistoryRestore({ stateDir: sameBytesDest.stateDir }),
        );
        assert.strictEqual(sameBytesErr.code, "recovery_ambiguous");
        assert.isTrue(NodeFS.existsSync(targetUserImgPath));
        assert.strictEqual(
          sha256Hex(NodeFS.readFileSync(targetUserImgPath)),
          sha256Hex(USER_IMG_BYTES),
        );

        // Real EEXIST race during publish with identical bytes at second attachment fails closed on recover.
        const eexistRaceDest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const parsedManifest = parseStrictHistoryManifest(
          NodeFS.readFileSync(NodePath.join(archiveDir, "manifest.json"), "utf8"),
        );
        assert.isTrue(parsedManifest.ok);
        const secondRelPath = parsedManifest.value.attachments[1]!.relativePath;
        const secondArchiveBytes = NodeFS.readFileSync(
          NodePath.join(archiveDir, "attachments", secondRelPath),
        );
        const secondTargetPath = NodePath.join(eexistRaceDest.attachmentsDir, secondRelPath);
        const eexistErr = yield* Effect.flip(
          restoreThreadHistory({
            stateDir: eexistRaceDest.stateDir,
            archiveDir,
            onPhase: (phase) => {
              if (phase === "mid-link") {
                NodeFS.writeFileSync(secondTargetPath, secondArchiveBytes);
              }
            },
          }),
        );
        assert.strictEqual(eexistErr.code, "collision");
        const raceRecoverErr = yield* Effect.flip(
          recoverPendingHistoryRestore({ stateDir: eexistRaceDest.stateDir }),
        );
        assert.strictEqual(raceRecoverErr.code, "recovery_ambiguous");
        assert.isTrue(NodeFS.existsSync(secondTargetPath));
        assert.strictEqual(
          sha256Hex(NodeFS.readFileSync(secondTargetPath)),
          sha256Hex(secondArchiveBytes),
        );

        // Missing staged file during uncommitted rollback prevents proving hard-link ownership -> fail closed.
        const missingStageDest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        yield* Effect.flip(
          restoreThreadHistory({
            stateDir: missingStageDest.stateDir,
            archiveDir,
            onPhase: (phase) => {
              if (phase === "mid-link") throw new Error("simulated crash mid-link");
            },
          }),
        );
        const journalDirMissingStage = NodePath.join(
          missingStageDest.stateDir,
          "lazurio-history-restore",
        );
        const stagedSubdir = NodeFS.readdirSync(journalDirMissingStage).find((n) =>
          n.startsWith("op-"),
        )!;
        NodeFS.rmSync(NodePath.join(journalDirMissingStage, stagedSubdir), {
          recursive: true,
          force: true,
        });
        const linkedStillPresent = NodeFS.readdirSync(missingStageDest.attachmentsDir).filter(
          (name) => name !== "dest-existing-attachment.txt",
        );
        assert.lengthOf(linkedStillPresent, 1);
        const missingStageErr = yield* Effect.flip(
          recoverPendingHistoryRestore({ stateDir: missingStageDest.stateDir }),
        );
        assert.strictEqual(missingStageErr.code, "recovery_ambiguous");
        assert.isTrue(
          NodeFS.existsSync(NodePath.join(missingStageDest.attachmentsDir, linkedStillPresent[0]!)),
        );

        // Corrupt pending.json and unexpected extra file in journal dir fail closed without deleting files.
        const corruptDest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const corruptJournalDir = NodePath.join(corruptDest.stateDir, "lazurio-history-restore");
        NodeFS.mkdirSync(corruptJournalDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(corruptJournalDir, "pending.json"), "{not-valid-json");
        const corruptErr = yield* Effect.flip(
          recoverPendingHistoryRestore({ stateDir: corruptDest.stateDir }),
        );
        assert.strictEqual(corruptErr.code, "recovery_ambiguous");

        const extraEntryDest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const extraJournalDir = NodePath.join(extraEntryDest.stateDir, "lazurio-history-restore");
        NodeFS.mkdirSync(extraJournalDir, { recursive: true });
        const strangerFile = NodePath.join(extraJournalDir, "stranger.txt");
        NodeFS.writeFileSync(strangerFile, "KEEP_ME");
        const extraEntryErr = yield* Effect.flip(
          recoverPendingHistoryRestore({ stateDir: extraEntryDest.stateDir }),
        );
        assert.strictEqual(extraEntryErr.code, "recovery_ambiguous");
        assert.strictEqual(NodeFS.readFileSync(strangerFile, "utf8"), "KEEP_ME");
      }),
  );

  it.effect(
    "continues restored thread after restart with zero auto-replayed runs and exactly one synthetic provider reply surviving another restart",
    () =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir("t3-history-cont-ws-");
        const src = yield* seedSyntheticHome({
          role: "source",
          toMigrationInclusive: 130,
          workspaceDir,
          includeTargetThread: true,
        });
        const dest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const archiveDir = NodePath.join(makeTempDir("t3-history-cont-arch-"), "bundle");
        yield* exportThreadHistory({
          stateDir: src.stateDir,
          threadId: TARGET_THREAD_ID,
          outputDir: archiveDir,
        });
        yield* restoreThreadHistory({ stateDir: dest.stateDir, archiveDir });

        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        interface CapturedTurn {
          readonly threadId: ThreadId;
          readonly text: string;
        }
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const unimplemented = (detail: string) =>
          Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));

        const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: (sessionInput) =>
            Effect.gen(function* () {
              const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
              const now = yield* DateTime.now;
              const providerSession: OrchestrationV2ProviderSession = {
                id: sessionInput.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: sessionInput.runtimePolicy.cwd ?? workspaceDir,
                model: "gpt-5.4",
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              };
              return {
                instanceId,
                driver,
                providerSessionId: sessionInput.providerSessionId,
                providerSession,
                events: Stream.fromPubSub(events),
                ensureThread: (threadInput) =>
                  Effect.gen(function* () {
                    const createdAt = yield* DateTime.now;
                    const nativeId = `synthetic:${threadInput.threadId}`;
                    return {
                      id: ProviderThreadId.make(`provider-thread:${nativeId}`),
                      driver,
                      providerInstanceId: instanceId,
                      providerSessionId: sessionInput.providerSessionId,
                      appThreadId: threadInput.threadId,
                      ownerNodeId: null,
                      nativeThreadRef: { driver, nativeId, strength: "strong" },
                      nativeConversationHeadRef: null,
                      status: "idle",
                      firstRunOrdinal: null,
                      lastRunOrdinal: null,
                      handoffIds: [],
                      forkedFrom: null,
                      createdAt,
                      updatedAt: createdAt,
                    } satisfies OrchestrationV2ProviderThread;
                  }),
                resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                startTurn: (turnInput) =>
                  Effect.gen(function* () {
                    yield* Ref.update(capturedTurns, (turns) => [
                      ...turns,
                      { threadId: turnInput.threadId, text: turnInput.message.text },
                    ]);
                    const eventTime = yield* DateTime.now;
                    const providerTurnId = ProviderTurnId.make(
                      `provider-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                    );
                    const replyMessageId = MessageId.make(
                      `message:cont:${turnInput.runOrdinal}:assistant`,
                    );
                    yield* PubSub.publishAll(events, [
                      {
                        type: "provider_turn.updated",
                        driver,
                        providerTurn: {
                          id: providerTurnId,
                          providerThreadId: turnInput.providerThread.id,
                          nodeId: turnInput.rootNodeId,
                          runAttemptId: turnInput.attemptId,
                          nativeTurnRef: {
                            driver,
                            nativeId: `native-turn:${turnInput.runOrdinal}`,
                            strength: "strong",
                          },
                          ordinal: turnInput.runOrdinal,
                          status: "completed",
                          startedAt: eventTime,
                          completedAt: eventTime,
                        },
                      },
                      {
                        type: "message.updated",
                        driver,
                        message: {
                          createdBy: "agent",
                          creationSource: "provider",
                          id: replyMessageId,
                          threadId: turnInput.threadId,
                          runId: turnInput.runId,
                          nodeId: turnInput.rootNodeId,
                          role: "assistant",
                          text: "SYNTHETIC_POST_RECOVERY_REPLY",
                          attachments: [],
                          streaming: false,
                          createdAt: eventTime,
                          updatedAt: eventTime,
                        },
                      },
                      {
                        type: "turn_item.updated",
                        driver,
                        turnItem: {
                          id: TurnItemId.make(`turn-item:cont:${turnInput.runOrdinal}:assistant`),
                          threadId: turnInput.threadId,
                          runId: turnInput.runId,
                          nodeId: turnInput.rootNodeId,
                          providerThreadId: turnInput.providerThread.id,
                          providerTurnId,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: turnInput.runOrdinal * 100 + 1,
                          status: "completed",
                          title: null,
                          startedAt: eventTime,
                          completedAt: eventTime,
                          updatedAt: eventTime,
                          type: "assistant_message",
                          messageId: replyMessageId,
                          text: "SYNTHETIC_POST_RECOVERY_REPLY",
                          streaming: false,
                        },
                      },
                      {
                        type: "turn.terminal",
                        driver,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId,
                        runOrdinal: turnInput.runOrdinal,
                        status: "completed",
                        failure: null,
                        threadDisposition: "reusable",
                      },
                    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>);
                  }),
                steerTurn: () => Effect.void,
                interruptTurn: () => Effect.void,
                respondToRuntimeRequest: () => Effect.void,
                readThreadSnapshot: () => unimplemented("unused"),
                rollbackThread: () => unimplemented("unused"),
                forkThread: () => unimplemented("unused"),
              };
            }),
        };

        const makeBootLayer = (name: string) => {
          const layerDatabase = SqlitePersistence.layerFromPath(dest.dbPath).pipe(
            Layer.provide(NodeServices.layer),
          );
          const layerEventStore = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
          const layerProjectionStore = ProjectionStore.layer.pipe(
            Layer.provide(NodePlatformCrypto.layerDigest),
            Layer.provideMerge(layerDatabase),
          );
          const layerStores = Layer.mergeAll(layerDatabase, layerEventStore, layerProjectionStore);
          const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
          const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
            {
              name,
              runtimePolicyOverride: {
                cwd: workspaceDir,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            ProviderAdapterRegistry.layerSingle(adapter),
            { databaseLayer: layerDatabase },
          );
          return Layer.mergeAll(layerStores, layerEventSink, layerOrchestrator);
        };

        // Boot 1: verify 0 auto-replayed runs before user sends a message, then continue thread.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const eventSink = yield* EventSink.EventSinkV2;

            yield* worker.drain();
            assert.lengthOf(yield* Ref.get(capturedTurns), 0);

            const beforeMsg = yield* orchestrator.getThreadProjection(TARGET_THREAD_ID);
            assert.strictEqual(beforeMsg.thread.historyOrigin, "v1_import");
            assert.lengthOf(beforeMsg.messages, 4);

            const followUpId = MessageId.make("msg-post-recovery-user-1");
            const afterSequence = yield* eventSink.latestSequence();
            const terminal = eventSink.stream({ afterSequence }).pipe(
              Stream.map((stored) => stored.event),
              Stream.filter((event) => event.type === "run.updated"),
              Stream.filter(
                (event) =>
                  event.payload.threadId === TARGET_THREAD_ID &&
                  event.payload.userMessageId === followUpId &&
                  ["completed", "failed", "interrupted", "cancelled"].includes(
                    event.payload.status,
                  ),
              ),
              Stream.take(1),
              Stream.runForEach((event) =>
                Effect.sync(() => assert.strictEqual(event.payload.status, "completed")),
              ),
            );

            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`cmd-cont-${NodeCrypto.randomUUID()}`),
              threadId: TARGET_THREAD_ID,
              messageId: followUpId,
              text: "CONTINUE_AFTER_RECOVERY_PROMPT",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* terminal.pipe(
              Effect.timeoutOrElse({
                duration: "30 seconds",
                orElse: () => Effect.die("Timed out waiting for post-recovery continuation run."),
              }),
            );
            yield* worker.drain();

            const turns = yield* Ref.get(capturedTurns);
            assert.lengthOf(turns, 1);
            assert.strictEqual(turns[0]?.threadId, TARGET_THREAD_ID);
            const sentText = turns[0]?.text ?? "";
            assert.include(sentText, "FIRST_USER_MSG");
            assert.include(sentText, "FULL_DEDUP_ASSISTANT_TEXT");
            assert.include(sentText, "SECOND_USER_MSG");
            assert.include(sentText, "SECOND_ASSISTANT_MSG");
            assert.include(sentText, "CONTINUE_AFTER_RECOVERY_PROMPT");
            // Exact ordering preserved in portable handoff despite equal timestamps.
            assert.isBelow(
              sentText.indexOf("FIRST_USER_MSG"),
              sentText.indexOf("FULL_DEDUP_ASSISTANT_TEXT"),
            );
            assert.isBelow(
              sentText.indexOf("FULL_DEDUP_ASSISTANT_TEXT"),
              sentText.indexOf("SECOND_USER_MSG"),
            );
            assert.isBelow(
              sentText.indexOf("SECOND_USER_MSG"),
              sentText.indexOf("SECOND_ASSISTANT_MSG"),
            );
          }).pipe(Effect.provide(makeBootLayer("history-recovery-boot-1"))),
        );

        // Boot 2 (second restart): still exactly 1 turn, all 6 messages & subsequent thread survive.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            yield* worker.drain();
            assert.lengthOf(yield* Ref.get(capturedTurns), 1);

            const restarted = yield* orchestrator.getThreadProjection(TARGET_THREAD_ID);
            assert.strictEqual(restarted.thread.id, TARGET_THREAD_ID);
            assert.lengthOf(restarted.messages, 6);
            assert.isTrue(
              restarted.messages.some((m) => m.text === "SYNTHETIC_POST_RECOVERY_REPLY"),
            );

            const later = yield* orchestrator.getThreadProjection(LATER_DEST_THREAD_ID);
            assert.isTrue(
              later.messages.some((m) => m.text === "DEST_SUBSEQUENT_WORK_MUST_SURVIVE"),
            );
          }).pipe(Effect.provide(makeBootLayer("history-recovery-boot-2"))),
        );
      }),
  );

  it.effect(
    "CLI commands `t3 lazurio history export|restore|recover` work end-to-end and keep capabilities unchanged",
    () =>
      Effect.gen(function* () {
        const workspaceDir = makeTempDir("t3-history-cli-ws-");
        const src = yield* seedSyntheticHome({
          role: "source",
          toMigrationInclusive: 130,
          workspaceDir,
          includeTargetThread: true,
        });
        const dest = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const outDir = NodePath.join(makeTempDir("t3-history-cli-out-"), "bundle");
        const printedBefore = (yield* TestConsole.logLines).filter(
          (line): line is string => typeof line === "string",
        ).length;

        yield* runCli([
          "lazurio",
          "history",
          "export",
          "--base-dir",
          src.baseDir,
          "--thread",
          TARGET_THREAD_ID,
          "--out",
          outDir,
          "--json",
        ]);
        yield* runCli([
          "lazurio",
          "history",
          "restore",
          "--base-dir",
          dest.baseDir,
          "--from",
          outDir,
          "--dry-run",
          "--json",
        ]);
        yield* runCli([
          "lazurio",
          "history",
          "restore",
          "--base-dir",
          dest.baseDir,
          "--from",
          outDir,
          "--json",
        ]);
        yield* runCli(["lazurio", "history", "recover", "--base-dir", dest.baseDir, "--json"]);
        yield* runCli(["lazurio", "capabilities"]);

        const lines = (yield* TestConsole.logLines)
          .filter((line): line is string => typeof line === "string")
          .slice(printedBefore);
        assert.lengthOf(lines, 5);
        const exportOut = JSON.parse(lines[0]!) as Record<string, unknown>;
        const dryRunOut = JSON.parse(lines[1]!) as Record<string, unknown>;
        const restoreOut = JSON.parse(lines[2]!) as Record<string, unknown>;
        const recoverOut = JSON.parse(lines[3]!) as Record<string, unknown>;
        assert.strictEqual(exportOut.threadId, TARGET_THREAD_ID);
        assert.strictEqual(dryRunOut.dryRun, true);
        assert.strictEqual(restoreOut.dryRun, false);
        assert.strictEqual(recoverOut.status, "clean");
        assert.strictEqual(
          lines[4],
          '{"version":1,"managedFolder":true,"modelRecommendation":true,"providerRefresh":true,"operatorPairing":true,"agentCli":true,"requestHistory":true,"threadSendIdempotency":true,"threadSendOutcome":true,"buddyThread":true,"actingSender":true,"nativeLeaseBinding":true,"nativeLeaseExtend":true,"nativeLeaseAuthorization":true}',
        );

        // Human-readable output includes explicit portable handoff & native CLI session disclaimer.
        const humanBefore = (yield* TestConsole.logLines).filter(
          (line): line is string => typeof line === "string",
        ).length;
        const destHuman = yield* seedSyntheticHome({
          role: "destination",
          toMigrationInclusive: 130,
          workspaceDir,
        });
        const afterSeedHuman = (yield* TestConsole.logLines).filter(
          (line): line is string => typeof line === "string",
        ).length;
        yield* runCli([
          "lazurio",
          "history",
          "restore",
          "--base-dir",
          destHuman.baseDir,
          "--from",
          outDir,
          "--dry-run",
        ]);
        const humanLines = (yield* TestConsole.logLines)
          .filter((line): line is string => typeof line === "string")
          .slice(Math.max(humanBefore, afterSeedHuman));
        assert.isAtLeast(humanLines.length, 2);
        assert.include(humanLines.join("\n"), "Dry-run verified");
        assert.include(humanLines.join("\n"), "docs/user/portable-handoffs.md");
        assert.include(humanLines.join("\n"), "Native provider CLI sessions are not transferred");
      }).pipe(Effect.provide(TestConsole.layer)),
  );
});
