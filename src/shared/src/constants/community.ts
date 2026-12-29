
export const DEFAULT_MESSAGE_PAGE_SIZE = 50
export const MAX_MESSAGE_PAGE_SIZE = 100
export const DEFAULT_MEMBERS_PAGE_SIZE = 100
export const MAX_MEMBERS_PAGE_SIZE = 200
export const DEFAULT_USER_SEARCH_LIMIT = 20

export const MAX_SERVER_NAME_LENGTH = 100
export const MAX_SERVER_DESCRIPTION_LENGTH = 2000
export const MAX_CHANNEL_NAME_LENGTH = 100
export const MAX_THREAD_NAME_LENGTH = 500
export const MAX_CHANNEL_TOPIC_LENGTH = 1024
export const MAX_CATEGORIES_PER_SERVER = 50
export const MAX_CHANNELS_PER_SERVER = 200
export const MAX_INITIAL_CHANNEL_MEMBERS = 100
export const MAX_GROUP_DM_MEMBERS = 32
export const MAX_GROUP_DM_NAME_LENGTH = 64
export const GROUP_DM_ID_LENGTH = 8
export const GROUP_DM_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
export const GROUP_DM_ID_RE = /^[0-9a-z]{8}$/
export const MAX_CATEGORY_NAME_LENGTH = 100
export const MAX_FOLDER_NAME_LENGTH = 100
export const MAX_PROFILE_NAME_LENGTH = 100
export const MAX_PROFILE_ABOUT_LENGTH = 1000
// Short by design — this is a status term ("Vibing"), not a bio.
export const MAX_STATUS_TEXT_LENGTH = 60
export const MAX_MESSAGE_CONTENT_LENGTH = 4000
export const FORUM_ARCHIVE_TAG = "archived"
export const MAX_FORUM_TAG_LENGTH = 30
export const MAX_FORUM_TAGS_PER_POST = 5

export const MAX_EMOJI_BYTES = 32

export const MAX_ATTACHMENTS_PER_MESSAGE = 10
export const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024
export const MAX_ATTACHMENT_THUMBNAIL_EDGE_PX = 720
export const MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES = 256 * 1024
export const GENERIC_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
])
export const MEDIA_EXTENSION_CONTENT_TYPES: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
}
export const MAX_MEME_SIZE_BYTES = 2 * 1024 * 1024
export const MAX_USER_MEMES = 200
export const ATTACHMENT_DISPLAY_MODE_STICKER = "sticker" as const
export const COMMUNITY_MEME_ATTACHMENT_TARGET_ID = "memes" as const
export const ALLOWED_MEME_MIME_TYPES = [
  "image/webp",
  "image/gif",
  "image/png",
  "image/jpeg",
] as const
export const MAX_SERVER_ICON_SIZE_BYTES = 1 * 1024 * 1024
export const ALLOWED_ICON_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const

// Client-side crop/zoom picker (server icon, user avatar, bot avatar) — the
// server-side upload handlers still enforce `MAX_SERVER_ICON_SIZE_BYTES` /
// `ALLOWED_ICON_MIME_TYPES` above; these are the pre-cropper picker gates.
export const MAX_ICON_SOURCE_FILE_SIZE_BYTES = 15 * 1024 * 1024
export const ICON_CROP_OUTPUT_SIZE = 256
export const ICON_CROP_MIN_ZOOM = 1
export const ICON_CROP_MAX_ZOOM = 3
export const ALLOWED_ICON_SOURCE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const

export const MIN_SEARCH_LENGTH = 2
export const MAX_SEARCH_LENGTH = 200

export const MIN_INVITE_MAX_USES = 1
export const MAX_INVITE_MAX_USES = 1000
export const MAX_INVITE_EXPIRY_DAYS = 30
export const MAX_ACTIVE_INVITES_PER_SERVER = 50
export const MAX_SERVER_BAN_REASON_LENGTH = 200
export const MAX_SERVER_BANS_LIST_LIMIT = 200

// Synthetic id for the uncategorized-channel bucket the server-detail response
// projects channels with no category into. It is NOT a real category row —
// clients must translate it back to `categoryId: null` before any create/move
// API call, or the server 404s ("category not found").
export const UNCATEGORIZED_CATEGORY_ID = "__uncategorized__"

export const MESSAGE_PREVIEW_LENGTH = 120

const MESSAGE_PREVIEW_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function truncateMessagePreview(text: string): string {
  if (text.length <= MESSAGE_PREVIEW_LENGTH) return text
  let prefixEnd = 0
  for (const { segment, index } of MESSAGE_PREVIEW_SEGMENTER.segment(text)) {
    const endOffset = index + segment.length
    if (endOffset > MESSAGE_PREVIEW_LENGTH - 1) break
    prefixEnd = endOffset
  }
  return `${text.slice(0, prefixEnd)}…`
}

export function truncateChannelTitle(raw: string, maxChars: number): string {
  const text = raw.trim()
  if (maxChars <= 0) return ""
  if (text.length <= maxChars) return text
  if (maxChars === 1) return "…"
  const budget = maxChars - 1
  let prefixEnd = 0
  for (const { segment, index } of MESSAGE_PREVIEW_SEGMENTER.segment(text)) {
    const endOffset = index + segment.length
    if (endOffset > budget) break
    prefixEnd = endOffset
  }
  const slice = text.slice(0, prefixEnd)
  const atWordEnd = prefixEnd < text.length && /\s/.test(text[prefixEnd]!)
  let clean = slice
  if (!atWordEnd) {
    const lastSpace = slice.search(/\s\S*$/)
    if (lastSpace >= Math.floor(budget * 0.75) && lastSpace > 0) {
      clean = slice.slice(0, lastSpace)
    }
  }
  clean = clean.trimEnd()
  return `${clean || slice}…`
}

export const DEFAULT_INBOX_PAGE_SIZE = 100
export const MAX_INBOX_PAGE_SIZE = 200

// Presence — bounding factor is now the ws-do worker's subrequest budget
// (the web route only issues a single bulk request per poll).
export const PRESENCE_MEMBER_CAP = 500

export const SELF_UPDATE_MIN_DAEMON_VERSION = "0.1.7"

// Banner color — accepts hex (#RRGGBB / #RGB) only
export const BANNER_COLOR_REGEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

// Typing indicator
// TIMEOUT: how long a received typing.start stays visible before auto-expire
// if no follow-up arrives. Kept generous so a missed heartbeat doesn't blink
// the indicator off mid-burst.
// THROTTLE: how often the local client will re-emit typing.start for the
// same target while the user is still typing. Shorter than TIMEOUT so the
// indicator on other clients gets refreshed with room to spare.
export const TYPING_INDICATOR_TIMEOUT_MS = 8_000
export const TYPING_INDICATOR_THROTTLE_MS = 3_000

// Notification setting level values (DB enum). Anchors
// `community_notification_setting.level` (schema `.default("all")`) — the three
// real, persisted levels. `NOTIF_LEVELS` below is the single value↔label source.
export const NOTIFICATION_LEVEL_VALUES = ["all", "mentions", "nothing"] as const
export type NotificationLevelValue = typeof NOTIFICATION_LEVEL_VALUES[number]

// Single source of truth for the notification-level value↔label bijection.
// Each row ties the DB `value` to the `display` string that flows through the
// UI props + mutations, plus the menu `label`/`hint` shown in the dropdowns.
// EVERY UI options array, the display mapper, and the reverse normalizer read
// from here — previously the map was re-hand-rolled in ~5 places with THREE
// inconsistent `display` spellings ("All messages" / "All Messages" /
// "All messages"), so a value could round-trip wrong or fall through the
// normalizer's silent default. Canonical display casing is "All Messages"
// (what the live UI already renders — so consolidating is zero visible change).
export const NOTIF_LEVELS = [
  { value: "all", display: "All Messages", label: "Every message", hint: "Notify for every new message" },
  { value: "mentions", display: "Only @mentions", label: "Mentions only", hint: "Notify on @mentions and replies" },
  { value: "nothing", display: "Nothing", label: "Muted", hint: "No inbox or push notifications" },
] as const satisfies readonly { value: NotificationLevelValue; display: string; label: string; hint: string }[]

// A message notification level's DISPLAY string (the identity string carried by
// UI props). Derived from the single source so it can't drift from `value`.
export type NotifLevel = typeof NOTIF_LEVELS[number]["display"]

// UI-only sentinel for the CHANNEL notification dropdown: "inherit the server
// default". NOT a persisted level — data-wise it means "no channel override
// row". Kept as a named constant so the ~4 sites that reference it can't
// misspell the string.
export const USE_SERVER_DEFAULT = "Use Server Default" as const

// value ("all"|…) → identity display string. Unknown input passes through
// unchanged (forward-compat with a future level value) — NOT silently coerced.
export function notifLevelDisplay(value: string): string {
  return NOTIF_LEVELS.find((l) => l.value === value)?.display ?? value
}

// display string (or an already-normalized value) → DB value. Recognizes both
// directions off the single source. Unknown input falls back to the safest
// non-destructive default `"all"` (never silently MUTES — the old scattered
// `normalizeNotifLevel` fell back to `"mentions"`, which could quietly demote a
// user's notifications; in practice the input is always a known dropdown
// display string so the fallback is unreachable, but "all" is the fail-open
// choice if it ever isn't).
export function normalizeNotifLevel(input: string): NotificationLevelValue {
  const byDisplay = NOTIF_LEVELS.find((l) => l.display === input)
  if (byDisplay) return byDisplay.value
  const byValue = NOTIF_LEVELS.find((l) => l.value === input)
  if (byValue) return byValue.value
  return "all"
}

// Participant `source` — how a user joined a child thread's notify set: an
// `@`-mention, having spoken in it, or explicitly added.
// Anchors `community_channel_member.source` / thread-participant `source`.
// Single value source for the literals; `ParticipantSource`
// (queries/community/thread.ts) derives from this via const-assert so the two
// can never drift.
export const PARTICIPANT_SOURCE = {
  MENTION: "mention",
  SPOKE: "spoke",
  ADDED: "added",
} as const
export type ParticipantSource = typeof PARTICIPANT_SOURCE[keyof typeof PARTICIPANT_SOURCE]

// Mention row kind — an `@`-mention vs a reply to your message
// (`community_mention.kind`). Drives the inbox row label. Single value source
// for the literals; `MentionKind` derives from this via const-assert.
export const MENTION_KIND = {
  MENTION: "mention",
  REPLY: "reply",
} as const
export type MentionKind = typeof MENTION_KIND[keyof typeof MENTION_KIND]

// Cache headers
// For user/bot avatars whose URL stays fixed across re-uploads. The browser
// may paint cached bytes immediately, then revalidate the R2 ETag in the
// background and replace its cache only when the object changed.
export const CACHE_REVALIDATE = "private, max-age=0, stale-while-revalidate=31536000"

export const MEDIA_EDGE_PATH_PREFIX = "/media/v1/"
export const WS_UPGRADE_AUTH_HEADER = "X-Alook-Ws-Upgrade-Auth"
export type MediaEdgeKind = "file" | "thumb"
const MEDIA_EDGE_PATH_RE =
  /^\/media\/v1\/c\/([A-Za-z0-9_-]{1,64})\/a\/([A-Za-z0-9_-]{1,64})\/(file|thumb)\/([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/

export function parseMediaEdgePath(input: string | null | undefined) {
  if (!input?.startsWith(MEDIA_EDGE_PATH_PREFIX)) return null
  const m = MEDIA_EDGE_PATH_RE.exec(input)
  if (!m) return null
  return {
    channelId: m[1]!,
    attachmentId: m[2]!,
    kind: m[3] as MediaEdgeKind,
    payloadB64: m[4]!,
    sigB64: m[5]!,
  }
}

export function mediaEdgeFallbackUrl(url: string | null | undefined): string | null {
  const p = parseMediaEdgePath(url)
  if (!p) return null
  const base = `/api/community/channels/${p.channelId}/attachments/${p.attachmentId}`
  return p.kind === "thumb" ? `${base}/thumbnail` : base
}

export function canonicalMediaAttachmentUrl(url: string): string {
  const p = parseMediaEdgePath(url)
  return p ? `/api/community/channels/${p.channelId}/attachments/${p.attachmentId}` : url
}
