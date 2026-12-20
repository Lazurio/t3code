# Threads from older T3 Code versions

> V1 and V2 here refer to upstream database formats. For **Lazurio Chat (Alpha)**, see [recovery limits](../operations/lazurio-fork-release.md#rollback). Neither a backup nor selective recovery of one thread verifies a return from another distribution.

On your first V2 launch, T3 Code automatically copies your V1 database (`state.sqlite`) to `statev2.sqlite` in the same data directory and migrates it. V1 and V2 stay independent afterward (changes in one do not sync to the other), while settings, attachments, and workspace files remain shared.

## What migrates

- **Included**: Thread metadata (title, project, provider/model, modes, branch/worktree, archive/settle/snooze/pin state, linked PR), user/assistant messages, timestamps, and supported attachments. On desktop, first launch also copies V1 stashed prompts, drafts, layout, and theme (browser cookies/caches do not carry over).
- **Not included**: Live provider sessions, old run records, checkpoints/diffs, tool activity, approvals, and proposed plan history.

## Continuing a migrated thread

Sending your first message starts a fresh provider session using the [portable handoff budget](./portable-handoffs.md). Omitted text remains saved in the thread and readable by the agent, though for long or critical threads it's worth restating key constraints—or starting a fresh thread with a short summary.

## Keeping a recovery copy

Before a major server update, stop the server and back up your `userdata` directory (`~/.t3/userdata` by default, or `<base-dir>/userdata`).

### Selective offline thread recovery (Lazurio Chat)

For V2 databases (`statev2.sqlite`) on matching release profiles (`0.1.10-lazurio.7` with 96 migrations, or `0.1.14-lazurio.1` with 130 migrations), Lazurio Chat provides an offline single-thread recovery workflow (`t3 lazurio history`) that restores one completed standalone thread into an already-existing matching project on the same version without copying sign-ins, pairing/devices, peer links, webhooks, schedules, workflows, secrets, settings, or overwriting newer work:

```sh
# 1. Stop the source and destination servers first (required; enforced by exclusive ownership lock).
# 2. Export one completed standalone thread from the backup or source T3 home:
t3 lazurio history export --base-dir /path/to/source-home --thread <thread-id> --out /path/to/thread-archive

# 3. Verify compatibility, project match, checksums, and global ID collisions without writing:
t3 lazurio history restore --base-dir /path/to/dest-home --from /path/to/thread-archive --dry-run

# 4. Commit the verified archive atomically into destination statev2.sqlite and attachments/:
t3 lazurio history restore --base-dir /path/to/dest-home --from /path/to/thread-archive

# 5. If restore was interrupted mid-operation, reconcile or roll back before restarting the server:
t3 lazurio history recover --base-dir /path/to/dest-home
```

Scope and limits of selective offline recovery:

- **What restores**: The exact `threadId`, existing project link (`project_id` and canonical `workspace_root` must already exist on the destination), timeline message order (including identical timestamps), full message text (including deduplicated `textOmitted` items), and verified user and assistant attachments (`image` and `file`, checked by SHA-256). Destination permissions (`runtimeMode`), default model selection, project scripts, sign-ins, schedules, and newer threads are preserved untouched.
- **Refused without writes**: Running servers, pending crash journals, cross-version restores (`0.1.10-lazurio.7` vs. `0.1.14-lazurio.1`), unsupported schema histories, corrupt/tampered/unknown-key archives, missing or mismatched projects, deleted/active/streaming/forked/subagent/side-chat/linked/delegated/workflow/scheduled/clean-context threads, unsupported or pending attachments, and any global ID or target attachment file collision.
- **Continuation limits**: Restored threads land as portable `v1_import` history with `activeProviderThreadId: null` and zero auto-replayed runs. When you send the next message after restarting the server, T3 starts a fresh provider session using the [portable handoff budget](./portable-handoffs.md); attachments remain stored and visible in Chat but are not auto-sent to the provider, and native provider CLI sessions are not transferred.

### Inspecting a V1 (`state.sqlite`) backup read-only

If a legacy V1 migrated transcript is missing, inspect your backup read-only without pointing a server at it:

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

```sql
-- List legacy threads
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;

-- Print one transcript
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```
