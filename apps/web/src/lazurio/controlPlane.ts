/**
 * Lazurio overlay (plan LZD-0051, C2, C7): the Control Plane in the right panel, as upstream's own
 * file surface of an attachment: an HTML page (`htmlRender`), or a form the app draws itself. Each
 * revision is its own attachment; a new one replaces the tab in place, without opening the panel.
 */
import type { ThreadRightPanelState } from "~/rightPanelStore";
import type { ChatFileAttachment } from "~/types";

export const CONTROL_PLANE_ROUTE = "/api/lazurio/control-plane";
export const CONTROL_PLANE_NAME = "Control Plane";

/** A Control Plane revision's panel surface: upstream's attachment surface id. */
const controlPlaneSurfaceId = (attachmentId: string) => `attachment:${attachmentId}` as const;

export interface ControlPlaneSnapshot {
  readonly threadId: string;
  readonly attachmentId: string;
  readonly title: string;
  readonly revision: string;
  /** A form revision (C7): the description as the server checked it, drawn by the app. */
  readonly form?: unknown;
  /** The Environment's language, which the form speaks whatever the browser's is. */
  readonly lang?: "cs" | "en";
  /** When Buddy's window received this revision (`Date.now()`), set on receipt. */
  readonly receivedAt?: number;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** A server-sent snapshot, or null for anything else. */
export function parseControlPlaneSnapshot(data: unknown): ControlPlaneSnapshot | null {
  if (typeof data !== "object" || data === null) return null;
  const { threadId, attachmentId, title, revision, form, lang } = data as Record<string, unknown>;
  if (!isText(threadId) || !isText(attachmentId) || !isText(title) || !isText(revision))
    return null;
  // A form revision's id ends in `-form` and it has no page; a page's ends in `-html`, which the
  // asset route serves as a sandboxed document.
  if (attachmentId.endsWith(FORM_SUFFIX))
    return form === undefined
      ? null
      : {
          threadId,
          attachmentId,
          title,
          revision,
          form,
          ...(lang === "cs" || lang === "en" ? { lang } : {}),
        };
  if (!attachmentId.endsWith("-html")) return null;
  return { threadId, attachmentId, title, revision };
}

const FORM_SUFFIX = "-form";
const FORM_MIME_TYPE = "application/vnd.lazurio.control-plane-form+json";

/** The panel draws this attachment as the Control Plane form, not as a file. */
export const isControlPlaneFormAttachment = (attachment: {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
}): boolean =>
  attachment.name === CONTROL_PLANE_NAME &&
  attachment.id.endsWith(FORM_SUFFIX) &&
  attachment.mimeType === FORM_MIME_TYPE;

/** The revision as an attachment that upstream's file surface renders as an agent page. */
export const controlPlaneAttachment = (snapshot: ControlPlaneSnapshot): ChatFileAttachment =>
  snapshot.form === undefined
    ? {
        type: "file",
        id: snapshot.attachmentId,
        name: CONTROL_PLANE_NAME,
        mimeType: "text/html",
        sizeBytes: 0,
        htmlRender: true,
      }
    : {
        type: "file",
        id: snapshot.attachmentId,
        name: CONTROL_PLANE_NAME,
        mimeType: FORM_MIME_TYPE,
        sizeBytes: 0,
      };

type Surface = ThreadRightPanelState["surfaces"][number];

/** The same shape as upstream's attachment surface (rightPanelStore.ts `attachmentSurface`). */
const surfaceOf = (attachment: ChatFileAttachment): Surface => ({
  id: controlPlaneSurfaceId(attachment.id),
  kind: "file",
  relativePath: attachment.name,
  revealLine: null,
  revealRequestId: 0,
  attachment,
});

const isControlPlaneSurface = (surface: Surface): boolean =>
  surface.kind === "file" &&
  surface.attachment !== undefined &&
  surface.attachment.name === CONTROL_PLANE_NAME &&
  (surface.attachment.htmlRender === true || isControlPlaneFormAttachment(surface.attachment));

/** A new revision in the tab the person opened, at its place; the panel is neither opened nor focused. */
export function withControlPlaneRevision(
  state: ThreadRightPanelState,
  attachment: ChatFileAttachment,
): ThreadRightPanelState {
  const at = state.surfaces.findIndex(isControlPlaneSurface);
  if (at < 0) return state;
  const previous = state.surfaces[at]!;
  const next = surfaceOf(attachment);
  if (previous.id === next.id) return state;
  return {
    ...state,
    surfaces: state.surfaces.map((surface, index) => (index === at ? next : surface)),
    activeSurfaceId: state.activeSurfaceId === previous.id ? next.id : state.activeSurfaceId,
  };
}

/** The person opens the Control Plane: its tab, made if it is not there, shown in the panel. */
export function withControlPlaneOpen(
  state: ThreadRightPanelState,
  attachment: ChatFileAttachment,
): ThreadRightPanelState {
  const current = withControlPlaneRevision(state, attachment);
  const existing = current.surfaces.find(isControlPlaneSurface);
  const surface = existing ?? surfaceOf(attachment);
  return {
    ...current,
    isOpen: true,
    activeSurfaceId: surface.id,
    surfaces: existing === undefined ? [...current.surfaces, surface] : current.surfaces,
  };
}
