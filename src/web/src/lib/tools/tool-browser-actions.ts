export const MAX_TEXT_TOOL_UPLOAD_BYTES = 512 * 1024
export const MAX_SESSION_UPLOAD_BYTES = 10 * 1024 * 1024

export async function readBoundedLocalFile(
  file: File | null | undefined,
  maxBytes = MAX_TEXT_TOOL_UPLOAD_BYTES,
): Promise<{ text: string; name: string } | { error: string } | null> {
  if (!file) return null
  if (file.size > maxBytes) {
    const limit = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MiB` : `${Math.round(maxBytes / 1024)} KiB`
    return { error: `"${file.name}" exceeds the ${limit} local file limit — trim the file or paste the relevant section.` }
  }
  try { return { text: await file.text(), name: file.name } }
  catch { return { error: `Could not read "${file.name}". Drop a single text file rather than a folder.` } }
}

export function downloadTextFile(filename: string, content: string, mimeType = "text/markdown;charset=utf-8") {
  if (typeof document === "undefined" || typeof URL === "undefined") return
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }))
  const link = Object.assign(document.createElement("a"), { href: url, download: filename })
  document.body.appendChild(link)
  try { link.click() }
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000) }
}
