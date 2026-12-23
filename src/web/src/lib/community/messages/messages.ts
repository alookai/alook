import {
  buildSinceResponse,
  groupAttachmentsWithUrls,
  parseCommunityMessageWindow,
  parsePositiveSeqParam,
  type CommunityMessageAttachment,
  type GroupableAttachmentRow,
} from "@alook/shared/community-resources"
import { attachmentThumbnailUrl, attachmentUrl } from "../storage"

export { buildSinceResponse, parseCommunityMessageWindow, parsePositiveSeqParam }

export function groupAttachments(
  attachments: GroupableAttachmentRow[],
): Record<string, CommunityMessageAttachment[]> {
  return groupAttachmentsWithUrls(attachments, attachmentUrl, attachmentThumbnailUrl)
}
