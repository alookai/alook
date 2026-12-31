import Foundation
import UIKit
#if canImport(ActivityKit)
import ActivityKit
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

struct MobileLiveActivityTokens: Equatable {
  var startToken: String?
  var pushToken: String?
}

final class MobileLiveActivityRevisionGuard {
  private let lock = NSLock()
  private var activeViewerUserId: String?
  private var latestRevision: Int64 = 0

  func shouldApply(viewerUserId: String, state: AlookLiveStatusContentState) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if viewerUserId.isEmpty || state.phase == "ended" {
      activeViewerUserId = nil
      latestRevision = 0
      return true
    }
    if activeViewerUserId != viewerUserId {
      activeViewerUserId = viewerUserId
      latestRevision = state.revision
      return true
    }
    guard state.revision >= latestRevision else { return false }
    latestRevision = state.revision
    return true
  }

  func reset() {
    lock.lock()
    activeViewerUserId = nil
    latestRevision = 0
    lock.unlock()
  }
}

final class MobileLiveActivityBridge: @unchecked Sendable {
  static let shared = MobileLiveActivityBridge()

  private let lock = NSLock()
  private let revisionGuard = MobileLiveActivityRevisionGuard()
  private var tokens = MobileLiveActivityTokens()
  private var observersStarted = false
  private var observedActivityIds = Set<String>()
  var onTokensChanged: (() -> Void)?

  func capabilities() -> [String] {
    var caps = ["rich_ios"]
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *), ActivityAuthorizationInfo().areActivitiesEnabled {
      caps.append("live_activity_ios")
    }
    #endif
    return caps
  }

  func currentTokens() -> MobileLiveActivityTokens {
    lock.lock()
    defer { lock.unlock() }
    return tokens
  }

  func startObservingTokens() {
    lock.lock()
    if observersStarted {
      lock.unlock()
      return
    }
    observersStarted = true
    lock.unlock()

    #if canImport(ActivityKit)
    if #available(iOS 17.2, *) {
      Task.detached(priority: .utility) { [weak self] in
        for await tokenData in Activity<AlookLiveStatusAttributes>.pushToStartTokenUpdates {
          self?.updateStartToken(Self.hex(tokenData))
        }
      }
    }
    if #available(iOS 16.2, *) {
      for activity in Activity<AlookLiveStatusAttributes>.activities {
        observePushTokens(for: activity)
      }
      Task.detached(priority: .utility) { [weak self] in
        for await activity in Activity<AlookLiveStatusAttributes>.activityUpdates {
          self?.observePushTokens(for: activity)
        }
      }
    }
    #endif
  }

  func sync(viewerUserId: String, snapshotJson: String, completion: @escaping () -> Void) {
    guard let state = alookLiveStatusDecodeSnapshot(snapshotJson) else {
      completion()
      return
    }
    if viewerUserId.isEmpty {
      AlookHomeWidgetStore.shared.clear()
      AlookLiveAvatarCache.shared.clearAll()
    } else {
      AlookHomeWidgetStore.shared.write(viewerUserId: viewerUserId, state: state)
    }
    guard revisionGuard.shouldApply(viewerUserId: viewerUserId, state: state) else {
      completion()
      return
    }
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      Task.detached(priority: .userInitiated) { [weak self] in
        await self?.applyActivityState(viewerUserId: viewerUserId, state: state)
        completion()
      }
      return
    }
    #endif
    completion()
  }

  func endAll(completion: (() -> Void)? = nil) {
    revisionGuard.reset()
    AlookHomeWidgetStore.shared.clear()
    AlookLiveAvatarCache.shared.clearAll()
    #if canImport(ActivityKit)
    if #available(iOS 16.2, *) {
      Task.detached(priority: .userInitiated) { [weak self] in
        await self?.endActiveActivities(finalState: nil)
        completion?()
      }
      return
    }
    #endif
    completion?()
  }

  func cacheAvatar(viewerUserId: String, avatarUrl: String, dataBase64: String) -> Bool {
    guard let data = Data(base64Encoded: dataBase64), (1...alookLiveAvatarMaxFileBytes).contains(data.count),
          AlookLiveAvatarCache.shared.store(viewerUserId: viewerUserId, avatarUrl: avatarUrl, imageData: data)
    else { return false }
    #if canImport(WidgetKit)
    WidgetCenter.shared.reloadTimelines(ofKind: alookHomeWidgetKind)
    #endif
    return true
  }

  func openSettings(completion: @escaping () -> Void) {
    DispatchQueue.main.async {
      if let url = URL(string: UIApplication.openSettingsURLString) {
        UIApplication.shared.open(url, options: [:]) { _ in completion() }
      } else {
        completion()
      }
    }
  }

  func intakeLiveDeepLink(_ path: String) -> Bool {
    guard alookIsValidLiveStatusDeepLink(path) else { return false }
    let route = MobilePushRoute(
      notificationId: UUID().uuidString.lowercased(),
      messageId: "live_status",
      targetId: "live_status",
      deepLinkPath: path
    )
    MobilePushBridge.shared.acceptActivation(route)
    return true
  }

  #if canImport(ActivityKit)
  @available(iOS 16.2, *)
  private func applyActivityState(viewerUserId: String, state: AlookLiveStatusContentState) async {
    let shouldEnd = viewerUserId.isEmpty
      || state.phase == "ended"
      || (state.liveCount == 0 && state.tasksCount == 0 && state.needsYouCount == 0)
    if shouldEnd {
      await endActiveActivities(finalState: state)
      return
    }
    let staleDate = Date().addingTimeInterval(1800)
    let content = ActivityContent(state: state, staleDate: staleDate)
    let existing = Activity<AlookLiveStatusAttributes>.activities
    if let primary = existing.first {
      await primary.update(content)
      for extra in existing.dropFirst() {
        await extra.end(content, dismissalPolicy: .immediate)
      }
      observePushTokens(for: primary)
      return
    }
    guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
    if let created = try? Activity.request(
      attributes: AlookLiveStatusAttributes(schemaVersion: state.version),
      content: content,
      pushType: .token
    ) {
      observePushTokens(for: created)
    }
  }

  @available(iOS 16.2, *)
  private func endActiveActivities(finalState: AlookLiveStatusContentState?) async {
    let activities = Activity<AlookLiveStatusAttributes>.activities
    let content = finalState.map { ActivityContent(state: $0, staleDate: nil) }
    for activity in activities {
      await activity.end(content, dismissalPolicy: .immediate)
    }
    updatePushToken(nil)
  }

  @available(iOS 16.2, *)
  private func observePushTokens(for activity: Activity<AlookLiveStatusAttributes>) {
    lock.lock()
    let inserted = observedActivityIds.insert(activity.id).inserted
    lock.unlock()
    guard inserted else { return }
    if let tokenData = activity.pushToken {
      updatePushToken(Self.hex(tokenData))
    }
    Task.detached(priority: .utility) { [weak self] in
      for await tokenData in activity.pushTokenUpdates {
        self?.updatePushToken(Self.hex(tokenData))
      }
    }
  }
  #endif

  private func updateStartToken(_ hexToken: String?) {
    lock.lock()
    let changed = tokens.startToken != hexToken
    tokens.startToken = hexToken
    let callback = onTokensChanged
    lock.unlock()
    if changed { callback?() }
  }

  private func updatePushToken(_ hexToken: String?) {
    lock.lock()
    let changed = tokens.pushToken != hexToken
    tokens.pushToken = hexToken
    let callback = onTokensChanged
    lock.unlock()
    if changed { callback?() }
  }

  private static func hex(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
  }
}

@_cdecl("alook_mobile_push_intake_live_deep_link")
func alookMobilePushIntakeLiveDeepLink(
  _ bytes: UnsafePointer<UInt8>?,
  _ len: UInt
) -> Bool {
  guard let bytes, len > 0, len <= 300 else { return false }
  let buffer = UnsafeBufferPointer(start: bytes, count: Int(len))
  guard let path = String(bytes: buffer, encoding: .utf8) else { return false }
  return MobileLiveActivityBridge.shared.intakeLiveDeepLink(path)
}
