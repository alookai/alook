import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const ANDROID_SCAN_ROOTS = [
  resolve(REPO_ROOT, "src/desktop/src-tauri/gen/android"),
  resolve(REPO_ROOT, "src/desktop/src-tauri/plugins"),
]
const MOBILE_PUSH_DIR = "src/desktop/src-tauri/plugins/mobile-push/android/src/main/java/ai/alook/plugin/mobilepush"
const MESSAGING_SERVICE_REL = `${MOBILE_PUSH_DIR}/AlookFirebaseMessagingService.kt`
const LIVE_STATUS_REL = `${MOBILE_PUSH_DIR}/MobileLiveStatusNotifier.kt`
const DIRECT_REPLY_REL = `${MOBILE_PUSH_DIR}/DirectReplyReceiver.kt`

const IGNORED_DIRS = new Set(["build", ".gradle", "node_modules"])
const DIRECT_BUILDER_RE = /\bNotification(?:Compat)?\.Builder\s*\(/g
const FACTORY_CALL_RE = /\bcreateAlookNotificationBuilder\s*\(/g

function collectAndroidProdSources(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      const relDir = relative(REPO_ROOT, full).replaceAll("\\", "/")
      if (relDir.endsWith("/src/test") || relDir.includes("/src/test/")) continue
      if (relDir.endsWith("/src/androidTest") || relDir.includes("/src/androidTest/")) continue
      collectAndroidProdSources(full, acc)
    } else if (entry.isFile() && (entry.name.endsWith(".kt") || entry.name.endsWith(".java"))) {
      acc.push(full)
    }
  }
  return acc
}

function stripKotlinJavaComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
}

function countMatches(text: string, regex: RegExp): number {
  return Array.from(text.matchAll(regex)).length
}

describe("Android notification contextual actions policy contract", () => {
  it("restricts direct Notification(Compat).Builder instantiation to the single SSOT factory", () => {
    const sources = ANDROID_SCAN_ROOTS.flatMap((root) => collectAndroidProdSources(root))
    expect(sources.length).toBeGreaterThan(0)

    const builderHits: Array<{ file: string; count: number }> = []
    for (const file of sources) {
      const stripped = stripKotlinJavaComments(readFileSync(file, "utf8"))
      const count = countMatches(stripped, DIRECT_BUILDER_RE)
      if (count > 0) {
        builderHits.push({ file: relative(REPO_ROOT, file).replaceAll("\\", "/"), count })
      }
    }

    expect(builderHits).toEqual([{ file: MESSAGING_SERVICE_REL, count: 1 }])

    const messagingSrc = stripKotlinJavaComments(
      readFileSync(resolve(REPO_ROOT, MESSAGING_SERVICE_REL), "utf8"),
    )
    expect(messagingSrc).toMatch(
      /internal\s+const\s+val\s+ALOOK_ALLOW_SYSTEM_GENERATED_CONTEXTUAL_ACTIONS\s*=\s*false\b/,
    )
    const factoryRe = new RegExp(
      [
        "internal\\s+fun\\s+createAlookNotificationBuilder\\([\\s\\S]*?",
        "NotificationCompat\\.Builder\\(context,\\s*channelId\\)[\\s\\S]*?",
        "\\.setAllowSystemGeneratedContextualActions\\(",
      ].join(""),
    )
    expect(messagingSrc).toMatch(factoryRe)
    const policyRe = new RegExp(
      [
        "applyAlookNotificationPolicy\\([\\s\\S]*?",
        "setAllowContextual\\(builder,\\s*ALOOK_ALLOW_SYSTEM_GENERATED_CONTEXTUAL_ACTIONS\\)",
      ].join(""),
    )
    expect(messagingSrc).toMatch(policyRe)
  })

  it("routes all 4 notification sites through createAlookNotificationBuilder and keeps direct reply opt-out", () => {
    const messagingSrc = stripKotlinJavaComments(
      readFileSync(resolve(REPO_ROOT, MESSAGING_SERVICE_REL), "utf8"),
    )
    const liveStatusSrc = stripKotlinJavaComments(
      readFileSync(resolve(REPO_ROOT, LIVE_STATUS_REL), "utf8"),
    )
    const directReplySrc = stripKotlinJavaComments(
      readFileSync(resolve(REPO_ROOT, DIRECT_REPLY_REL), "utf8"),
    )

    // 1 definition + 3 call sites in AlookFirebaseMessagingService.kt; 1 call site in MobileLiveStatusNotifier.kt.
    expect(countMatches(messagingSrc, FACTORY_CALL_RE)).toBe(4)
    expect(countMatches(liveStatusSrc, FACTORY_CALL_RE)).toBe(1)

    expect(messagingSrc).toMatch(
      /internal\s+fun\s+buildPublicMessageNotification\([\s\S]*?createAlookNotificationBuilder\(/,
    )
    expect(messagingSrc).toMatch(
      /internal\s+fun\s+buildConversationNotification\([\s\S]*?createAlookNotificationBuilder\(/,
    )
    expect(messagingSrc).toMatch(
      /internal\s+fun\s+reconcileAccountNotificationSummary\([\s\S]*?createAlookNotificationBuilder\(/,
    )
    expect(liveStatusSrc).toMatch(
      /fun\s+applySnapshot\([\s\S]*?createAlookNotificationBuilder\(/,
    )

    expect(directReplySrc).toContain(".setAllowGeneratedReplies(false)")
  })
})
