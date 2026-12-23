import type { Attachment } from "../models/message"
import { selectGenUiPreviews } from "./genui-preview-markdown"
import { selectHtmlPreviews } from "./html-preview-markdown"

const EMPTY_IDS: ReadonlySet<string> = new Set()

export function selectEmbeddedPreviewIds(
  text: string,
  attachments?: readonly Attachment[],
): ReadonlySet<string> {
  if (!text || !attachments?.length) return EMPTY_IDS
  const html = selectHtmlPreviews(text, attachments)
  const genUi = selectGenUiPreviews(text, attachments)
  if (!html.size && !genUi.size) return EMPTY_IDS
  const ids = new Set<string>()
  for (const id of html.keys()) ids.add(id)
  for (const id of genUi.keys()) ids.add(id)
  return ids
}
