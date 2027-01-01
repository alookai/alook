import Foundation
#if os(iOS) && canImport(ActivityKit)
import ActivityKit
#endif

public let alookLiveStatusAppGroupId = "group.ai.alook.ios"
public let alookLiveStatusMaxBytes = 1536
public let alookLiveStatusMaxLiveBots = 4
public let alookLiveStatusMaxItems = 2
public let alookOpenTasksPanelDeepLink = "/c/me?panel=tasks"

public struct AlookLiveStatusBot: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let name: String
  public let avatarUrl: String?
}

public struct AlookLiveStatusRow: Codable, Hashable, Sendable {
  public let kind: String
  public let title: String
  public let subtitle: String
  public let deepLink: String
  public let accent: String
  public let updatedAtMs: Int64
}

public struct AlookLiveStatusContentState: Codable, Hashable, Sendable {
  public let version: Int
  public let revision: Int64
  public let updatedAtMs: Int64
  public let liveCount: Int
  public let tasksCount: Int
  public let needsYouCount: Int
  public let tasksGlyphState: String
  public let phase: String
  public let liveBots: [AlookLiveStatusBot]
  public let items: [AlookLiveStatusRow]
}

#if os(iOS) && canImport(ActivityKit)
@available(iOS 16.2, *)
public struct AlookLiveStatusAttributes: ActivityAttributes {
  public typealias ContentState = AlookLiveStatusContentState
  public let schemaVersion: Int

  public init(schemaVersion: Int = 1) {
    self.schemaVersion = schemaVersion
  }
}
#endif

public let alookLiveStatusDotGlyphs: [Character: [String]] = [
  "0": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  "1": ["010", "110", "010", "010", "010", "010", "111"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["01110", "10001", "00001", "00110", "00001", "10001", "01110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "+": ["000", "000", "010", "111", "010", "000", "000"],
]

public struct AlookLiveAvatarSlotLayout: Equatable, Sendable {
  public let showLiveCluster: Bool
  public let visibleBots: [AlookLiveStatusBot]
  public let overflowCount: Int
}

public func alookLiveStatusAvatarSlots(
  liveCount: Int,
  liveBots: [AlookLiveStatusBot]
) -> AlookLiveAvatarSlotLayout {
  guard liveCount > 0 else {
    return AlookLiveAvatarSlotLayout(showLiveCluster: false, visibleBots: [], overflowCount: 0)
  }
  if liveCount <= 4 {
    return AlookLiveAvatarSlotLayout(
      showLiveCluster: true,
      visibleBots: Array(liveBots.prefix(4)),
      overflowCount: 0
    )
  }
  let shown = Array(liveBots.prefix(3))
  return AlookLiveAvatarSlotLayout(
    showLiveCluster: true,
    visibleBots: shown,
    overflowCount: max(1, liveCount - shown.count)
  )
}

public func alookLiveStatusFormatCompactCount(_ count: Int) -> String {
  let clamped = max(0, count)
  return clamped > 99 ? "99+" : "\(clamped)"
}

public enum AlookLiveActivityComboBand: String, Equatable, Sendable {
  case calm
  case charged
  case ignition
  case solar
  case surge
  case supercharge
  case liftoff
}

public func alookLiveActivityComboBand(for liveCount: Int) -> AlookLiveActivityComboBand {
  switch max(0, liveCount) {
  case 20...: return .liftoff
  case 18...: return .supercharge
  case 15...: return .surge
  case 12...: return .solar
  case 9...: return .ignition
  case 4...: return .charged
  default: return .calm
  }
}

public let alookLiveActivityBrandFontName = "Caveat-Bold"
public let alookLiveActivityRunningWords: [String] = [
  "Cooking",
  "Thinking",
  "Tinkering",
  "Building",
  "Crafting",
]

public func alookLiveActivityRunningWord(revision: Int64) -> String {
  let count = UInt64(alookLiveActivityRunningWords.count)
  let index = Int(revision.magnitude % count)
  return alookLiveActivityRunningWords[index]
}

public func alookLiveActivityBlockedByYouItems(_ state: AlookLiveStatusContentState) -> [AlookLiveStatusRow] {
  Array(state.items.filter { $0.kind == "needs_you" }.prefix(alookLiveStatusMaxItems))
}

public func alookLiveActivityShouldEnd(
  viewerUserId: String,
  state: AlookLiveStatusContentState
) -> Bool {
  viewerUserId.isEmpty
    || state.phase == "ended"
    || (state.liveCount <= 0
      && state.needsYouCount <= 0
      && alookLiveActivityBlockedByYouItems(state).isEmpty)
}

private func alookClampLiveStatusText(_ raw: String, maxChars: Int) -> String {
  let collapsed = raw
    .components(separatedBy: .whitespacesAndNewlines)
    .filter { !$0.isEmpty }
    .joined(separator: " ")
  guard !collapsed.isEmpty else { return "" }
  if collapsed.count <= maxChars { return collapsed }
  let budget = max(1, maxChars - 1)
  let sliced = String(collapsed.prefix(budget))
  if let spaceIdx = sliced.lastIndex(of: " "),
     sliced.distance(from: sliced.startIndex, to: spaceIdx) >= (budget * 55) / 100
  {
    return "\(sliced[..<spaceIdx])…"
  }
  return "\(sliced)…"
}

public func alookLiveStatusSanitizedSubtitle(_ subtitle: String) -> String {
  let collapsed = subtitle
    .components(separatedBy: .whitespacesAndNewlines)
    .filter { !$0.isEmpty }
    .joined(separator: " ")
  guard !collapsed.isEmpty else { return "" }
  if collapsed.caseInsensitiveCompare("Waiting on you") == .orderedSame {
    return ""
  }
  return alookClampLiveStatusText(collapsed, maxChars: 36)
}

public func alookLiveStatusFormatRowLine(title: String, subtitle: String) -> String {
  let cleanTitle = alookClampLiveStatusText(title, maxChars: 24)
  let cleanSub = alookLiveStatusSanitizedSubtitle(subtitle)
  if cleanTitle.isEmpty { return cleanSub }
  if cleanSub.isEmpty { return cleanTitle }
  return "\(cleanTitle) · \(cleanSub)"
}

public func alookLiveStatusRelativeTime(updatedAtMs: Int64, nowMs: Int64) -> String {
  let elapsedSec = max(0, (nowMs - updatedAtMs) / 1000)
  if elapsedSec < 60 { return "now" }
  if elapsedSec < 3600 { return "\(elapsedSec / 60)m" }
  if elapsedSec < 86_400 { return "\(elapsedSec / 3600)h" }
  return "\(elapsedSec / 86_400)d"
}

private let alookAllowedPanelIds: Set<String> = ["tasks"]
private let alookDeepLinkPattern =
  "^/c/(?:me/bots|me/[A-Za-z0-9_-]{1,128}|channels/[A-Za-z0-9_-]{1,128}/[A-Za-z0-9_-]{1,128})"
  + "(?:\\?seq=[1-9]\\d*)?$"
private let alookDeepLinkRegex = try! NSRegularExpression(pattern: alookDeepLinkPattern)

public func alookIsValidLiveStatusDeepLink(_ path: String) -> Bool {
  guard !path.isEmpty,
        path.utf8.count <= 300,
        !path.contains(".."),
        !path.contains("//"),
        !path.contains("|"),
        !path.contains("#"),
        path.unicodeScalars.allSatisfy({ !CharacterSet.whitespacesAndNewlines.contains($0) && !CharacterSet.controlCharacters.contains($0) })
  else { return false }
  if path.hasPrefix("/c/me?panel=") {
    let panelId = String(path.dropFirst("/c/me?panel=".count))
    return alookAllowedPanelIds.contains(panelId)
  }
  let range = NSRange(path.startIndex..<path.endIndex, in: path)
  return alookDeepLinkRegex.firstMatch(in: path, range: range)?.range == range
}

public func alookLiveStatusDeepLinkURL(_ path: String) -> URL {
  let safePath = alookIsValidLiveStatusDeepLink(path) ? path : alookOpenTasksPanelDeepLink
  var components = URLComponents()
  components.scheme = "ai.alook"
  components.host = "live"
  components.queryItems = [URLQueryItem(name: "path", value: safePath)]
  return components.url ?? URL(string: "ai.alook://live?path=%2Fc%2Fme%3Fpanel%3Dtasks")!
}

public func alookLiveStatusDecodeSnapshot(_ json: String) -> AlookLiveStatusContentState? {
  guard json.utf8.count <= alookLiveStatusMaxBytes,
        let data = json.data(using: .utf8),
        let state = try? JSONDecoder().decode(AlookLiveStatusContentState.self, from: data),
        state.version == 1,
        state.revision > 0,
        state.updatedAtMs > 0,
        state.liveCount >= 0,
        state.tasksCount >= 0,
        state.needsYouCount >= 0,
        state.needsYouCount <= state.tasksCount,
        state.phase == "active" || state.phase == "ended",
        state.liveBots.count <= alookLiveStatusMaxLiveBots,
        state.items.count <= alookLiveStatusMaxItems,
        state.items.allSatisfy({ alookIsValidLiveStatusDeepLink($0.deepLink) })
  else { return nil }
  return state
}

public func alookLiveStatusTrustedMediaURL(_ raw: String?) -> URL? {
  guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
        !raw.isEmpty,
        raw.utf8.count <= 2048,
        let url = URL(string: raw),
        url.scheme?.lowercased() == "https",
        url.user == nil,
        url.password == nil,
        let host = url.host?.lowercased(),
        host == "alook.ai" || host.hasSuffix(".alook.ai"),
        url.port == nil || url.port == 443,
        !url.path.contains("/api/community/bots/")
  else { return nil }
  return url
}
