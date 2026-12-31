import Foundation
import ObjectiveC
import Tauri
import UIKit
import UserNotifications
import WebKit

private let mobilePushSafeId = try! NSRegularExpression(
  pattern: "^[A-Za-z0-9_-]{1,128}$"
)

func mobilePushValidTargetId(_ value: String) -> Bool {
  let range = NSRange(value.startIndex..<value.endIndex, in: value)
  return mobilePushSafeId.firstMatch(in: value, range: range)?.range == range
}

func mobilePushParsePositiveSeq(_ value: Any?) -> Int? {
  guard let value = value else { return nil }
  if let number = value as? NSNumber {
    if CFGetTypeID(number) == CFBooleanGetTypeID() { return nil }
    let doubleValue = number.doubleValue
    let intValue = number.intValue
    guard doubleValue.isFinite, doubleValue == Double(intValue), intValue > 0 else { return nil }
    return intValue
  }
  if let text = value as? String {
    guard !text.isEmpty, text.first != "0", text.allSatisfy({ $0.isASCII && $0.isNumber }),
          let parsed = Int(text), parsed > 0
    else { return nil }
    return parsed
  }
  return nil
}

struct MobilePushRoute: Codable, Equatable {
  let notificationId: String
  let messageId: String
  let targetId: String
  let viewerUserId: String?
  let targetKind: String?
  let serverId: String?
  let seq: Int?
  let deepLinkPath: String?

  init(
    notificationId: String,
    messageId: String,
    targetId: String,
    viewerUserId: String? = nil,
    targetKind: String? = nil,
    serverId: String? = nil,
    seq: Int? = nil,
    deepLinkPath: String? = nil
  ) {
    self.notificationId = notificationId
    self.messageId = messageId
    self.targetId = targetId
    self.viewerUserId = viewerUserId
    self.targetKind = targetKind
    self.serverId = serverId
    self.seq = seq
    self.deepLinkPath = deepLinkPath
  }

  static func create(
    notificationId: String?,
    messageId: String?,
    targetId: String?,
    viewerUserId: String? = nil,
    targetKind: String? = nil,
    serverId: String? = nil,
    seq: Int? = nil,
    deepLinkPath: String? = nil
  ) -> MobilePushRoute? {
    guard let notificationId = notificationId,
          let messageId = messageId,
          let targetId = targetId,
          let uuid = UUID(uuidString: notificationId),
          uuid.uuidString.lowercased() == notificationId.lowercased(),
          matchesSafeId(messageId),
          matchesSafeId(targetId),
          viewerUserId == nil || matchesSafeId(viewerUserId!),
          targetKind == nil || mobilePushValidTargetKind(targetKind!),
          !(targetKind == "dm" && serverId != nil),
          serverId == nil || matchesSafeId(serverId!),
          seq == nil || seq! > 0,
          deepLinkPath == nil || alookIsValidLiveStatusDeepLink(deepLinkPath!)
    else { return nil }
    return MobilePushRoute(
      notificationId: uuid.uuidString.lowercased(),
      messageId: messageId,
      targetId: targetId,
      viewerUserId: viewerUserId,
      targetKind: targetKind,
      serverId: serverId,
      seq: seq,
      deepLinkPath: deepLinkPath
    )
  }

  static func from(_ values: [AnyHashable: Any]) -> MobilePushRoute? {
    let viewerUserId = values["viewerUserId"]
    guard viewerUserId == nil || viewerUserId is String else { return nil }
    let targetKind = values["targetKind"]
    guard targetKind == nil || targetKind is String else { return nil }
    let serverId = values["serverId"]
    guard serverId == nil || serverId is String else { return nil }
    let rawDeepLink = values["deepLinkPath"]
    guard rawDeepLink == nil || rawDeepLink is String else { return nil }
    let rawSeq = values["seq"]
    let parsedSeq: Int?
    if rawSeq == nil {
      parsedSeq = nil
    } else {
      guard let validSeq = mobilePushParsePositiveSeq(rawSeq) else { return nil }
      parsedSeq = validSeq
    }
    return create(
      notificationId: values["notificationId"] as? String,
      messageId: values["messageId"] as? String,
      targetId: values["targetId"] as? String,
      viewerUserId: viewerUserId as? String,
      targetKind: targetKind as? String,
      serverId: serverId as? String,
      seq: parsedSeq,
      deepLinkPath: rawDeepLink as? String
    )
  }

  private static func matchesSafeId(_ value: String) -> Bool {
    mobilePushValidTargetId(value)
  }
}

func mobilePushDeliveredNotificationIdentifiersForId(
  notificationId: String,
  delivered: [(String, [AnyHashable: Any])]
) -> [String] {
  guard let uuid = UUID(uuidString: notificationId),
        uuid.uuidString.lowercased() == notificationId.lowercased()
  else { return [] }
  let normalized = uuid.uuidString.lowercased()
  return delivered.compactMap { identifier, userInfo in
    if identifier.lowercased() == normalized {
      return identifier
    }
    if MobilePushRoute.from(userInfo)?.notificationId == normalized {
      return identifier
    }
    return nil
  }
}

func mobilePushDeliveredNotificationIdentifiers(
  viewerUserId: String,
  targetId: String,
  delivered: [(String, [AnyHashable: Any])]
) -> [String] {
  guard mobilePushValidTargetId(viewerUserId),
        mobilePushValidTargetId(targetId)
  else { return [] }
  return delivered.compactMap { identifier, userInfo in
    guard let route = MobilePushRoute.from(userInfo),
          route.viewerUserId == viewerUserId,
          route.targetId == targetId
    else { return nil }
    return identifier
  }
}

func mobilePushDeliveredNotificationIdentifiersForViewer(
  viewerUserId: String,
  delivered: [(String, [AnyHashable: Any])]
) -> [String] {
  guard mobilePushValidTargetId(viewerUserId) else { return [] }
  return delivered.compactMap { identifier, userInfo in
    guard let route = MobilePushRoute.from(userInfo),
          route.viewerUserId == viewerUserId
    else { return nil }
    return identifier
  }
}

struct MobilePushRegistrationState: Equatable {
  let currentToken: String?
  let acknowledgedToken: String?

  init(currentToken: String? = nil, acknowledgedToken: String? = nil) {
    self.currentToken = currentToken
    self.acknowledgedToken = acknowledgedToken
  }

  func withCurrentToken(_ token: String) -> MobilePushRegistrationState {
    token == currentToken ? self : .init(
      currentToken: token,
      acknowledgedToken: acknowledgedToken
    )
  }

  func acknowledging(_ token: String) -> MobilePushRegistrationState {
    .init(
      currentToken: currentToken,
      acknowledgedToken: token
    )
  }

  var previousToken: String? {
    acknowledgedToken == currentToken ? nil : acknowledgedToken
  }
}

let mobilePushActivationTtlMs: Int64 = 60_000

func mobilePushActivationIsFresh(savedAtMs: Int64, nowMs: Int64) -> Bool {
  savedAtMs > 0 && nowMs >= savedAtMs && (nowMs - savedAtMs) <= mobilePushActivationTtlMs
}

private struct StoredPendingActivation: Codable, Equatable {
  let notificationId: String
  let messageId: String
  let targetId: String
  let viewerUserId: String?
  let targetKind: String?
  let serverId: String?
  let seq: Int?
  let deepLinkPath: String?
  let savedAtMs: Int64?

  init(route: MobilePushRoute, savedAtMs: Int64) {
    self.notificationId = route.notificationId
    self.messageId = route.messageId
    self.targetId = route.targetId
    self.viewerUserId = route.viewerUserId
    self.targetKind = route.targetKind
    self.serverId = route.serverId
    self.seq = route.seq
    self.deepLinkPath = route.deepLinkPath
    self.savedAtMs = savedAtMs
  }

  var route: MobilePushRoute? {
    MobilePushRoute.create(
      notificationId: notificationId,
      messageId: messageId,
      targetId: targetId,
      viewerUserId: viewerUserId,
      targetKind: targetKind,
      serverId: serverId,
      seq: seq,
      deepLinkPath: deepLinkPath
    )
  }
}

final class MobilePushStore {
  private let defaults: UserDefaults
  private let sharedDefaults: UserDefaults
  private let nowMs: () -> Int64
  private let lock = NSLock()
  private var currentToken: String?

  init(
    defaults: UserDefaults = .standard,
    sharedDefaults: UserDefaults? = nil,
    nowMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
  ) {
    self.defaults = defaults
    if let sharedDefaults {
      self.sharedDefaults = sharedDefaults
    } else if defaults === UserDefaults.standard,
              let group = UserDefaults(suiteName: alookLiveStatusAppGroupId) {
      self.sharedDefaults = group
    } else {
      self.sharedDefaults = defaults
    }
    self.nowMs = nowMs
    defaults.removeObject(forKey: Keys.currentToken)
    if self.sharedDefaults !== defaults,
       self.sharedDefaults.data(forKey: Keys.dismissalLedger) == nil,
       let legacy = defaults.data(forKey: Keys.dismissalLedger) {
      self.sharedDefaults.set(legacy, forKey: Keys.dismissalLedger)
      defaults.removeObject(forKey: Keys.dismissalLedger)
    }
  }

  func installationId() -> String {
    lock.lock()
    defer { lock.unlock() }
    if let existing = defaults.string(forKey: Keys.installationId) { return existing }
    let created = UUID().uuidString.lowercased()
    defaults.set(created, forKey: Keys.installationId)
    return created
  }

  func registration() -> MobilePushRegistrationState {
    lock.lock()
    defer { lock.unlock() }
    return unlockedRegistration()
  }

  @discardableResult
  func updateCurrentToken(_ token: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard token.utf8.count >= 16, token.utf8.count <= 4096 else { return false }
    let current = unlockedRegistration()
    let next = current.withCurrentToken(token)
    guard next != current else { return false }
    currentToken = next.currentToken
    return true
  }

  func acknowledge(_ token: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard token.utf8.count >= 16, token.utf8.count <= 4096 else { return false }
    let current = unlockedRegistration()
    let next = current.acknowledging(token)
    defaults.set(next.acknowledgedToken, forKey: Keys.acknowledgedToken)
    return true
  }

  func saveActivation(_ route: MobilePushRoute) {
    lock.lock()
    defer { lock.unlock() }
    let now = nowMs()
    var queue = readPendingUnlocked(now: now)
    queue.removeAll { $0.notificationId == route.notificationId }
    queue.append(StoredPendingActivation(route: route, savedAtMs: now))
    if queue.count > Self.maxPendingActivations {
      queue = Array(queue.suffix(Self.maxPendingActivations))
    }
    writePendingUnlocked(queue)
  }

  func peekActivation() -> MobilePushRoute? {
    lock.lock()
    defer { lock.unlock() }
    let queue = readPendingUnlocked(now: nowMs())
    return queue.reduce(nil as StoredPendingActivation?) { best, item in
      best == nil || (item.savedAtMs ?? 0) >= (best?.savedAtMs ?? -1) ? item : best
    }?.route
  }

  @discardableResult
  func ackActivation(_ notificationId: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let normalized = notificationId.lowercased()
    var queue = readPendingUnlocked(now: nowMs())
    let before = queue.count
    queue.removeAll { $0.notificationId == normalized }
    guard queue.count != before else { return false }
    writePendingUnlocked(queue)
    return true
  }

  func clearViewerPending(_ viewerUserId: String) {
    lock.lock()
    defer { lock.unlock() }
    let now = nowMs()
    var queue = readPendingUnlocked(now: now)
    let before = queue.count
    queue.removeAll { $0.viewerUserId == viewerUserId }
    if queue.count != before {
      writePendingUnlocked(queue)
    }
    var ledger = readDismissalLedgerUnlocked(now: now)
    let beforeLedger = ledger.count
    ledger.removeAll { $0.viewerUserId == viewerUserId }
    if ledger.count != beforeLedger { writeDismissalLedgerUnlocked(ledger) }
  }

  func recordDismissal(_ dismissal: MobilePushDismissal) {
    lock.lock()
    defer { lock.unlock() }
    let now = nowMs()
    let current = readDismissalLedgerUnlocked(now: now)
    let next = pushDismissalLedgerRecord(current, dismissal: dismissal, nowMs: now)
    if next != current { writeDismissalLedgerUnlocked(next) }
  }

  func shouldSuppressAlert(_ route: MobilePushRoute) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let now = nowMs()
    return pushDismissalLedgerShouldSuppressAlert(readDismissalLedgerUnlocked(now: now), route: route, nowMs: now)
  }

  private func readDismissalLedgerUnlocked(now: Int64) -> [PushDismissalLedgerEntry] {
    guard let data = sharedDefaults.data(forKey: Keys.dismissalLedger) else { return [] }
    guard let decoded = try? JSONDecoder().decode([PushDismissalLedgerEntry].self, from: data) else {
      writeDismissalLedgerUnlocked([])
      return []
    }
    let (live, pruned) = pushDismissalLedgerPrune(decoded, nowMs: now)
    if pruned { writeDismissalLedgerUnlocked(live) }
    return live
  }

  private func writeDismissalLedgerUnlocked(_ entries: [PushDismissalLedgerEntry]) {
    if entries.isEmpty {
      sharedDefaults.removeObject(forKey: Keys.dismissalLedger)
    } else if let encoded = try? JSONEncoder().encode(entries) {
      sharedDefaults.set(encoded, forKey: Keys.dismissalLedger)
    }
    if sharedDefaults !== defaults {
      defaults.removeObject(forKey: Keys.dismissalLedger)
    }
  }

  private func readPendingUnlocked(now: Int64) -> [StoredPendingActivation] {
    var queue: [StoredPendingActivation] = []
    var pruned = false
    if let data = defaults.data(forKey: Keys.pendingActivations) {
      if let decoded = try? JSONDecoder().decode([StoredPendingActivation].self, from: data) {
        for item in decoded {
          guard let savedAtMs = item.savedAtMs,
                let route = item.route,
                mobilePushActivationIsFresh(savedAtMs: savedAtMs, nowMs: now)
          else {
            pruned = true
            continue
          }
          queue.append(StoredPendingActivation(route: route, savedAtMs: savedAtMs))
        }
      } else {
        pruned = true
      }
    }
    let hasLegacyScalar = defaults.object(forKey: Keys.pendingNotificationId) != nil
      || defaults.object(forKey: Keys.pendingMessageId) != nil
      || defaults.object(forKey: Keys.pendingTargetId) != nil
      || defaults.object(forKey: Keys.pendingViewerUserId) != nil
    let bounded = Array(queue.suffix(Self.maxPendingActivations))
    if pruned || hasLegacyScalar || bounded.count != queue.count {
      writePendingUnlocked(bounded)
    }
    return bounded
  }

  private func writePendingUnlocked(_ entries: [StoredPendingActivation]) {
    defaults.removeObject(forKey: Keys.pendingNotificationId)
    defaults.removeObject(forKey: Keys.pendingMessageId)
    defaults.removeObject(forKey: Keys.pendingTargetId)
    defaults.removeObject(forKey: Keys.pendingViewerUserId)
    if entries.isEmpty {
      defaults.removeObject(forKey: Keys.pendingActivations)
    } else if let encoded = try? JSONEncoder().encode(entries) {
      defaults.set(encoded, forKey: Keys.pendingActivations)
    }
  }

  private func unlockedRegistration() -> MobilePushRegistrationState {
    MobilePushRegistrationState(
      currentToken: currentToken,
      acknowledgedToken: defaults.string(forKey: Keys.acknowledgedToken)
    )
  }

  private static let maxPendingActivations = 32

  private enum Keys {
    static let installationId = "alook.mobilePush.installationId"
    static let currentToken = "alook.mobilePush.currentToken"
    static let acknowledgedToken = "alook.mobilePush.acknowledgedToken"
    static let pendingActivations = "alook.mobilePush.pendingActivations"
    static let dismissalLedger = "alook.mobilePush.dismissalLedger"
    static let pendingNotificationId = "alook.mobilePush.pendingNotificationId"
    static let pendingMessageId = "alook.mobilePush.pendingMessageId"
    static let pendingTargetId = "alook.mobilePush.pendingTargetId"
    static let pendingViewerUserId = "alook.mobilePush.pendingViewerUserId"
  }
}

func mobilePushPresentationScript(_ route: MobilePushRoute) -> String? {
  guard let viewer = route.viewerUserId,
        let data = try? JSONSerialization.data(withJSONObject: ["viewerUserId": viewer, "targetId": route.targetId]),
        let identity = String(data: data, encoding: .utf8)
  else { return nil }
  return "(()=>{try{return window.alookNativeNotificationPresentationV1?.(\(identity))===true?'suppress':'present'}catch{return 'present'}})()"
}

final class MobilePushPresentationCompletion: @unchecked Sendable {
  private let lock = NSLock()
  private var completion: (@Sendable (UNNotificationPresentationOptions) -> Void)?
  private var deadline: DispatchWorkItem?

  init(_ completion: @escaping @Sendable (UNNotificationPresentationOptions) -> Void) {
    self.completion = completion
    let deadline = DispatchWorkItem { [weak self] in self?.finish(suppress: false) }
    self.deadline = deadline
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + .milliseconds(500), execute: deadline)
  }

  @discardableResult
  func finish(suppress: Bool) -> Bool {
    lock.lock()
    let callback = completion
    completion = nil
    let timeout = deadline
    deadline = nil
    lock.unlock()
    guard let callback else { return false }
    timeout?.cancel()
    callback(suppress ? [] : [.banner, .list, .sound])
    return true
  }

  deinit { finish(suppress: false) }
}

private final class MobilePushNotificationHandler: NSObject, UNUserNotificationCenterDelegate {
  var previousDelegate: UNUserNotificationCenterDelegate?

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping @Sendable (UNNotificationPresentationOptions) -> Void
  ) {
    guard let route = MobilePushRoute.from(notification.request.content.userInfo) else {
      if let previous = previousDelegate,
         previous.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:)))
      {
        previous.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: completionHandler)
      } else {
        completionHandler([.banner, .list, .sound])
      }
      return
    }
    if MobilePushBridge.shared.store.shouldSuppressAlert(route) {
      completionHandler([])
      return
    }
    guard let script = mobilePushPresentationScript(route) else {
      completionHandler([.banner, .list, .sound])
      return
    }
    let decision = MobilePushPresentationCompletion(completionHandler)
    DispatchQueue.main.async {
      guard let webview = MobilePushBridge.shared.plugin?.presentationWebview else {
        decision.finish(suppress: false)
        return
      }
      webview.evaluateJavaScript(script) { result, error in
        decision.finish(suppress: error == nil && (result as? String) == "suppress")
      }
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    guard let route = MobilePushRoute.from(response.notification.request.content.userInfo) else {
      if let previous = previousDelegate,
         previous.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:)))
      {
        previous.userNotificationCenter?(center, didReceive: response, withCompletionHandler: completionHandler)
      } else {
        completionHandler()
      }
      return
    }
    defer { completionHandler() }
    MobilePushBridge.shared.acceptActivation(route)
  }
}

final class MobilePushBridge {
  static let shared = MobilePushBridge()

  let store = MobilePushStore()
  private let notificationHandler = MobilePushNotificationHandler()
  weak var plugin: MobilePushPlugin?

  func installNotificationDelegate() {
    let center = UNUserNotificationCenter.current()
    if let existing = center.delegate, existing !== notificationHandler {
      notificationHandler.previousDelegate = existing
    }
    center.delegate = notificationHandler
  }

  func acceptDeviceToken(_ data: Data) {
    let token = data.map { String(format: "%02x", $0) }.joined()
    if store.updateCurrentToken(token) { plugin?.signal() }
  }

  func acceptRegistrationFailure() {
    plugin?.signal()
  }

  func acceptActivation(_ route: MobilePushRoute) {
    store.saveActivation(route)
    plugin?.signal()
  }

  func handleSilentDismissal(
    _ dismissal: MobilePushDismissal,
    completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    let done = MobilePushBackgroundFetchCompletion(completionHandler)
    store.recordDismissal(dismissal)
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { delivered in
      let items = delivered.map {
        ($0.request.identifier, $0.request.content.userInfo, Int64($0.date.timeIntervalSince1970 * 1000))
      }
      let ids = mobilePushDeliveredNotificationIdentifiersForDismissal(dismissal: dismissal, delivered: items)
      if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
      done.finish(.newData)
    }
  }
}

enum MobilePushDelegateHooks {
  private static let lock = NSLock()
  private static var installedClasses = Set<String>()
  private static var retainedDelegates: [UIApplicationDelegate] = []
  private static var launchObserver: NSObjectProtocol?

  private static func currentApplicationDelegate() -> UIApplicationDelegate? {
    guard let app = UIApplication.perform(#selector(getter: UIApplication.shared))?
      .takeUnretainedValue() as? UIApplication
    else { return nil }
    return app.delegate
  }

  static func installOnLaunch(
    notificationCenter: NotificationCenter = .default,
    hasDelegate: () -> Bool = { MobilePushDelegateHooks.currentApplicationDelegate() != nil },
    installHook: @escaping () -> Void = { MobilePushDelegateHooks.install() }
  ) {
    if hasDelegate() {
      installHook()
      return
    }
    lock.lock()
    if launchObserver != nil {
      lock.unlock()
      return
    }
    launchObserver = notificationCenter.addObserver(
      forName: UIApplication.didFinishLaunchingNotification,
      object: nil,
      queue: nil
    ) { _ in
      lock.lock()
      let token = launchObserver
      launchObserver = nil
      lock.unlock()
      if let token {
        notificationCenter.removeObserver(token)
      }
      if Thread.isMainThread {
        installHook()
      } else {
        DispatchQueue.main.sync(execute: installHook)
      }
    }
    lock.unlock()
  }

  static func resetLaunchObserverForTesting(notificationCenter: NotificationCenter = .default) {
    lock.lock()
    let token = launchObserver
    launchObserver = nil
    lock.unlock()
    if let token {
      notificationCenter.removeObserver(token)
    }
  }

  static func install() {
    if !Thread.isMainThread {
      DispatchQueue.main.async { install() }
      return
    }
    guard let delegate = UIApplication.shared.delegate,
          let delegateClass = object_getClass(delegate)
    else { return }
    let className = NSStringFromClass(delegateClass)
    lock.lock()
    defer { lock.unlock() }
    guard installedClasses.insert(className).inserted else { return }
    installDeviceToken(on: delegateClass)
    installFailure(on: delegateClass)
    installRemoteNotification(on: delegateClass)
    refreshDelegateSelectorCache(
      current: { UIApplication.shared.delegate },
      assign: { UIApplication.shared.delegate = $0 },
      expected: delegate,
      retain: { retainedDelegates.append($0) }
    )
  }

  static func refreshDelegateSelectorCache<Delegate: AnyObject>(
    current: () -> Delegate?,
    assign: (Delegate?) -> Void,
    expected: Delegate,
    retain: (Delegate) -> Void
  ) {
    guard current() === expected else { return }
    retain(expected)
    assign(nil)
    assign(expected)
  }

  private static func installDeviceToken(on delegateClass: AnyClass) {
    let selector = #selector(
      UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:)
    )
    typealias Callback = @convention(c) (AnyObject, Selector, UIApplication, NSData) -> Void
    let original = class_getInstanceMethod(delegateClass, selector)
      .map { unsafeBitCast(method_getImplementation($0), to: Callback.self) }
    let block: @convention(block) (AnyObject, UIApplication, NSData) -> Void = {
      receiver, application, token in
      original?(receiver, selector, application, token)
      MobilePushBridge.shared.acceptDeviceToken(token as Data)
    }
    let implementation = imp_implementationWithBlock(block)
    let encoding = class_getInstanceMethod(delegateClass, selector)
      .flatMap { method_getTypeEncoding($0) }
    addOrReplace(
      selector,
      on: delegateClass,
      implementation: implementation,
      encoding: encoding
    )
  }

  private static func installFailure(on delegateClass: AnyClass) {
    let selector = #selector(
      UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:)
    )
    typealias Callback = @convention(c) (AnyObject, Selector, UIApplication, NSError) -> Void
    let original = class_getInstanceMethod(delegateClass, selector)
      .map { unsafeBitCast(method_getImplementation($0), to: Callback.self) }
    let block: @convention(block) (AnyObject, UIApplication, NSError) -> Void = {
      receiver, application, error in
      original?(receiver, selector, application, error)
      MobilePushBridge.shared.acceptRegistrationFailure()
    }
    let implementation = imp_implementationWithBlock(block)
    let encoding = class_getInstanceMethod(delegateClass, selector)
      .flatMap { method_getTypeEncoding($0) }
    addOrReplace(
      selector,
      on: delegateClass,
      implementation: implementation,
      encoding: encoding
    )
  }

  private static func installRemoteNotification(on delegateClass: AnyClass) {
    let selector = #selector(UIApplicationDelegate.application(_:didReceiveRemoteNotification:fetchCompletionHandler:))
    typealias CompletionBlock = @convention(block) (UIBackgroundFetchResult) -> Void
    typealias Callback = @convention(c) (AnyObject, Selector, UIApplication, NSDictionary, CompletionBlock) -> Void
    let method = class_getInstanceMethod(delegateClass, selector)
    let original = method.map { unsafeBitCast(method_getImplementation($0), to: Callback.self) }
    let block: @convention(block) (AnyObject, UIApplication, NSDictionary, @escaping CompletionBlock) -> Void = {
      receiver, application, userInfo, completionHandler in
      let map = userInfo as? [AnyHashable: Any] ?? [:]
      if (map["kind"] as? String) == "dismiss" {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if let dismissal = MobilePushDismissal.from(map, fallbackNowMs: nowMs) {
          MobilePushBridge.shared.handleSilentDismissal(dismissal, completionHandler: completionHandler)
        } else {
          completionHandler(.noData)
        }
        return
      }
      if let original {
        original(receiver, selector, application, userInfo, completionHandler)
      } else {
        completionHandler(.noData)
      }
    }
    addOrReplace(
      selector,
      on: delegateClass,
      implementation: imp_implementationWithBlock(block),
      encoding: method.flatMap { method_getTypeEncoding($0) },
      fallbackEncoding: "v@:@@@?"
    )
  }

  private static func addOrReplace(
    _ selector: Selector,
    on delegateClass: AnyClass,
    implementation: IMP,
    encoding: UnsafePointer<CChar>?,
    fallbackEncoding: String = "v@:@@"
  ) {
    let added: Bool
    if let encoding = encoding {
      added = class_addMethod(delegateClass, selector, implementation, encoding)
    } else {
      added = fallbackEncoding.withCString {
        class_addMethod(delegateClass, selector, implementation, $0)
      }
    }
    if !added, let method = class_getInstanceMethod(delegateClass, selector) {
      method_setImplementation(method, implementation)
    }
  }
}

private struct PermissionResponse: Encodable {
  let permissionState: String
}

private struct RegistrationSnapshot: Encodable {
  let installationId: String
  let platform: String
  let providerEnvironment: String
  let providerToken: String?
  let previousProviderToken: String?
  let appVersion: String?
  let capabilities: [String]?
  let liveActivityStartToken: String?
  let liveActivityPushToken: String?
  let promotedNotificationsEnabled: Bool?
}

private struct SyncLiveStatusArgs: Decodable {
  let viewerUserId: String
  let snapshotJson: String
}

private struct CacheLiveStatusAvatarArgs: Decodable {
  let viewerUserId: String
  let avatarUrl: String
  let dataBase64: String
}

private struct AcknowledgeRegistrationArgs: Decodable {
  let providerToken: String
}

private struct AckActivationArgs: Decodable {
  let notificationId: String
}

private struct DismissNotificationArgs: Decodable {
  let notificationId: String
}

private struct DismissConversationArgs: Decodable {
  let viewerUserId: String
  let targetId: String
}

private struct ClearViewerArgs: Decodable {
  let viewerUserId: String
}

private struct ListenArgs: Decodable {
  let channel: Channel
}

private struct UnlistenArgs: Decodable {
  let registrationId: UInt64
}

private struct SetBadgeCountArgs: Decodable {
  let count: Int
  let hasUnread: Bool
}

private struct TriggerHapticArgs: Decodable {
  let style: String
}

enum MobilePushIosHapticKind: Equatable {
  case impactLight
  case impactMedium
  case selection
  case notificationSuccess
  case notificationWarning
  case notificationError
}

func mobilePushIosHapticKind(style: String) -> MobilePushIosHapticKind? {
  switch style {
  case "light":
    return .impactLight
  case "medium":
    return .impactMedium
  case "selection":
    return .selection
  case "success":
    return .notificationSuccess
  case "warning":
    return .notificationWarning
  case "error":
    return .notificationError
  default:
    return nil
  }
}

func mobilePushIosBadgeCount(count: Int, hasUnread _: Bool) -> Int {
  max(0, min(count, 9999))
}

func mobilePushShouldUpgradeBadgeAuthorization(
  status: UNAuthorizationStatus,
  badgeSetting: UNNotificationSetting,
  alreadyAttempted: Bool
) -> Bool {
  guard !alreadyAttempted else { return false }
  switch status {
  case .authorized, .ephemeral, .provisional:
    return badgeSetting != .enabled
  default:
    return false
  }
}

final class MobilePushBadgeSequence {
  private let lock = NSLock()
  private var latestSeq: UInt64 = 0

  func next() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    latestSeq &+= 1
    return latestSeq
  }

  func isCurrent(_ seq: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return seq == latestSeq
  }

  func runIfCurrent(
    _ seq: UInt64,
    apply: (@escaping () -> Void) -> Void,
    resolve: @escaping () -> Void
  ) {
    guard isCurrent(seq) else {
      resolve()
      return
    }
    apply(resolve)
  }
}

final class MobilePushPlugin: Plugin {
  private let bridge = MobilePushBridge.shared
  private let listenerLock = NSLock()
  private let badgeSequence = MobilePushBadgeSequence()
  private var listener: Channel?
  private var badgeUpgradeAttempted = false
  private var lifecycleObserver: NSObjectProtocol?
  weak var presentationWebview: WKWebView?

  override public func load(webview: WKWebView) {
    super.load(webview: webview)
    presentationWebview = webview
  }

  override init() {
    super.init()
    bridge.plugin = self
    bridge.installNotificationDelegate()
    MobileLiveActivityBridge.shared.onTokensChanged = { [weak self] in self?.signal() }
    MobileLiveActivityBridge.shared.startObservingTokens()
    let attachHooks = {
      MobilePushDelegateHooks.install()
      UIApplication.shared.registerForRemoteNotifications()
    }
    if Thread.isMainThread {
      attachHooks()
    } else {
      DispatchQueue.main.async(execute: attachHooks)
    }
    lifecycleObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didBecomeActiveNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      UIApplication.shared.registerForRemoteNotifications()
      self?.signal()
    }
  }

  deinit {
    if let lifecycleObserver = lifecycleObserver {
      NotificationCenter.default.removeObserver(lifecycleObserver)
    }
  }

  @objc override public func checkPermissions(_ invoke: Invoke) {
    UNUserNotificationCenter.current().getNotificationSettings { settings in
      invoke.resolve(PermissionResponse(permissionState: self.permissionState(settings)))
    }
  }

  @objc override public func requestPermissions(_ invoke: Invoke) {
    UNUserNotificationCenter.current().requestAuthorization(
      options: [.alert, .sound, .badge]
    ) { _, error in
      guard error == nil else {
        invoke.reject("Notification permission is unavailable", code: "permission_unavailable")
        return
      }
      DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
      self.checkPermissions(invoke)
    }
  }

  @objc public func snapshot(_ invoke: Invoke) {
    let registration = bridge.store.registration()
    if registration.currentToken == nil {
      DispatchQueue.main.async {
        MobilePushDelegateHooks.install()
        UIApplication.shared.registerForRemoteNotifications()
      }
    }
    let liveTokens = MobileLiveActivityBridge.shared.currentTokens()
    invoke.resolve(RegistrationSnapshot(
      installationId: bridge.store.installationId(),
      platform: "ios",
      providerEnvironment: providerEnvironment(),
      providerToken: registration.currentToken,
      previousProviderToken: registration.previousToken,
      appVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
      capabilities: MobileLiveActivityBridge.shared.capabilities(),
      liveActivityStartToken: liveTokens.startToken,
      liveActivityPushToken: liveTokens.pushToken,
      promotedNotificationsEnabled: nil
    ))
  }

  @objc public func acknowledgeRegistration(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(AcknowledgeRegistrationArgs.self)
      guard bridge.store.acknowledge(args.providerToken) else {
        invoke.reject("Registration token changed", code: "stale_token")
        return
      }
      invoke.resolve()
    } catch {
      invoke.reject("Registration acknowledgement is invalid", code: "invalid_request")
    }
  }

  @objc public func peekActivation(_ invoke: Invoke) {
    guard let activation = bridge.store.peekActivation() else {
      invoke.resolve()
      return
    }
    invoke.resolve(activation)
  }

  @objc public func ackActivation(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(AckActivationArgs.self)
      guard MobilePushRoute.create(
        notificationId: args.notificationId,
        messageId: "message",
        targetId: "target"
      ) != nil else {
        invoke.reject("Notification acknowledgement is invalid", code: "invalid_request")
        return
      }
      bridge.store.ackActivation(args.notificationId)
      invoke.resolve()
    } catch {
      invoke.reject("Notification acknowledgement is invalid", code: "invalid_request")
    }
  }

  @objc public func dismissNotification(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(DismissNotificationArgs.self)
      guard MobilePushRoute.create(
        notificationId: args.notificationId,
        messageId: "message",
        targetId: "target"
      ) != nil else {
        invoke.reject("Notification dismissal is invalid", code: "invalid_request")
        return
      }
      let center = UNUserNotificationCenter.current()
      center.getDeliveredNotifications { delivered in
        let identifiers = mobilePushDeliveredNotificationIdentifiersForId(
          notificationId: args.notificationId,
          delivered: delivered.map {
            ($0.request.identifier, $0.request.content.userInfo)
          }
        )
        let targets = identifiers.isEmpty ? [args.notificationId.lowercased()] : identifiers
        center.removeDeliveredNotifications(withIdentifiers: targets)
        invoke.resolve()
      }
    } catch {
      invoke.reject("Notification dismissal is invalid", code: "invalid_request")
    }
  }

  @objc public func dismissConversation(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(DismissConversationArgs.self)
      guard mobilePushValidTargetId(args.viewerUserId),
            mobilePushValidTargetId(args.targetId)
      else {
        invoke.reject("Conversation dismissal is invalid", code: "invalid_request")
        return
      }
      let center = UNUserNotificationCenter.current()
      center.getDeliveredNotifications { delivered in
        let identifiers = mobilePushDeliveredNotificationIdentifiers(
          viewerUserId: args.viewerUserId,
          targetId: args.targetId,
          delivered: delivered.map {
            ($0.request.identifier, $0.request.content.userInfo)
          }
        )
        if !identifiers.isEmpty {
          center.removeDeliveredNotifications(withIdentifiers: identifiers)
        }
        invoke.resolve()
      }
    } catch {
      invoke.reject("Conversation dismissal is invalid", code: "invalid_request")
    }
  }

  @objc public func clearViewer(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(ClearViewerArgs.self)
      guard mobilePushValidTargetId(args.viewerUserId) else {
        invoke.reject("Viewer notification clear is invalid", code: "invalid_request")
        return
      }
      bridge.store.clearViewerPending(args.viewerUserId)
      AlookLiveAvatarCache.shared.clearAll()
      MobileLiveActivityBridge.shared.endAll()
      let center = UNUserNotificationCenter.current()
      center.getDeliveredNotifications { delivered in
        let identifiers = mobilePushDeliveredNotificationIdentifiersForViewer(
          viewerUserId: args.viewerUserId,
          delivered: delivered.map {
            ($0.request.identifier, $0.request.content.userInfo)
          }
        )
        if !identifiers.isEmpty {
          center.removeDeliveredNotifications(withIdentifiers: identifiers)
        }
        invoke.resolve()
      }
    } catch {
      invoke.reject("Viewer notification clear is invalid", code: "invalid_request")
    }
  }

  @objc public func listen(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(ListenArgs.self)
      listenerLock.lock()
      listener = args.channel
      listenerLock.unlock()
      invoke.resolve(args.channel.id)
    } catch {
      invoke.reject("Notification listener is invalid", code: "invalid_request")
    }
  }

  @objc public func unlisten(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(UnlistenArgs.self)
      listenerLock.lock()
      if listener?.id == args.registrationId { listener = nil }
      listenerLock.unlock()
      invoke.resolve()
    } catch {
      invoke.reject("Notification listener is invalid", code: "invalid_request")
    }
  }

  @objc public func retireListener(_ invoke: Invoke) {
    listenerLock.lock()
    listener = nil
    listenerLock.unlock()
    invoke.resolve()
  }

  @objc public func setBadgeCount(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(SetBadgeCountArgs.self)
      let clamped = mobilePushIosBadgeCount(count: args.count, hasUnread: args.hasUnread)
      let seq = badgeSequence.next()
      let center = UNUserNotificationCenter.current()
      let applyBadge = {
        self.badgeSequence.runIfCurrent(
          seq,
          apply: { done in
            if #available(iOS 16.0, *) {
              center.setBadgeCount(clamped) { _ in
                done()
              }
            } else {
              DispatchQueue.main.async {
                if self.badgeSequence.isCurrent(seq) {
                  UIApplication.shared.applicationIconBadgeNumber = clamped
                }
                done()
              }
            }
          },
          resolve: { invoke.resolve() }
        )
      }
      if clamped > 0 {
        upgradeBadgeAuthorizationIfNeeded(center: center, completion: applyBadge)
      } else {
        applyBadge()
      }
    } catch {
      invoke.reject("Unread badge update is invalid", code: "invalid_request")
    }
  }

  @objc public func triggerHaptic(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(TriggerHapticArgs.self)
      guard let kind = mobilePushIosHapticKind(style: args.style) else {
        invoke.reject("Haptic style is invalid", code: "invalid_request")
        return
      }
      DispatchQueue.main.async {
        switch kind {
        case .impactLight:
          let generator = UIImpactFeedbackGenerator(style: .light)
          generator.prepare()
          generator.impactOccurred()
        case .impactMedium:
          let generator = UIImpactFeedbackGenerator(style: .medium)
          generator.prepare()
          generator.impactOccurred()
        case .selection:
          let generator = UISelectionFeedbackGenerator()
          generator.prepare()
          generator.selectionChanged()
        case .notificationSuccess:
          let generator = UINotificationFeedbackGenerator()
          generator.prepare()
          generator.notificationOccurred(.success)
        case .notificationWarning:
          let generator = UINotificationFeedbackGenerator()
          generator.prepare()
          generator.notificationOccurred(.warning)
        case .notificationError:
          let generator = UINotificationFeedbackGenerator()
          generator.prepare()
          generator.notificationOccurred(.error)
        }
        invoke.resolve()
      }
    } catch {
      invoke.reject("Haptic style is invalid", code: "invalid_request")
    }
  }

  @objc public func setDirectReplyToken(_ invoke: Invoke) {
    invoke.resolve()
  }

  @objc public func syncLiveStatus(_ invoke: Invoke) {
    do {
      let args = try invoke.parseArgs(SyncLiveStatusArgs.self)
      MobileLiveActivityBridge.shared.sync(
        viewerUserId: args.viewerUserId,
        snapshotJson: args.snapshotJson
      ) {
        invoke.resolve()
      }
    } catch {
      invoke.reject("Live status update is invalid", code: "invalid_request")
    }
  }

  @objc public func openLiveStatusSettings(_ invoke: Invoke) {
    MobileLiveActivityBridge.shared.openSettings {
      invoke.resolve()
    }
  }

  @objc public func cacheLiveStatusAvatar(_ invoke: Invoke) {
    guard let args = try? invoke.parseArgs(CacheLiveStatusAvatarArgs.self) else {
      invoke.reject("Live status avatar payload is invalid", code: "invalid_request")
      return
    }
    DispatchQueue.global(qos: .utility).async {
      _ = MobileLiveActivityBridge.shared.cacheAvatar(
        viewerUserId: args.viewerUserId, avatarUrl: args.avatarUrl, dataBase64: args.dataBase64
      )
      invoke.resolve()
    }
  }

  private func upgradeBadgeAuthorizationIfNeeded(
    center: UNUserNotificationCenter,
    completion: @escaping () -> Void
  ) {
    listenerLock.lock()
    let attempted = badgeUpgradeAttempted
    listenerLock.unlock()
    if attempted {
      completion()
      return
    }
    center.getNotificationSettings { settings in
      self.listenerLock.lock()
      let shouldUpgrade = mobilePushShouldUpgradeBadgeAuthorization(
        status: settings.authorizationStatus,
        badgeSetting: settings.badgeSetting,
        alreadyAttempted: self.badgeUpgradeAttempted
      )
      if shouldUpgrade {
        self.badgeUpgradeAttempted = true
      }
      self.listenerLock.unlock()
      if shouldUpgrade {
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
          completion()
        }
      } else {
        completion()
      }
    }
  }

  func signal() {
    listenerLock.lock()
    let current = listener
    listenerLock.unlock()
    current?.send([:])
  }

  private func permissionState(_ settings: UNNotificationSettings) -> String {
    switch settings.authorizationStatus {
    case .authorized, .ephemeral, .provisional:
      return "granted"
    case .denied:
      return "denied"
    case .notDetermined:
      return "prompt"
    @unknown default:
      return "prompt"
    }
  }

  private func providerEnvironment() -> String {
    #if DEBUG
    return "sandbox"
    #else
    return "production"
    #endif
  }
}

@_cdecl("alook_mobile_push_install_early_delegate")
func installEarlyDelegate() {
  MobilePushBridge.shared.installNotificationDelegate()
  MobilePushDelegateHooks.installOnLaunch()
}

@_cdecl("init_plugin_mobile_push")
func initPlugin() -> Plugin {
  MobilePushPlugin()
}
