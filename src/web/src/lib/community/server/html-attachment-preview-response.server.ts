import { NextResponse, type NextRequest } from "next/server"
import { contentDisposition } from "@/lib/content-disposition"
import { ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "@/lib/community/storage"
import { isHtmlPreviewFile, MAX_HTML_PREVIEW_BYTES } from "@/lib/community/media/html-preview-policy"
import {
  HTML_PREVIEW_CSP,
  HtmlPreviewValidationError,
  prepareHtmlPreview,
  readHtmlPreview,
} from "@/lib/community/media/html-attachment-preview"
import { withR2Retry } from "@/lib/community/media/r2-retry"

export interface HtmlPreviewAttachmentRow {
  filename: string
  contentType: string | null
  size: number | null
  r2Key: string
}

/**
 * Serves a stored attachment strictly as a sandboxed opaque-origin HTML preview
 * document (`HTML_PREVIEW_CSP`, `frame-ancestors 'self'`, `no-referrer`). Never
 * falls back to raw file download bytes.
 */
export async function serveSandboxedHtmlPreview(
  req: NextRequest,
  env: Pick<Env, "COMMUNITY_MEDIA">,
  row: HtmlPreviewAttachmentRow,
): Promise<Response> {
  if (!isHtmlPreviewFile(row.filename, row.contentType)) {
    return NextResponse.json({ error: "HTML preview unavailable" }, { status: 415 })
  }
  if (row.size !== null && row.size > MAX_HTML_PREVIEW_BYTES) {
    return NextResponse.json({ error: "HTML exceeds the preview limit" }, { status: 422 })
  }
  try {
    const rawHtml = await withR2Retry(
      async () => {
        const object = await env.COMMUNITY_MEDIA.get(row.r2Key)
        if (!object) return null
        return await readHtmlPreview(object.body, req.signal)
      },
      { op: "get", retryNetworkLoss: true, signal: req.signal },
    )
    if (rawHtml === null) {
      return NextResponse.json({ error: "attachment storage unavailable" }, { status: 502 })
    }
    const html = prepareHtmlPreview(rawHtml)
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": contentDisposition("inline", row.filename),
        "Content-Security-Policy": HTML_PREVIEW_CSP,
        "Cache-Control": ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    })
  } catch (error) {
    if (error instanceof HtmlPreviewValidationError) {
      return NextResponse.json({ error: error.message }, { status: 422 })
    }
    throw error
  }
}
