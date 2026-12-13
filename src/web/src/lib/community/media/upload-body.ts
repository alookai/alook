import {
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
} from "@alook/shared"

export class UploadTooLargeError extends Error {}

export type ReadUploadFormDataResult = {
  formData: FormData
  rawBytes: number
}

export async function readUploadFormDataWithMeta(request: Request): Promise<ReadUploadFormDataResult> {
  const maxBytes = MAX_ATTACHMENT_SIZE_BYTES + MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES
  const declaredLength = Number(request.headers.get("content-length"))
  if (declaredLength > maxBytes) throw new UploadTooLargeError()
  let bytes = 0
  let exceeded = false
  const body = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > maxBytes) {
        exceeded = true
        throw new UploadTooLargeError()
      }
      controller.enqueue(chunk)
    },
  }))
  try {
    const formData = await new Response(body, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData()
    const rawBytes = bytes > 0 ? bytes : (Number.isFinite(declaredLength) && declaredLength > 0 ? declaredLength : 0)
    return { formData, rawBytes }
  } catch (error) {
    if (exceeded) throw new UploadTooLargeError()
    throw error
  }
}

export async function readUploadFormData(request: Request): Promise<FormData> {
  const { formData } = await readUploadFormDataWithMeta(request)
  return formData
}
