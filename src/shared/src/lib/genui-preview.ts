import type { Root } from "mdast"
import {
  replaceAttachmentPreviewMarkers,
  selectAttachmentPreviewMarkers,
  type HtmlPreviewAttachment,
} from "./html-preview"
import { GENUI_PREVIEW_MARKER, isGenUiFile, MAX_GENUI_BYTES } from "./html-preview-rules"

export { GENUI_PREVIEW_MARKER, isGenUiFile, MAX_GENUI_BYTES }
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

export function replaceGenUiMarkers<T extends GenUiPreviewAttachment>(tree: Root, opts: { text: string; attachments?: readonly T[] }): Map<string, T> {
  return replaceAttachmentPreviewMarkers(tree, { ...opts, ...GENUI_MARKER_CONFIG })
}

export function selectGenUiPreviews<T extends GenUiPreviewAttachment>(text: string, attachments?: readonly T[]): Map<string, T> {
  return selectAttachmentPreviewMarkers({ text, attachments, ...GENUI_MARKER_CONFIG })
}
