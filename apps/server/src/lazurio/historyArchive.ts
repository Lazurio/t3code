/**
 * Lazurio overlay (Lazurio/t3code#383): versioned offline conversation archive schemas and exact
 * database schema-profile matching for `0.1.10-lazurio.7` (96) and `0.1.14-lazurio.1` (130).
 */
// @effect-diagnostics nodeBuiltinImport:off - SHA-256 checksums and canonical workspace paths.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ChatFileAttachment,
  ChatImageAttachment,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { migrationManifest } from "../persistence/Migrations.ts";

export const HISTORY_ARCHIVE_FORMAT = "t3-lazurio-history-v1" as const;
export const HISTORY_ARCHIVE_FORMAT_VERSION = 1 as const;
export const HISTORY_JOURNAL_FORMAT = "t3-lazurio-history-restore-journal-v1" as const;

const HistorySchemaProfile = Schema.Literals(["0.1.10-lazurio.7", "0.1.14-lazurio.1"]);
export type HistorySchemaProfile = typeof HistorySchemaProfile.Type;

const MIGRATION_COUNT_0_1_10_LAZURIO_7 = 96;
const MIGRATION_COUNT_0_1_14_LAZURIO_1 = 130;

const HISTORY_SCHEMA_PROFILES: Readonly<
  Record<HistorySchemaProfile, ReadonlyArray<readonly [number, string]>>
> = {
  "0.1.10-lazurio.7": migrationManifest.slice(0, MIGRATION_COUNT_0_1_10_LAZURIO_7),
  "0.1.14-lazurio.1": migrationManifest.slice(0, MIGRATION_COUNT_0_1_14_LAZURIO_1),
};

export const HISTORY_PORTABLE_CONTINUATION_NOTE =
  "Restores the same threadId, project link, ordered messages, and attachments as portable v1_import history. The next user message after restart starts a fresh provider session using the portable handoff budget (docs/user/portable-handoffs.md); attachments stay stored and visible in Chat but are not auto-sent to the provider. Native provider CLI sessions are not transferred.";

export const SupportedHistoryAttachment = Schema.Union([ChatImageAttachment, ChatFileAttachment]);
export type SupportedHistoryAttachment = typeof SupportedHistoryAttachment.Type;

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const NonEmptyString = Schema.String.check(Schema.isMinLength(1));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const HistoryArchiveMessage = Schema.Struct({
  sequenceIndex: PositiveInt,
  turnItemId: TurnItemId,
  messageId: MessageId,
  role: Schema.Literals(["user", "assistant"]),
  createdAt: NonEmptyString,
  updatedAt: NonEmptyString,
  text: Schema.String,
  attachments: Schema.Array(SupportedHistoryAttachment),
});
export type HistoryArchiveMessage = typeof HistoryArchiveMessage.Type;

const HistoryArchiveThread = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  projectTitle: NonEmptyString,
  projectWorkspaceRoot: NonEmptyString,
  title: NonEmptyString,
  createdAt: NonEmptyString,
  updatedAt: NonEmptyString,
  messages: Schema.Array(HistoryArchiveMessage),
});
export type HistoryArchiveThread = typeof HistoryArchiveThread.Type;

const HistoryArchiveAttachmentEntry = Schema.Struct({
  attachmentId: NonEmptyString,
  relativePath: NonEmptyString,
  sizeBytes: NonNegativeInt,
  sha256: Sha256Hex,
});
export type HistoryArchiveAttachmentEntry = typeof HistoryArchiveAttachmentEntry.Type;

const HistoryArchiveContinuation = Schema.Struct({
  mode: Schema.Literal("portable_v1_import"),
  hadNativeProviderBinding: Schema.Boolean,
  note: NonEmptyString,
});
export type HistoryArchiveContinuation = typeof HistoryArchiveContinuation.Type;

const HistoryArchiveManifest = Schema.Struct({
  format: Schema.Literal(HISTORY_ARCHIVE_FORMAT),
  formatVersion: Schema.Literal(HISTORY_ARCHIVE_FORMAT_VERSION),
  complete: Schema.Literal(true),
  schemaProfile: HistorySchemaProfile,
  exportedAt: NonEmptyString,
  threadId: ThreadId,
  projectId: ProjectId,
  projectWorkspaceRoot: NonEmptyString,
  messageCount: PositiveInt,
  attachmentCount: NonNegativeInt,
  continuation: HistoryArchiveContinuation,
  threadFile: Schema.Struct({
    path: Schema.Literal("thread.json"),
    sizeBytes: NonNegativeInt,
    sha256: Sha256Hex,
  }),
  attachments: Schema.Array(HistoryArchiveAttachmentEntry),
});
export type HistoryArchiveManifest = typeof HistoryArchiveManifest.Type;

const HistoryRestoreJournalFile = Schema.Struct({
  attachmentId: NonEmptyString,
  relativePath: NonEmptyString,
  stagedName: NonEmptyString,
  sizeBytes: NonNegativeInt,
  sha256: Sha256Hex,
});
export type HistoryRestoreJournalFile = typeof HistoryRestoreJournalFile.Type;

const HistoryRestoreJournal = Schema.Struct({
  format: Schema.Literal(HISTORY_JOURNAL_FORMAT),
  formatVersion: Schema.Literal(HISTORY_ARCHIVE_FORMAT_VERSION),
  operationId: NonEmptyString,
  threadId: ThreadId,
  createdEventId: NonEmptyString,
  stagedDirName: NonEmptyString,
  files: Schema.Array(HistoryRestoreJournalFile),
});
export type HistoryRestoreJournal = typeof HistoryRestoreJournal.Type;

const STRICT_DECODE_OPTIONS = { onExcessProperty: "error" } as const;
const decodeManifestSync = Schema.decodeUnknownSync(HistoryArchiveManifest);
const decodeThreadSync = Schema.decodeUnknownSync(HistoryArchiveThread);
const decodeJournalSync = Schema.decodeUnknownSync(HistoryRestoreJournal);

export function parseStrictHistoryManifest(
  rawJson: string,
):
  | { readonly ok: true; readonly value: HistoryArchiveManifest }
  | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, reason: "Archive manifest.json is not valid JSON." };
  }
  try {
    return { ok: true, value: decodeManifestSync(parsed, STRICT_DECODE_OPTIONS) };
  } catch (cause) {
    return {
      ok: false,
      reason: `Archive manifest failed validation: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

export function parseStrictHistoryThread(
  rawJson: string,
):
  | { readonly ok: true; readonly value: HistoryArchiveThread }
  | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, reason: "Archive thread.json is not valid JSON." };
  }
  try {
    return { ok: true, value: decodeThreadSync(parsed, STRICT_DECODE_OPTIONS) };
  } catch (cause) {
    return {
      ok: false,
      reason: `Archive thread payload failed validation: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

export function parseStrictRestoreJournal(
  rawJson: string,
):
  | { readonly ok: true; readonly value: HistoryRestoreJournal }
  | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, reason: "Restore journal is not valid JSON." };
  }
  try {
    return { ok: true, value: decodeJournalSync(parsed, STRICT_DECODE_OPTIONS) };
  } catch (cause) {
    return {
      ok: false,
      reason: `Restore journal failed validation: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

export function matchHistorySchemaProfile(
  recorded: ReadonlyArray<{ readonly migration_id: number; readonly name: string }>,
): HistorySchemaProfile | null {
  for (const profile of ["0.1.10-lazurio.7", "0.1.14-lazurio.1"] as const) {
    const expected = HISTORY_SCHEMA_PROFILES[profile];
    if (recorded.length !== expected.length) continue;
    let exact = true;
    for (let i = 0; i < expected.length; i++) {
      const row = recorded[i];
      const exp = expected[i];
      if (
        row === undefined ||
        exp === undefined ||
        row.migration_id !== exp[0] ||
        row.name !== exp[1]
      ) {
        exact = false;
        break;
      }
    }
    if (exact) return profile;
  }
  return null;
}

export function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

export function normalizeWorkspacePathForMatch(workspaceRoot: string): string {
  const resolved = NodePath.resolve(workspaceRoot);
  try {
    return NodeFS.realpathSync(resolved);
  } catch {
    return resolved;
  }
}
