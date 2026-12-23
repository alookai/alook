import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from '@alook/shared/community-contract'

export const BENCH_INLINE_HTML_FILENAME = 'alook-bench-preview.html'
export const BENCH_INLINE_HTML_BODY = [
  '<!doctype html>',
  '<html><head><meta charset="utf-8" /><style>',
  'html,body{margin:0;padding:0;background:transparent;font-family:system-ui,sans-serif;color:var(--foreground,#111)}',
  '.card{padding:12px 14px;border-radius:10px;border:1px solid rgba(128,128,128,.25)}',
  '.row{display:flex;justify-content:space-between;gap:12px;font-size:13px;line-height:1.45}',
  '</style></head><body>',
  '<div class="card" data-bench-inline-html="1">',
  '<div class="row"><strong>Latency Telemetry Card</strong><span>P95 &lt; 16.6ms</span></div>',
  '<p style="margin:8px 0 0;font-size:12px;opacity:.85">Real sandboxed HTML preview iframe exercising scroll stability and revisit retention.</p>',
  '</div></body></html>',
].join('')

export const BENCH_GENUI_FILENAME = 'alook-bench-card.jsx'
export const BENCH_GENUI_BODY = [
  'export default function BenchCard() {',
  '  return (',
  '    <Card title="Perf Gate Summary">',
  '      <Text>Interactive GenUI card seeded for realistic route and scroll rendering.</Text>',
  '    </Card>',
  '  )',
  '}',
].join('\n')

async function uploadAttachmentMultipart({ baseUrl, account, channelId, filename, contentType, body, timeoutMs = 15000, fetchFn = fetch }) {
  const form = new FormData()
  form.append('file', new Blob([body], { type: contentType }), filename)
  const res = await fetchFn(new URL(`/api/community/channels/${encodeURIComponent(channelId)}/attachments`, baseUrl), {
    method: 'POST',
    headers: {
      Cookie: account.cookie,
      Origin: new URL(baseUrl).origin,
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
    },
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let parsed = null
  try { parsed = text ? JSON.parse(text) : null } catch {}
  if (!res.ok || !parsed?.id) {
    throw new Error(`Attachment upload ${filename} failed (HTTP ${res.status}): ${text.slice(0, 200)}`)
  }
  return parsed.id
}

async function postAttachmentMessage({ baseUrl, account, channelId, content, attachmentId, nonce, timeoutMs = 15000, fetchFn = fetch }) {
  const res = await fetchFn(new URL(`/api/community/channels/${encodeURIComponent(channelId)}/messages`, baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: account.cookie,
      Origin: new URL(baseUrl).origin,
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
    },
    body: JSON.stringify({ content, attachments: [attachmentId], nonce }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let parsed = null
  try { parsed = text ? JSON.parse(text) : null } catch {}
  if (!res.ok || !parsed?.message?.id) {
    throw new Error(`Message send for attachment ${attachmentId} failed (HTTP ${res.status}): ${text.slice(0, 200)}`)
  }
  return parsed.message.id
}

export async function seedRichPreviewMessagesViaApi({
  baseUrl,
  account,
  channelId,
  includeGenUi = true,
  noncePrefix = 'bench-rich',
  timeoutMs = 15000,
  fetchFn = fetch,
}) {
  const htmlAttachmentId = await uploadAttachmentMultipart({
    baseUrl,
    account,
    channelId,
    filename: BENCH_INLINE_HTML_FILENAME,
    contentType: 'text/html',
    body: BENCH_INLINE_HTML_BODY,
    timeoutMs,
    fetchFn,
  })
  const htmlMessageId = await postAttachmentMessage({
    baseUrl,
    account,
    channelId,
    content: `[alook-html-preview](${htmlAttachmentId})`,
    attachmentId: htmlAttachmentId,
    nonce: `${noncePrefix}-html-${channelId}`,
    timeoutMs,
    fetchFn,
  })

  let genUiAttachmentId = null
  let genUiMessageId = null
  if (includeGenUi) {
    try {
      genUiAttachmentId = await uploadAttachmentMultipart({
        baseUrl,
        account,
        channelId,
        filename: BENCH_GENUI_FILENAME,
        contentType: 'text/plain',
        body: BENCH_GENUI_BODY,
        timeoutMs,
        fetchFn,
      })
      genUiMessageId = await postAttachmentMessage({
        baseUrl,
        account,
        channelId,
        content: `[alook-ui](${genUiAttachmentId})`,
        attachmentId: genUiAttachmentId,
        nonce: `${noncePrefix}-ui-${channelId}`,
        timeoutMs,
        fetchFn,
      })
    } catch {
      // GenUI upload is best-effort if server restricts .jsx MIME/extensions; Inline HTML iframe is mandatory.
    }
  }

  return {
    htmlAttachmentId,
    htmlMessageId,
    genUiAttachmentId,
    genUiMessageId,
  }
}
