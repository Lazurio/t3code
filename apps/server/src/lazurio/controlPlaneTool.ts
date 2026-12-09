/**
 * Lazurio overlay (plan LZD-0051, C1): `control_plane_publish`, Buddy's tool for his thread's
 * Control Plane. Registered beside upstream's tools by the overlay's MCP layer, so no upstream
 * toolkit changes and the context budget of `McpHttpServer.layerTools` stays as it is.
 */

import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { HTML_RENDER_MAX_TITLE_LENGTH } from "@t3tools/shared/htmlRender";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ControlPlane from "./controlPlane.ts";
import {
  CONTROL_PLANE_FORM_MAX_ITEMS,
  ControlPlaneForm,
  ControlPlaneItemChange,
  itemDigests,
  type NormalizedForm,
} from "./controlPlaneForm.ts";

const CONTROL_PLANE_TOOL_NAME = "control_plane_publish";
const CONTROL_PLANE_UPDATE_TOOL_NAME = "control_plane_update";

const ItemDigest = Schema.Struct({
  id: Schema.String,
  contentDigest: Schema.String,
  messageDigest: Schema.optional(Schema.String),
});
const Published = Schema.Struct({
  attachmentId: Schema.String,
  revision: Schema.String,
  publishedAt: Schema.String,
  items: Schema.optional(Schema.Array(ItemDigest)).annotate({
    description:
      "Each form item's digests: the `otisk` an answer to an irreversible step carries is its contentDigest, the one an answer to a message carries is its messageDigest.",
  }),
});

const ControlPlanePublishTool = Tool.make(CONTROL_PLANE_TOOL_NAME, {
  description:
    "Replace the Control Plane of Buddy's thread, overwritten in place on every call and shown live. Only Buddy's thread has one. Give either `form`, a description (schema 1) the app draws as a form the user answers in, or `html`, one self-contained HTML page with inline <style> and <script> that cannot answer or send anything. Answers are only the form's. To change a few items of a published form, use control_plane_update instead of publishing it whole again.",
  parameters: Schema.Struct({
    html: Schema.optional(
      Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(ControlPlane.CONTROL_PLANE_MAX_HTML_BYTES),
      ),
    ).annotate({ description: "The whole page, when there is no `form`." }),
    form: Schema.optional(ControlPlaneForm).annotate({
      description:
        "The form's description (schema 1), when there is no `html`; the title is its own.",
    }),
    title: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH),
    ),
    baseRevision: Schema.optional(Schema.String).annotate({
      description:
        "The revision your form replaces: the `revision` the last publish or update returned. Needed once a form is published; the publish is refused if the Control Plane changed since. Leave it out only for the first form.",
    }),
    // Kept only to refuse it: the answer buttons are gone, and an unknown key would pass silently.
    answers: Schema.optional(Schema.Unknown).annotate({
      description: "Not accepted: answers are only in `form`.",
    }),
  }),
  success: Published,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ControlPlane.ControlPlane,
  ],
})
  .annotate(Tool.Title, "Publish Control Plane")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ControlPlaneUpdateTool = Tool.make(CONTROL_PLANE_UPDATE_TOOL_NAME, {
  description:
    'Change items of the Control Plane form in Buddy\'s thread by id, without writing the whole form again: `set` puts whole items in place (an existing id is replaced where it stands, or moved to `section`; a new id goes at the end of `section`, which `sectionTitle` adds when it is new), `remove` takes items out by id. The result is checked like a published form and shown live as a new revision. Mark an answered item done by setting it again with `"state": "done"`. Needs a form published with control_plane_publish first.',
  parameters: Schema.Struct({
    baseRevision: Schema.String.annotate({
      description:
        "The revision these changes are made against: the `revision` the last publish or update returned. The update is refused if the Control Plane changed since.",
    }),
    set: Schema.optional(
      Schema.Array(ControlPlaneItemChange).check(Schema.isMaxLength(CONTROL_PLANE_FORM_MAX_ITEMS)),
    ).annotate({ description: "Whole items to put in place, by id." }),
    remove: Schema.optional(Schema.Array(Schema.String)).annotate({
      description: "Ids of items to take out.",
    }),
    title: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH)),
    ).annotate({ description: "A new title for the form; unchanged when left out." }),
    revision: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    ).annotate({ description: "A new revision label for the form; unchanged when left out." }),
  }),
  success: Published,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ControlPlane.ControlPlane,
  ],
})
  .annotate(Tool.Title, "Update Control Plane items")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ControlPlaneToolkit = Toolkit.make(ControlPlanePublishTool, ControlPlaneUpdateTool);

const publishedOf = (snapshot: ControlPlane.ControlPlaneSnapshot) => ({
  attachmentId: snapshot.attachmentId,
  revision: snapshot.revision,
  publishedAt: snapshot.publishedAt,
  ...(snapshot.form === undefined ? {} : { items: itemDigests(snapshot.form as NormalizedForm) }),
});

/** Why a call is refused before anything is published, or null. */
export const refusalOf = (input: {
  readonly form?: unknown;
  readonly html?: string | undefined;
  readonly answers?: unknown;
}): string | null =>
  input.answers !== undefined
    ? "`answers` is not accepted: answers are only in `form`."
    : (input.form === undefined) === (input.html === undefined)
      ? "Give exactly one of `form` and `html`."
      : null;

const CODE: Record<ControlPlane.ControlPlaneError["reason"], OrchestratorMcpFailure["code"]> = {
  "not-buddys-thread": "capability_denied",
  "invalid-page": "invalid_request",
  "invalid-thread": "invalid_request",
  "store-failed": "orchestration_error",
  "stale-revision": "invalid_request",
};

export const handlersLayer = McpToolAccess.toLayer(ControlPlaneToolkit, {
  control_plane_publish: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        CONTROL_PLANE_TOOL_NAME,
      );
      const controlPlane = yield* ControlPlane.ControlPlane;
      const refusal = refusalOf(input);
      if (refusal !== null)
        return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: refusal });
      const snapshot = yield* (
        input.form !== undefined
          ? controlPlane.publishForm({
              threadId: thread.threadId,
              form: input.form,
              baseRevision: input.baseRevision,
            })
          : controlPlane.publish({
              threadId: thread.threadId,
              html: input.html ?? "",
              title: input.title,
            })
      ).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: CODE[error.reason], message: error.message }),
        ),
      );
      return publishedOf(snapshot);
    }),
  ),
  control_plane_update: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        CONTROL_PLANE_UPDATE_TOOL_NAME,
      );
      if (
        (input.set ?? []).length === 0 &&
        (input.remove ?? []).length === 0 &&
        input.title === undefined &&
        input.revision === undefined
      )
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Give at least one of `set`, `remove`, `title` and `revision`.",
        });
      const controlPlane = yield* ControlPlane.ControlPlane;
      const snapshot = yield* controlPlane
        .updateForm({ threadId: thread.threadId, changes: input, baseRevision: input.baseRevision })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: CODE[error.reason], message: error.message }),
          ),
        );
      return publishedOf(snapshot);
    }),
  ),
});
