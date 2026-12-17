import {
  ALLOWED_ICON_MIME_TYPES,
  createLogger,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_SERVER_ICON_SIZE_BYTES,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
} from "@alook/shared"
import { serverIconUrl } from "./list-channels"
import { buildServerIconKey } from "./media-cleanup"
import { withR2Retry } from "./r2-retry"

const log = createLogger({ service: "api-server-icon-upload" })

export class ApiUploadTooLargeError extends Error {}

interface ApiReadUploadFormDataResult {
  formData: FormData
  rawBytes: number
}

export type ApiServerIconUploadResult =
  | {
      ok: true
      id: string
      key: string
      url: string
      filename: string
      contentType: string
      size: number
    }
  | { ok: false; status: 400 | 413; error: string }

function isFileLike(value: ReturnType<FormData["get"]>): value is File {
  return (
    value !== null
    && typeof value !== "string"
    && typeof value.name === "string"
    && typeof value.type === "string"
    && typeof value.size === "number"
    && typeof value.arrayBuffer === "function"
  )
}

export async function readMultipartFileUpload(
  request: Request,
  options: {
    allowedFields: ReadonlySet<string>
    maxBytes?: number
    parseErrorMessage: string
    onParseError?: (error: unknown) => void
  },
): Promise<
  | { ok: true; formData: FormData; file: File; thumbnail?: File }
  | { ok: false; status: 400 | 413; error: string }
> {
  let formData: FormData
  let rawBytes = 0
  try {
    const parsed = await readUploadFormDataWithMeta(request, options.maxBytes)
    formData = parsed.formData
    rawBytes = parsed.rawBytes
  } catch (error) {
    if (error instanceof ApiUploadTooLargeError) {
      return { ok: false, status: 413, error: "upload request too large" }
    }
    options.onParseError?.(error)
    return { ok: false, status: 400, error: options.parseErrorMessage }
  }

  const seenFields = new Set<string>()
  for (const key of formData.keys()) {
    if (!options.allowedFields.has(key) || seenFields.has(key)) {
      return { ok: false, status: 400, error: "unexpected or repeated upload field" }
    }
    seenFields.add(key)
  }

  const file = formData.get("file")
  if (!isFileLike(file)) return { ok: false, status: 400, error: "no file provided" }

  const thumbnailEntry = formData.get("thumbnail")
  if (thumbnailEntry !== null && !isFileLike(thumbnailEntry)) {
    return { ok: false, status: 400, error: "invalid thumbnail" }
  }
  const thumbnail = isFileLike(thumbnailEntry) ? thumbnailEntry : undefined
  const payloadBytes = file.size + (thumbnail?.size ?? 0)
  if (rawBytes > payloadBytes + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES) {
    return { ok: false, status: 400, error: "multipart overhead too large" }
  }

  return { ok: true, formData, file, ...(thumbnail ? { thumbnail } : {}) }
}

function mimeAllowed(contentType: string, allowed: readonly string[]): boolean {
  if (!contentType) return false
  return allowed.some((entry) =>
    entry.endsWith("/") ? contentType.startsWith(entry) : contentType === entry,
  )
}

async function readUploadFormDataWithMeta(
  request: Request,
  maxBytesOverride?: number,
): Promise<ApiReadUploadFormDataResult> {
  const maxBytes =
    maxBytesOverride
    ?? (MAX_ATTACHMENT_SIZE_BYTES
      + MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES
      + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES)
  const declaredLength = Number(request.headers.get("content-length"))
  if (declaredLength > maxBytes) throw new ApiUploadTooLargeError()
  let bytes = 0
  let exceeded = false
  const body = request.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength
        if (bytes > maxBytes) {
          exceeded = true
          throw new ApiUploadTooLargeError()
        }
        controller.enqueue(chunk)
      },
    }),
  )
  try {
    const formData = await new Response(body, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData()
    const rawBytes =
      bytes > 0
        ? bytes
        : Number.isFinite(declaredLength) && declaredLength > 0
          ? declaredLength
          : 0
    return { formData, rawBytes }
  } catch (error) {
    if (exceeded) throw new ApiUploadTooLargeError()
    throw error
  }
}

const ALLOWED_COMMUNITY_IMAGE_FIELDS = new Set(["file", "thumbnail", "width", "height"])

function sniffIconImageMime(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | null {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png"
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }
  if (
    bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return "image/gif"
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp"
  }
  return null
}

export async function uploadCommunityImageFile(
  req: Request,
  bucket: Pick<R2Bucket, "put">,
  input: {
    id: string
    key: string
    url: string
    label: "icon" | "avatar"
  },
): Promise<ApiServerIconUploadResult> {
  const uploaded = await readMultipartFileUpload(req, {
    allowedFields: ALLOWED_COMMUNITY_IMAGE_FIELDS,
    parseErrorMessage: "could not read uploaded file — try saving it locally and uploading again",
    onParseError: (error) => {
      log.warn("server_icon_multipart_parse_failed", {
        contentType: req.headers.get("content-type"),
        contentLength: req.headers.get("content-length"),
        cause: error instanceof Error ? error.message : String(error),
      })
    },
  })
  if (!uploaded.ok) return uploaded
  const { file } = uploaded

  if (file.size > MAX_SERVER_ICON_SIZE_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `${input.label} too large (max ${Math.floor(MAX_SERVER_ICON_SIZE_BYTES / 1024 / 1024)}MB)`,
    }
  }
  if (!mimeAllowed(file.type, ALLOWED_ICON_MIME_TYPES as readonly string[])) {
    return { ok: false, status: 400, error: `${input.label} must be png / jpeg / webp / gif` }
  }

  const bytes = new Uint8Array(await file.arrayBuffer())
  const sniffedMime = sniffIconImageMime(bytes)
  if (!sniffedMime) {
    return { ok: false, status: 400, error: `${input.label} must be png / jpeg / webp / gif` }
  }

  await withR2Retry(
    () =>
      bucket.put(input.key, bytes, {
        httpMetadata: { contentType: sniffedMime },
      }),
    { op: "put" },
  )

  return {
    ok: true,
    id: input.id,
    key: input.key,
    url: input.url,
    filename: file.name,
    contentType: sniffedMime,
    size: file.size,
  }
}

export async function handleServerIconUpload(
  req: Request,
  bucket: Pick<R2Bucket, "put">,
  serverId: string,
): Promise<ApiServerIconUploadResult> {
  const fileId = crypto.randomUUID()
  const key = buildServerIconKey(serverId, fileId)
  return uploadCommunityImageFile(req, bucket, {
    id: fileId,
    key,
    url: serverIconUrl({ id: serverId, icon: key }) ?? "",
    label: "icon",
  })
}
