export type CommunityReadTarget =
  | { channelId: string; resource: "posted" | "read" | "metadata" | "messages" | "entry" | "members" | "threads" }
  | { channelId: ""; messageId: string; resource: "message" }

export function communityReadTarget(path: string, method = "GET"): CommunityReadTarget | null {
  const upperMethod = method.toUpperCase()
  if (upperMethod === "POST") {
    const matched = /^\/api\/community\/channels\/([^/?]+)\/messages(?:\?|$)/.exec(path)
    return matched ? { channelId: decodeURIComponent(matched[1]!), resource: "posted" } : null
  }
  if (upperMethod === "PUT") {
    const matched = /^\/api\/community\/channels\/([^/?]+)\/read(?:\?|$)/.exec(path)
    return matched ? { channelId: decodeURIComponent(matched[1]!), resource: "read" } : null
  }
  if (upperMethod !== "GET") return null
  const single = /^\/api\/community\/messages\/([^/?]+)(?:\?|$)/.exec(path)
  if (single && !["search", "batch", "tags"].includes(single[1]!)) {
    return { channelId: "", messageId: decodeURIComponent(single[1]!), resource: "message" }
  }
  const matched = /^\/api\/community\/channels\/([^/?]+)(?:\/(messages|members|threads))?(?:\?|$)/.exec(path)
  if (!matched) return null
  const resource = (matched[2] as "messages" | "members" | "threads" | undefined) ?? "metadata"
  return {
    channelId: decodeURIComponent(matched[1]!),
    resource: resource === "messages" && new URL(path, "https://alook.invalid").searchParams.has("entry")
      ? "entry"
      : resource,
  }
}
