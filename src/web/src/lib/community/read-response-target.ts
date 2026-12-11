export function communityReadTarget(path: string, method = "GET") {
  if (method.toUpperCase() === "POST") {
    const matched = /^\/api\/community\/channels\/([^/?]+)\/messages(?:\?|$)/.exec(path)
    return matched ? { channelId: decodeURIComponent(matched[1]), resource: "posted" } : null
  }
  if (method.toUpperCase() === "PUT") {
    const matched = /^\/api\/community\/channels\/([^/?]+)\/read(?:\?|$)/.exec(path)
    return matched ? { channelId: decodeURIComponent(matched[1]), resource: "read" } : null
  }
  if (method.toUpperCase() !== "GET") return null
  const single = /^\/api\/community\/messages\/([^/?]+)(?:\?|$)/.exec(path)
  if (single && !["search", "batch", "tags"].includes(single[1])) {
    return { channelId: "", messageId: decodeURIComponent(single[1]), resource: "message" }
  }
  const matched = /^\/api\/community\/channels\/([^/?]+)(?:\/(messages|members|threads))?(?:\?|$)/.exec(path)
  if (!matched) return null
  const resource = matched[2] ?? "metadata"
  return {
    channelId: decodeURIComponent(matched[1]),
    resource: resource === "messages" && new URL(path, "https://alook.invalid").searchParams.has("entry")
      ? "entry"
      : resource,
  }
}
