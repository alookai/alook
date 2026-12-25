import { MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES, type BuiltinMemeSlug } from "@alook/shared"
import { ApiError } from "@/lib/errors"
import { isInlineAttachmentContentType } from "./attachment-content-type"
import { resolveAttachmentPresentation } from "./attachment-presentation"

export type UploadTarget = {
  channelId?: string
  dmId?: string
  threadId?: string
}

export type UploadFileArgs = {
  receiptScope?: string
  assertActive?: (() => void) & { signal: AbortSignal }
  assertCommand?: () => void
  target: UploadTarget
  file: File
  builtinMemeSlug?: BuiltinMemeSlug
  thumbnailBlob?: Blob
  width?: number
  height?: number
  displayMode?: "sticker" | null
}

// Uploads create pending attachments; sending reserves their IDs.
// Dimensions come from the upload request and also feed the optimistic view.
export type UploadFileResult = {
  id: string
  filename: string
  contentType: string
  size: number
  hasThumbnail?: boolean
  width?: number
  height?: number
  displayMode?: "sticker" | null
}

export function appendGeneratedThumbnail(
  formData: FormData,
  originalContentType: string,
  thumbnailBlob?: Blob,
  filename?: string,
): boolean {
  const supportsThumbnail =
    isInlineAttachmentContentType(originalContentType)
    || resolveAttachmentPresentation(filename ?? "", originalContentType).category === "video"
  if (!supportsThumbnail || !thumbnailBlob) return false
  if (thumbnailBlob.type !== "image/jpeg") {
    throw new Error("Generated thumbnail must be image/jpeg")
  }
  if (thumbnailBlob.size > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) {
    throw new Error(
      `Generated thumbnail exceeds ${MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES / 1024} KiB`,
    )
  }
  formData.append("thumbnail", thumbnailBlob, "thumbnail.jpg")
  return true
}

export function buildAttachmentUploadFormData({
  file,
  thumbnailBlob,
  width,
  height,
  displayMode,
}: Pick<UploadFileArgs, "file" | "thumbnailBlob" | "width" | "height" | "displayMode">): FormData {
  const formData = new FormData()
  formData.append("file", file)
  appendGeneratedThumbnail(formData, file.type, thumbnailBlob, file.name)
  if (width !== undefined) formData.append("width", String(width))
  if (height !== undefined) formData.append("height", String(height))
  if (displayMode) formData.append("displayMode", displayMode)
  return formData
}

export function isVideoThumbnailRejectError(
  error: unknown,
  file: Pick<File, "name" | "type">,
  thumbnailBlob?: Blob,
): boolean {
  return Boolean(
    thumbnailBlob && resolveAttachmentPresentation(file.name, file.type).category === "video"
    && error instanceof ApiError && error.status === 400 && /thumbnail/i.test(error.message),
  )
}

export async function uploadFormWithVideoThumbFallback<T>(
  input: Pick<UploadFileArgs, "file" | "thumbnailBlob" | "width" | "height" | "displayMode">,
  send: (body: FormData) => Promise<T>,
): Promise<T> {
  try {
    return await send(buildAttachmentUploadFormData(input))
  } catch (error) {
    if (!isVideoThumbnailRejectError(error, input.file, input.thumbnailBlob)) throw error
    return await send(buildAttachmentUploadFormData({ ...input, thumbnailBlob: undefined }))
  }
}

// Pair results with their original input indices; File references may repeat.
// Zip before filtering failures so each result retains its own dimensions.
export function zipUploadResultsWithDimensions(
  results: (UploadFileResult | null)[],
  attachments: { file: File; width?: number; height?: number }[],
): UploadFileResult[] {
  const zipped: (UploadFileResult | null)[] = results.map((r, i) =>
    r ? { ...r, width: attachments[i].width, height: attachments[i].height } : null,
  )
  return zipped.filter((x): x is UploadFileResult => x !== null)
}

