import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { addProject, buddyModel, layerBuddyServer } from "./buddySurface.testkit.ts";
import { resolveBuddyThread } from "./buddySurfaceThread.ts";
import * as ControlPlane from "./controlPlane.ts";
import * as ThreadLifecycle from "./threadLifecycle.ts";

const BUDDY_PROJECT_ID = ProjectId.make("project:buddy");
const BUDDY_THREAD_ID = ThreadId.make(`lazurio-buddy:${BUDDY_PROJECT_ID}`);

/** While set, the rename that commits a record fails, as a full disk or a lost mount would. */
const failRecordWrites = { on: false };
/** While set, the rename that commits a record waits: `reached` opens, then it waits for `release`. */
const holdRecordWrite: {
  gate: { reached: Deferred.Deferred<void>; release: Deferred.Deferred<void> } | null;
} = { gate: null };
const fileSystemFailingRecords = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fileSystem) =>
    FileSystem.FileSystem.of({
      ...fileSystem,
      rename: (from, to) => {
        if (!to.endsWith(".json")) return fileSystem.rename(from, to);
        if (failRecordWrites.on)
          return fileSystem.rename(from, `${to}.missing-directory/record.json`);
        const gate = holdRecordWrite.gate;
        return gate === null
          ? fileSystem.rename(from, to)
          : Deferred.succeed(gate.reached, undefined).pipe(
              Effect.andThen(Deferred.await(gate.release)),
              Effect.andThen(fileSystem.rename(from, to)),
            );
      },
    }),
  ),
);

const withControlPlane = <A, E, R>(test: () => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    failRecordWrites.on = false;
    holdRecordWrite.gate = null;
    const baseConfig = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const folder = path.join(baseConfig.baseDir, "Lazurio");
    const buddyFolder = path.join(baseConfig.baseDir, "Buddy");
    const sharedConfig = {
      ...baseConfig,
      lazurioFolder: folder,
      lazurioBuddyFolder: buddyFolder,
    };
    yield* addProject(BUDDY_PROJECT_ID, buddyFolder);
    yield* resolveBuddyThread().pipe(
      Effect.provideService(ServerConfig.ServerConfig, sharedConfig),
      Effect.provide(ServerSettings.layerTest({ defaultModelSelection: buddyModel })),
    );
    const events = yield* Queue.unbounded<ThreadLifecycle.ThreadLifecycleEvent>();
    const lifecycle = Layer.succeed(
      ThreadLifecycle.ThreadLifecycle,
      ThreadLifecycle.ThreadLifecycle.of({
        ready: Effect.void,
        events: Stream.fromQueue(events),
        liveThread: () => Effect.succeedNone,
        liveThreads: Effect.succeed([]),
      }),
    );
    return yield* test().pipe(
      Effect.provide(
        ControlPlane.layer.pipe(
          Layer.provide(lifecycle),
          Layer.provide(fileSystemFailingRecords),
          Layer.provide(Layer.succeed(ServerConfig.ServerConfig, sharedConfig)),
        ),
      ),
    );
  }).pipe(Effect.provide(layerBuddyServer), Effect.scoped);

const pageOf = Effect.fn("test.controlPlane.pageOf")(function* (attachmentId: string) {
  const config = yield* ServerConfig.ServerConfig;
  return yield* (yield* FileSystem.FileSystem).readFileString(
    `${config.attachmentsDir}/${attachmentId}.html`,
  );
});

describe("Control Plane", () => {
  it.effect("a second publish becomes the thread's page and reaches a follower", () =>
    withControlPlane(() =>
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlane.ControlPlane;
        const first = yield* controlPlane.publish({
          threadId: BUDDY_THREAD_ID,
          html: "<!doctype html><p>first</p>",
          title: "Control Plane",
        });
        const subscribed = yield* Deferred.make<void>();
        const follower = yield* controlPlane.follow(BUDDY_THREAD_ID).pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );
        // The follower got the page as it is now, so it is subscribed to what comes next.
        yield* Deferred.await(subscribed);
        const second = yield* controlPlane.publish({
          threadId: BUDDY_THREAD_ID,
          html: "<!doctype html><p>second</p>",
          title: "Control Plane",
        });

        assert.isTrue(second.attachmentId.endsWith("-html"));
        assert.notStrictEqual(second.revision, first.revision);
        assert.include(yield* pageOf(second.attachmentId), "<p>second</p>");
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), second);
        assert.deepStrictEqual(
          (yield* Fiber.join(follower)).map((snapshot) => snapshot.revision),
          [first.revision, second.revision],
        );
      }),
    ),
  );

  it.effect("a revision's URL keeps its own page: A, B, A again, then C", () =>
    withControlPlane(() =>
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlane.ControlPlane;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const publish = (body: string) =>
          controlPlane.publish({
            threadId: BUDDY_THREAD_ID,
            html: `<!doctype html><p>${body}</p>`,
            title: "Control Plane",
          });
        const exists = (id: string) => fileSystem.exists(`${config.attachmentsDir}/${id}.html`);
        const a = yield* publish("A");
        const b = yield* publish("B");
        // A client that read A before B was published still gets A at A's URL.
        assert.notStrictEqual(b.attachmentId, a.attachmentId);
        assert.include(yield* pageOf(a.attachmentId), "<p>A</p>");
        const again = yield* publish("A");
        assert.strictEqual(again.attachmentId, a.attachmentId);
        assert.include(yield* pageOf(again.attachmentId), "<p>A</p>");
        assert.isTrue(yield* exists(b.attachmentId));
        const c = yield* publish("C");
        // The record names C and, for a client still loading it, A; B is two revisions back.
        assert.isTrue(yield* exists(c.attachmentId));
        assert.isTrue(yield* exists(a.attachmentId));
        assert.isFalse(yield* exists(b.attachmentId));
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), c);
      }),
    ),
  );

  it.effect("a failed record write leaves the published page and its record as they were", () =>
    withControlPlane(() =>
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlane.ControlPlane;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const first = yield* controlPlane.publish({
          threadId: BUDDY_THREAD_ID,
          html: "<!doctype html><p>first</p>",
          title: "Control Plane",
        });
        failRecordWrites.on = true;
        const failed = yield* controlPlane
          .publish({
            threadId: BUDDY_THREAD_ID,
            html: "<!doctype html><p>second</p>",
            title: "Control Plane",
          })
          .pipe(Effect.flip);
        failRecordWrites.on = false;
        assert.strictEqual(failed.reason, "store-failed");
        // A reader, then or later, gets the old pair; the new page did not stay behind.
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), first);
        assert.include(yield* pageOf(first.attachmentId), "<p>first</p>");
        const pages = (yield* fileSystem.readDirectory(config.attachmentsDir)).filter((name) =>
          name.endsWith("-html.html"),
        );
        assert.deepStrictEqual(pages, [`${first.attachmentId}.html`]);
      }),
    ),
  );

  it.effect("a reader during a publish gets the old page and record", () =>
    withControlPlane(() =>
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlane.ControlPlane;
        const first = yield* controlPlane.publish({
          threadId: BUDDY_THREAD_ID,
          html: "<!doctype html><p>first</p>",
          title: "Control Plane",
        });
        const gate = {
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        holdRecordWrite.gate = gate;
        const publishing = yield* controlPlane
          .publish({
            threadId: BUDDY_THREAD_ID,
            html: "<!doctype html><p>second</p>",
            title: "Control Plane",
          })
          .pipe(Effect.forkScoped);
        // The new page is written and its record not yet: a read now still gets the old pair.
        yield* Deferred.await(gate.reached);
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), first);
        assert.include(yield* pageOf(first.attachmentId), "<p>first</p>");
        yield* Deferred.succeed(gate.release, undefined);
        const second = yield* Fiber.join(publishing);
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), second);
      }),
    ),
  );

  it.effect("a form revision replaces the page, carries its digests and is checked", () =>
    withControlPlane(() =>
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlane.ControlPlane;
        const page = yield* controlPlane.publish({
          threadId: BUDDY_THREAD_ID,
          html: "<!doctype html><p>page</p>",
          title: "Control Plane",
        });
        const form = {
          schema: 1,
          title: "Ranní přehled",
          revision: "r1",
          sections: [
            {
              id: "ceka",
              title: "Čeká na vás",
              items: [
                {
                  id: "2026-11-28-a1",
                  kind: "decision",
                  title: "Nejdřív oprava?",
                  options: [
                    { id: "ano", label: "Ano", sentence: "Ano, nejdřív oprava." },
                    { id: "ne", label: "Ne" },
                  ],
                },
              ],
            },
          ],
        } as const;
        const published = yield* controlPlane.publishForm({ threadId: BUDDY_THREAD_ID, form });
        assert.isTrue(published.attachmentId.endsWith("-form"));
        assert.strictEqual(published.title, "Ranní přehled");
        assert.notStrictEqual(published.revision, page.revision);
        const item = (
          published.form as { sections: Array<{ items: Array<{ contentDigest: string }> }> }
        ).sections[0]!.items[0]!;
        assert.match(item.contentDigest, /^[0-9a-f]{64}$/);
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), published);

        const refused = yield* controlPlane
          .publishForm({
            threadId: BUDDY_THREAD_ID,
            form: { ...form, sections: [form.sections[0], form.sections[0]] },
          })
          .pipe(Effect.flip);
        assert.strictEqual(refused.reason, "invalid-page");
        assert.include(refused.detail, 'the id "ceka" is used twice');
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), published);

        const notBuddys = yield* controlPlane
          .publishForm({ threadId: ThreadId.make("thread-other"), form })
          .pipe(Effect.flip);
        assert.strictEqual(notBuddys.reason, "not-buddys-thread");

        // The page stays for a client still loading it, and goes with the next form revision.
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const pageFile = `${config.attachmentsDir}/${page.attachmentId}.html`;
        assert.isTrue(yield* fileSystem.exists(pageFile));
        // Over a published form, a publish names the revision it replaces.
        const unnamed = yield* controlPlane
          .publishForm({ threadId: BUDDY_THREAD_ID, form: { ...form, revision: "r2" } })
          .pipe(Effect.flip);
        assert.strictEqual(unnamed.reason, "stale-revision");
        assert.include(unnamed.detail, `revision ${published.revision}: pass it as baseRevision`);
        assert.isTrue(yield* fileSystem.exists(pageFile));
        yield* controlPlane.publishForm({
          threadId: BUDDY_THREAD_ID,
          baseRevision: published.revision,
          form: { ...form, revision: "r2" },
        });
        assert.isFalse(yield* fileSystem.exists(pageFile));

        // One item changes by id, without the whole form: replaced where it stands, the rest kept.
        const before = (yield* controlPlane.read(BUDDY_THREAD_ID))!;
        const kept = (
          before.form as { sections: Array<{ items: Array<{ contentDigest: string }> }> }
        ).sections[0]!.items[0]!.contentDigest;
        const updated = yield* controlPlane.updateForm({
          threadId: BUDDY_THREAD_ID,
          baseRevision: before.revision,
          changes: {
            set: [
              {
                section: "pozdeji",
                sectionTitle: "Později",
                item: { id: "b1", kind: "info", title: "Nová položka", detail: "x".repeat(8192) },
              },
              { item: { ...form.sections[0].items[0], state: "done" } },
            ],
          },
        });
        const sections = (
          updated.form as {
            sections: Array<{
              id: string;
              items: Array<{ id: string; state?: string; contentDigest: string }>;
            }>;
          }
        ).sections;
        assert.deepStrictEqual(
          sections.map((section) => [section.id, section.items.map((item) => item.id)]),
          [
            ["ceka", ["2026-11-28-a1"]],
            ["pozdeji", ["b1"]],
          ],
        );
        // The state is not content: the person's drafts on the item stay.
        assert.strictEqual(sections[0]!.items[0]!.state, "done");
        assert.strictEqual(sections[0]!.items[0]!.contentDigest, kept);
        assert.notStrictEqual(updated.revision, before.revision);

        const removed = yield* controlPlane.updateForm({
          threadId: BUDDY_THREAD_ID,
          baseRevision: updated.revision,
          changes: { remove: ["b1"] },
        });
        assert.deepStrictEqual(
          (removed.form as { sections: Array<{ id: string }> }).sections.map(
            (section) => section.id,
          ),
          ["ceka"],
        );
        // A change the form would refuse leaves the form as it was, with every problem named.
        const wrong = yield* controlPlane
          .updateForm({
            threadId: BUDDY_THREAD_ID,
            baseRevision: removed.revision,
            changes: {
              remove: ["nic"],
              set: [{ item: { id: "c1", kind: "info", title: "Bez sekce" } }],
            },
          })
          .pipe(Effect.flip);
        assert.include(wrong.detail, 'remove: "nic" is no item');
        assert.include(wrong.detail, 'set "c1": a new item needs section');
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), removed);

        // A write made against an older revision is refused under the permit, in both orders:
        // a stale update after a publish, and a stale publish after an update.
        const republished = yield* controlPlane.publishForm({
          threadId: BUDDY_THREAD_ID,
          baseRevision: removed.revision,
          form: { ...form, revision: "r3" },
        });
        const staleUpdate = yield* controlPlane
          .updateForm({
            threadId: BUDDY_THREAD_ID,
            baseRevision: removed.revision,
            changes: { remove: ["2026-11-28-a1"] },
          })
          .pipe(Effect.flip);
        assert.strictEqual(staleUpdate.reason, "stale-revision");
        const done = yield* controlPlane.updateForm({
          threadId: BUDDY_THREAD_ID,
          baseRevision: republished.revision,
          changes: { set: [{ item: { ...form.sections[0].items[0], state: "done" } }] },
        });
        const stalePublish = yield* controlPlane
          .publishForm({
            threadId: BUDDY_THREAD_ID,
            baseRevision: republished.revision,
            form: { ...form, revision: "r4" },
          })
          .pipe(Effect.flip);
        assert.strictEqual(stalePublish.reason, "stale-revision");
        assert.include(stalePublish.detail, `at revision ${done.revision}`);
        assert.deepStrictEqual(yield* controlPlane.read(BUDDY_THREAD_ID), done);
      }),
    ),
  );

  it.effect("changes items by id only on a form that is there", () =>
    withControlPlane(() =>
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlane.ControlPlane;
        const none = yield* controlPlane
          .updateForm({ threadId: BUDDY_THREAD_ID, baseRevision: "r0", changes: { remove: ["a"] } })
          .pipe(Effect.flip);
        assert.include(none.detail, "at revision none");
      }),
    ),
  );

  it.effect("only Buddy's thread has one", () =>
    withControlPlane(() =>
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlane.ControlPlane;
        const other = ThreadId.make("thread-other");
        const refused = yield* controlPlane
          .publish({ threadId: other, html: "<p>x</p>", title: "x" })
          .pipe(Effect.flip);
        assert.strictEqual(refused.reason, "not-buddys-thread");
        assert.isNull(yield* controlPlane.read(other));
      }),
    ),
  );

  it.effect("a forgotten thread's page and record go", () =>
    withControlPlane(() =>
      Effect.gen(function* () {
        const controlPlane = yield* ControlPlane.ControlPlane;
        const published = yield* controlPlane.publish({
          threadId: BUDDY_THREAD_ID,
          html: "<p>x</p>",
          title: "x",
        });
        yield* controlPlane.forget(BUDDY_THREAD_ID);
        const config = yield* ServerConfig.ServerConfig;
        assert.isFalse(
          yield* (yield* FileSystem.FileSystem).exists(
            `${config.attachmentsDir}/${published.attachmentId}.html`,
          ),
        );
        assert.isNull(yield* controlPlane.read(BUDDY_THREAD_ID));
      }),
    ),
  );
});
