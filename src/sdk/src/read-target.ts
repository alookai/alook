export type CommunityReadTarget =
  | {
    resource: "entry" | "metadata" | "messages" | "posted" | "read" | "threads" | "members"
    channelId: string
  }
  | {
    resource: "message"
    channelId: string
    messageId: string
  }

export function communityReadTarget(path: string, method = "GET"): CommunityReadTarget | null {
  const upper = method.toUpperCase()
  if (upper === "POST") {
    const m = /^\/api\/community\/channels\/([^/?]+)\/messages(?:\?|$)/.exec(path)
    return m ? { channelId: decodeURIComponent(m[1]!), resource: "posted" } : null
  }
  if (upper === "PUT") {
    const m = /^\/api\/community\/channels\/([^/?]+)\/read(?:\?|$)/.exec(path)
    return m ? { channelId: decodeURIComponent(m[1]!), resource: "read" } : null
  }
  if (upper !== "GET") return null
  const single = /^\/api\/community\/messages\/([^/?]+)(?:\?|$)/.exec(path)
  if (single && !["search", "batch", "tags"].includes(single[1]!)) {
    return { channelId: "", messageId: decodeURIComponent(single[1]!), resource: "message" }
  }
  const m = /^\/api\/community\/channels\/([^/?]+)(?:\/(messages|members|threads))?(?:\?|$)/.exec(path)
  if (!m) return null
  const resource = (m[2] ?? "metadata") as "metadata" | "messages" | "members" | "threads"
  const hasEntry = resource === "messages"
    && new URL(path, "https://alook.invalid").searchParams.has("entry")
  return {
    channelId: decodeURIComponent(m[1]!),
    resource: hasEntry ? "entry" : resource,
  }
}
