import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

public let alookHomeWidgetKind = "AlookHomeWidget"
public let alookHomeWidgetDefaultsKey = "alook.mobilePush.homeWidgetSnapshot.v1"
public let alookHomeWidgetMaxStoredBytes = 2048

public enum AlookHomeWidgetAuthState: String, Codable, Equatable, Sendable {
  case signedIn = "signed_in"
  case signedOut = "signed_out"
}

public struct AlookHomeWidgetSnapshot: Codable, Equatable, Sendable {
  public let authState: AlookHomeWidgetAuthState
  public let viewerUserId: String?
  public let state: AlookLiveStatusContentState?
  public let savedAtMs: Int64

  public init(
    authState: AlookHomeWidgetAuthState,
    viewerUserId: String?,
    state: AlookLiveStatusContentState?,
    savedAtMs: Int64
  ) {
    self.authState = authState
    self.viewerUserId = viewerUserId
    self.state = state
    self.savedAtMs = savedAtMs
  }
}

public enum AlookHomeWidgetDisplayMode: Equatable, Sendable {
  case signedOut
  case empty
  case active(AlookLiveStatusContentState)
}

public func alookHomeWidgetResolveDisplayMode(
  _ snapshot: AlookHomeWidgetSnapshot?
) -> AlookHomeWidgetDisplayMode {
  guard let snapshot, snapshot.authState == .signedIn else {
    return .signedOut
  }
  guard let state = snapshot.state else {
    return .empty
  }
  let isEmpty = state.phase == "ended"
    || (state.liveCount == 0 && state.tasksCount == 0 && state.needsYouCount == 0)
  return isEmpty ? .empty : .active(state)
}

public func alookHomeWidgetPrimaryDeepLink(_ mode: AlookHomeWidgetDisplayMode) -> URL {
  if case .active(let state) = mode, let first = state.items.first {
    return alookLiveStatusDeepLinkURL(first.deepLink)
  }
  return alookLiveStatusDeepLinkURL(alookOpenTasksPanelDeepLink)
}

public final class AlookHomeWidgetStore: @unchecked Sendable {
  public static let shared = AlookHomeWidgetStore()

  private let lock = NSLock()
  private let defaults: UserDefaults?
  private let nowMs: () -> Int64
  private let reloadHandler: () -> Void

  public init(
    defaults: UserDefaults? = UserDefaults(suiteName: alookLiveStatusAppGroupId),
    nowMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
    reloadHandler: @escaping () -> Void = {
      #if canImport(WidgetKit)
      WidgetCenter.shared.reloadTimelines(ofKind: alookHomeWidgetKind)
      #endif
    }
  ) {
    self.defaults = defaults
    self.nowMs = nowMs
    self.reloadHandler = reloadHandler
  }

  public func read() -> AlookHomeWidgetSnapshot? {
    lock.lock()
    defer { lock.unlock() }
    return readUnlocked()
  }

  @discardableResult
  public func write(viewerUserId: String, state: AlookLiveStatusContentState) -> Bool {
    if viewerUserId.isEmpty {
      return clear()
    }
    lock.lock()
    let prev = readUnlocked()
    if let prev, prev.authState == .signedIn, prev.viewerUserId == viewerUserId,
       let prevState = prev.state
    {
      if prevState == state {
        lock.unlock()
        return false
      }
      if state.phase != "ended" && state.revision < prevState.revision {
        lock.unlock()
        return false
      }
    }
    let next = AlookHomeWidgetSnapshot(
      authState: .signedIn,
      viewerUserId: viewerUserId,
      state: state,
      savedAtMs: nowMs()
    )
    guard let data = try? JSONEncoder().encode(next),
          data.count <= alookHomeWidgetMaxStoredBytes
    else {
      lock.unlock()
      return false
    }
    defaults?.set(data, forKey: alookHomeWidgetDefaultsKey)
    lock.unlock()
    reloadHandler()
    return true
  }

  @discardableResult
  public func clear() -> Bool {
    lock.lock()
    let hadData = defaults?.object(forKey: alookHomeWidgetDefaultsKey) != nil
    defaults?.removeObject(forKey: alookHomeWidgetDefaultsKey)
    lock.unlock()
    if hadData {
      reloadHandler()
    }
    return hadData
  }

  private func readUnlocked() -> AlookHomeWidgetSnapshot? {
    guard let data = defaults?.data(forKey: alookHomeWidgetDefaultsKey),
          data.count <= alookHomeWidgetMaxStoredBytes,
          let decoded = try? JSONDecoder().decode(AlookHomeWidgetSnapshot.self, from: data)
    else { return nil }
    if decoded.authState == .signedOut {
      return nil
    }
    if let state = decoded.state {
      let valid = state.version == 1
        && state.revision > 0
        && state.liveCount >= 0
        && state.tasksCount >= 0
        && state.needsYouCount >= 0
        && state.needsYouCount <= state.tasksCount
        && (state.phase == "active" || state.phase == "ended")
        && state.liveBots.count <= alookLiveStatusMaxLiveBots
        && state.items.count <= alookLiveStatusMaxItems
        && state.items.allSatisfy { alookIsValidLiveStatusDeepLink($0.deepLink) }
      guard valid else { return nil }
    }
    return decoded
  }
}
