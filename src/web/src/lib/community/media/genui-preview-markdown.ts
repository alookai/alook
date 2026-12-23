import type { Plugin } from "unified"
import type { Root } from "mdast"
import { replaceGenUiMarkers, selectGenUiPreviews as select } from "@alook/shared/genui-preview"
import type { Attachment, FileAttachment } from "../models/message"

type Options = { text: string; attachments?: readonly Attachment[] }
const files = (attachments?: readonly Attachment[]): FileAttachment[] =>
  (attachments ?? []).filter((file): file is FileAttachment => file.kind === "file")

export function selectGenUiPreviews(text: string, attachments?: readonly Attachment[]): Map<string, FileAttachment> {
  return select(text, files(attachments))
}

export const genUiPreviewPlugin: Plugin<[Options], Root> = (options) => (tree) => {
  replaceGenUiMarkers(tree, { text: options.text, attachments: files(options.attachments) })
}
