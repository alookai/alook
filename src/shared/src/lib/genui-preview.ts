import type { Root } from "mdast"
import {
  replaceAttachmentPreviewMarkers,
  selectAttachmentPreviewMarkers,
  type HtmlPreviewAttachment,
} from "./html-preview"

export const MAX_GENUI_BYTES = 256 * 1024
export const GENUI_PREVIEW_MARKER = "[alook-ui]"

const GENUI_EXT_RE = /\.(?:jsx|ui|genui)$/i
const GENUI_ALLOWED_MIMES = new Set([
  "",
  "text/plain",
  "text/jsx",
  "text/javascript",
  "application/javascript",
  "application/octet-stream",
  "binary/octet-stream",
])

export function isGenUiFile(name: string, contentType?: string | null): boolean {
  const type = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  return GENUI_EXT_RE.test(name) && GENUI_ALLOWED_MIMES.has(type)
}

export type GenUiPreviewAttachment = HtmlPreviewAttachment

interface GenUiPreviewNode {
  type: "genuiPreview"
  data: { hName: "genuipreview"; hProperties: { dataAttachmentId: string } }
}

declare module "mdast" {
  interface RootContentMap { genuiPreview: GenUiPreviewNode }
}

const GENUI_MARKER_CONFIG = {
  label: "alook-ui",
  maxBytes: MAX_GENUI_BYTES,
  isMatch: isGenUiFile,
  createNode: (dataAttachmentId: string): GenUiPreviewNode => ({
    type: "genuiPreview",
    data: { hName: "genuipreview", hProperties: { dataAttachmentId } },
  }),
}

export function replaceGenUiMarkers<T extends GenUiPreviewAttachment>(
  tree: Root,
  opts: { text: string; attachments?: readonly T[] },
): Map<string, T> {
  return replaceAttachmentPreviewMarkers(tree, { ...opts, ...GENUI_MARKER_CONFIG })
}

export function selectGenUiPreviews<T extends GenUiPreviewAttachment>(
  text: string,
  attachments?: readonly T[],
): Map<string, T> {
  return selectAttachmentPreviewMarkers({ text, attachments, ...GENUI_MARKER_CONFIG })
}
