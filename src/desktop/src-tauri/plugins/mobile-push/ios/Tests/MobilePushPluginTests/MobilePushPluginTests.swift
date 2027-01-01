import XCTest
import UIKit
import UserNotifications
@testable import tauri_plugin_mobile_push

final class MobilePushPluginTests: XCTestCase {
  func testPresentationRequiresViewerAndUsesOnlyIdentityInThePureScript() {
    let route = MobilePushRoute(notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e", messageId: "message_1", targetId: "channel_1")
    XCTAssertNil(mobilePushPresentationScript(route))
    let script = mobilePushPresentationScript(MobilePushRoute(notificationId: route.notificationId, messageId: route.messageId, targetId: route.targetId, viewerUserId: "viewer_1"))!
    XCTAssertTrue(script.contains("alookNativeNotificationPresentationV1"))
    XCTAssertTrue(script.contains("===true"))
    XCTAssertFalse(script.contains(route.notificationId))
    XCTAssertFalse(script.contains(route.messageId))
  }

  func testPresentationAuthorizationCompletesOnceAndCancelsFallback() {
    let completed = expectation(description: "one empty completion")
    completed.assertForOverFulfill = true
    let decision = MobilePushPresentationCompletion { options in
      XCTAssertTrue(options.isEmpty)
      completed.fulfill()
    }
    XCTAssertTrue(decision.finish(suppress: true))
    XCTAssertFalse(decision.finish(suppress: false))
    wait(for: [completed], timeout: 1)
  }

  func testPresentationTimeoutUsesNormalOptionsAndRejectsLateAuthorization() {
    let completed = expectation(description: "normal deadline completion")
    completed.assertForOverFulfill = true
    let decision = MobilePushPresentationCompletion { options in
      XCTAssertEqual(options, [.banner, .list, .sound])
      completed.fulfill()
    }
    wait(for: [completed], timeout: 2)
    XCTAssertFalse(decision.finish(suppress: true))
  }

  func testRouteAcceptsOnlyCanonicalAllowlistedValues() {
    XCTAssertEqual(
      MobilePushRoute.create(
        notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        messageId: "message_1",
        targetId: "channel-2",
        viewerUserId: "viewer_1"
      ),
      MobilePushRoute(
        notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        messageId: "message_1",
        targetId: "channel-2",
        viewerUserId: "viewer_1"
      )
    )
    XCTAssertNil(MobilePushRoute.create(
      notificationId: "bad",
      messageId: "message_1",
      targetId: "channel-2",
      viewerUserId: "viewer_1"
    ))
    XCTAssertNil(MobilePushRoute.create(
      notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      messageId: "../message",
      targetId: "channel-2",
      viewerUserId: "viewer_1"
    ))
    XCTAssertNil(MobilePushRoute.create(
      notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      messageId: "message_1",
      targetId: "channel-2",
      viewerUserId: "../viewer"
    ))
  }

  func testRouteIgnoresTransportExtrasAndExtractsOptionalServerIdAndSeq() {
    let route = MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
      "viewerUserId": "viewer_1",
      "serverId": "server_1",
      "seq": 42,
      "aps": ["transport": true],
    ])
    XCTAssertEqual(route?.messageId, "message_1")
    XCTAssertEqual(route?.targetId, "channel_2")
    XCTAssertEqual(route?.viewerUserId, "viewer_1")
    XCTAssertEqual(route?.serverId, "server_1")
    XCTAssertEqual(route?.seq, 42)
    XCTAssertEqual(
      MobilePushRoute.from([
        "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        "messageId": "message_1",
        "targetId": "channel_2",
        "seq": "17",
      ])?.seq,
      17
    )
    XCTAssertNil(MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
      "viewerUserId": 7,
    ]))
    XCTAssertNil(MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
      "serverId": "../bad",
    ]))
    XCTAssertNil(MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
      "seq": 0,
    ]))
    XCTAssertNil(MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
      "seq": true,
    ]))
    XCTAssertNil(MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
      "seq": 1.5,
    ]))
    let dmRoute = MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "dm_2",
      "viewerUserId": "viewer_1",
      "targetKind": "dm",
      "seq": 9,
    ])
    XCTAssertEqual(dmRoute?.targetKind, "dm")
    XCTAssertNil(dmRoute?.serverId)
    XCTAssertNil(MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
      "targetKind": "invalid",
    ]))
    XCTAssertNil(MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
      "targetKind": "dm",
      "serverId": "server_1",
    ]))
    XCTAssertNil(MobilePushRoute.from([
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_2",
    ])?.viewerUserId)
  }

  func testDeliveredNotificationIdSelectionUsesOsIdentifiersAndUserInfo() {
    let targetId = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
    let otherId = "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
    let delivered: [(String, [AnyHashable: Any])] = [
      (targetId.uppercased(), [:]),
      ("apns-generated-id", [
        "notificationId": targetId,
        "messageId": "message_1",
        "targetId": "channel_1",
      ]),
      ("apns-other", [
        "notificationId": otherId,
        "messageId": "message_2",
        "targetId": "channel_1",
      ]),
    ]
    XCTAssertEqual(
      mobilePushDeliveredNotificationIdentifiersForId(
        notificationId: targetId,
        delivered: delivered
      ),
      [targetId.uppercased(), "apns-generated-id"]
    )
    XCTAssertEqual(
      mobilePushDeliveredNotificationIdentifiersForId(
        notificationId: "bad-id",
        delivered: delivered
      ),
      []
    )
  }

  func testDeliveredRouteSelectionMatchesOnlyExactViewerAndConversation() {
    let b1: [AnyHashable: Any] = [
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_1",
      "viewerUserId": "viewer_b",
    ]
    let b2: [AnyHashable: Any] = [
      "notificationId": "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_2",
      "targetId": "channel_1",
      "viewerUserId": "viewer_b",
    ]
    let a1: [AnyHashable: Any] = [
      "notificationId": "6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_3",
      "targetId": "channel_1",
      "viewerUserId": "viewer_a",
    ]
    let a2: [AnyHashable: Any] = [
      "notificationId": "7f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_4",
      "targetId": "channel_1",
      "viewerUserId": "viewer_a",
    ]
    let other: [AnyHashable: Any] = [
      "notificationId": "8f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_5",
      "targetId": "channel_2",
      "viewerUserId": "viewer_b",
    ]
    let legacy: [AnyHashable: Any] = [
      "notificationId": "9f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_6",
      "targetId": "channel_1",
    ]

    XCTAssertEqual(
      mobilePushDeliveredNotificationIdentifiers(
        viewerUserId: "viewer_b",
        targetId: "channel_1",
        delivered: [
          ("ios-b1", b1),
          ("ios-b2", b2),
          ("ios-a1", a1),
          ("ios-a2", a2),
          ("ios-other", other),
          ("ios-legacy", legacy),
        ]
      ),
      ["ios-b1", "ios-b2"]
    )
  }

  func testSuccessfulPostedTokenBecomesProofAcrossAConcurrentRotation() {
    let t0 = "token-00000000000"
    let t1 = "token-11111111111"
    let t2 = "token-22222222222"
    let initial = MobilePushRegistrationState(currentToken: t0).acknowledging(t0)
    XCTAssertNil(initial.previousToken)

    let failedT1 = initial.withCurrentToken(t1)
    XCTAssertEqual(failedT1.previousToken, t0)

    let failedT2 = failedT1.withCurrentToken(t2)
    XCTAssertEqual(failedT2.previousToken, t0)
    let acknowledgedT1 = failedT2.acknowledging(t1)
    XCTAssertEqual(acknowledgedT1.previousToken, t1)

    let acknowledgedT2 = acknowledgedT1.acknowledging(t2)
    XCTAssertNil(acknowledgedT2.previousToken)
    XCTAssertEqual(acknowledgedT2.acknowledgedToken, t2)
  }

  func testStoreUsesOneStableInstallationAndPersistsActivationUntilAcknowledged() {
    let suite = "mobile-push-tests-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    var nowMs: Int64 = 1_700_000_000_000
    let store = MobilePushStore(defaults: defaults, nowMs: { nowMs })
    XCTAssertEqual(store.installationId(), store.installationId())

    let first = MobilePushRoute(
      notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      messageId: "message_1",
      targetId: "channel_2",
      viewerUserId: "viewer_a",
      targetKind: "server",
      serverId: "server_1",
      seq: 42
    )
    let second = MobilePushRoute(
      notificationId: "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      messageId: "message_2",
      targetId: "channel_3",
      viewerUserId: "viewer_b"
    )
    store.saveActivation(first)
    nowMs += 1_000
    store.saveActivation(second)
    XCTAssertEqual(store.peekActivation(), second)
    let encodedRoute = try! JSONEncoder().encode(store.peekActivation()!)
    let encodedRouteJson = String(data: encodedRoute, encoding: .utf8)!
    XCTAssertFalse(encodedRouteJson.contains("savedAtMs"))
    XCTAssertFalse(encodedRouteJson.contains("targetKind"))

    nowMs += mobilePushActivationTtlMs - 1_000
    XCTAssertEqual(store.peekActivation(), second)
    XCTAssertTrue(store.ackActivation(second.notificationId))
    XCTAssertEqual(store.peekActivation(), first)
    store.clearViewerPending("viewer_a")
    XCTAssertNil(store.peekActivation())

    // Legacy JSON without savedAtMs is dropped and pruned fail-safe.
    let legacyJson = Data(
      """
      [{"notificationId":"6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e","messageId":"m3","targetId":"c3","viewerUserId":"v3"}]
      """.utf8
    )
    defaults.set(legacyJson, forKey: "alook.mobilePush.pendingActivations")
    defaults.set("7f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e", forKey: "alook.mobilePush.pendingNotificationId")
    XCTAssertNil(store.peekActivation())
    XCTAssertNil(defaults.data(forKey: "alook.mobilePush.pendingActivations"))
    XCTAssertNil(defaults.object(forKey: "alook.mobilePush.pendingNotificationId"))

    // TTL expiry, duplicate refresh, and negative clock skew.
    store.saveActivation(first)
    nowMs += 40_000
    store.saveActivation(first)
    nowMs += 40_000
    XCTAssertEqual(store.peekActivation(), first)

    nowMs += mobilePushActivationTtlMs + 1
    XCTAssertNil(store.peekActivation())
    XCTAssertNil(defaults.data(forKey: "alook.mobilePush.pendingActivations"))

    store.saveActivation(second)
    nowMs -= 1
    XCTAssertNil(store.peekActivation())
    XCTAssertNil(defaults.data(forKey: "alook.mobilePush.pendingActivations"))
  }

  func testDeliveredViewerSelectionMatchesOnlyExactViewerAcrossConversations() {
    let b1: [AnyHashable: Any] = [
      "notificationId": "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_1",
      "targetId": "channel_1",
      "viewerUserId": "viewer_b",
    ]
    let b2: [AnyHashable: Any] = [
      "notificationId": "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_2",
      "targetId": "channel_2",
      "viewerUserId": "viewer_b",
    ]
    let a1: [AnyHashable: Any] = [
      "notificationId": "6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      "messageId": "message_3",
      "targetId": "channel_1",
      "viewerUserId": "viewer_a",
    ]
    XCTAssertEqual(
      mobilePushDeliveredNotificationIdentifiersForViewer(
        viewerUserId: "viewer_b",
        delivered: [
          ("ios-b1", b1),
          ("ios-b2", b2),
          ("ios-a1", a1),
        ]
      ),
      ["ios-b1", "ios-b2"]
    )
  }

  func testRelaunchRequiresASystemTokenAndRetainsInstallationAndOwnershipProof() {
    let suite = "mobile-push-tests-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let old = "token-00000000000"
    let current = "token-11111111111"
    let newer = "token-22222222222"
    defaults.set(old, forKey: "alook.mobilePush.currentToken")
    defaults.set(old, forKey: "alook.mobilePush.acknowledgedToken")
    let store = MobilePushStore(defaults: defaults)
    let installation = store.installationId()
    XCTAssertNil(store.registration().currentToken)
    XCTAssertNil(defaults.string(forKey: "alook.mobilePush.currentToken"))
    XCTAssertEqual(store.registration().acknowledgedToken, old)

    XCTAssertTrue(store.updateCurrentToken(current))
    XCTAssertFalse(store.updateCurrentToken(current))
    XCTAssertEqual(store.registration().currentToken, current)
    XCTAssertEqual(store.registration().previousToken, old)
    XCTAssertTrue(store.updateCurrentToken(newer))
    XCTAssertTrue(store.acknowledge(current))
    XCTAssertEqual(store.registration().currentToken, newer)
    XCTAssertEqual(store.registration().previousToken, current)

    let relaunched = MobilePushStore(defaults: defaults)
    XCTAssertEqual(relaunched.installationId(), installation)
    XCTAssertNil(relaunched.registration().currentToken)
    XCTAssertEqual(relaunched.registration().acknowledgedToken, current)
    XCTAssertTrue(relaunched.updateCurrentToken(newer))
    XCTAssertEqual(relaunched.registration().currentToken, newer)
    XCTAssertEqual(relaunched.registration().previousToken, current)
  }

  func testDelegateRefreshRetainsWeakDelegateWhenOriginalOwnerReleasesOnNil() {
    final class FakeDelegate: NSObject {}

    var strongOwner: FakeDelegate? = FakeDelegate()
    weak var weakDelegate = strongOwner
    weak var applicationDelegate: FakeDelegate? = strongOwner
    var retained: [FakeDelegate] = []
    var assignedNil = false

    func runRefresh() {
      guard let delegate = applicationDelegate else {
        XCTFail("Expected initial delegate")
        return
      }
      MobilePushDelegateHooks.refreshDelegateSelectorCache(
        current: { applicationDelegate },
        assign: { next in
          if next == nil {
            assignedNil = true
            strongOwner = nil
          }
          applicationDelegate = next
        },
        expected: delegate,
        retain: { retained.append($0) }
      )
    }

    runRefresh()

    XCTAssertTrue(assignedNil)
    XCTAssertNil(strongOwner)
    XCTAssertNotNil(weakDelegate)
    XCTAssertTrue(applicationDelegate === weakDelegate)
    XCTAssertEqual(retained.count, 1)
    XCTAssertTrue(retained.first === weakDelegate)

    let replacement = FakeDelegate()
    applicationDelegate = replacement
    var clobbered = false
    MobilePushDelegateHooks.refreshDelegateSelectorCache(
      current: { applicationDelegate },
      assign: { _ in clobbered = true },
      expected: weakDelegate!,
      retain: { retained.append($0) }
    )
    XCTAssertFalse(clobbered)
    XCTAssertTrue(applicationDelegate === replacement)
    XCTAssertEqual(retained.count, 1)
  }

  func testInstallOnLaunchHooksImmediatelyWhenDelegatePresentAndOneShotWhenDeferred() {
    let center = NotificationCenter()
    defer { MobilePushDelegateHooks.resetLaunchObserverForTesting(notificationCenter: center) }

    var immediateCalls = 0
    MobilePushDelegateHooks.installOnLaunch(
      notificationCenter: center,
      hasDelegate: { true },
      installHook: { immediateCalls += 1 }
    )
    XCTAssertEqual(immediateCalls, 1)

    var deferredCalls = 0
    MobilePushDelegateHooks.installOnLaunch(
      notificationCenter: center,
      hasDelegate: { false },
      installHook: { deferredCalls += 1 }
    )
    MobilePushDelegateHooks.installOnLaunch(
      notificationCenter: center,
      hasDelegate: { false },
      installHook: { deferredCalls += 1 }
    )
    XCTAssertEqual(deferredCalls, 0)

    center.post(name: UIApplication.didFinishLaunchingNotification, object: nil)
    XCTAssertEqual(deferredCalls, 1)

    center.post(name: UIApplication.didFinishLaunchingNotification, object: nil)
    XCTAssertEqual(deferredCalls, 1)
  }

  func testSilentDismissalLedgerAndSeqFencedDeliveredFiltering() {
    let suite = "mobile-push-dismiss-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    var nowMs: Int64 = 1_700_000_000_000
    let store = MobilePushStore(defaults: defaults, nowMs: { nowMs })

    let dismissal = MobilePushDismissal.from([
      "kind": "dismiss",
      "viewerUserId": "viewer_1",
      "targetId": "dm_1",
      "readThroughSeq": 10,
      "issuedAtMs": nowMs,
    ], fallbackNowMs: nowMs)!
    store.recordDismissal(dismissal)

    let stale = MobilePushRoute(
      notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      messageId: "m_10",
      targetId: "dm_1",
      viewerUserId: "viewer_1",
      targetKind: "dm",
      seq: 10
    )
    let newer = MobilePushRoute(
      notificationId: "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      messageId: "m_11",
      targetId: "dm_1",
      viewerUserId: "viewer_1",
      targetKind: "dm",
      seq: 11
    )
    XCTAssertTrue(store.shouldSuppressAlert(stale))
    XCTAssertFalse(store.shouldSuppressAlert(newer))

    let delivered: [(String, [AnyHashable: Any], Int64)] = [
      ("ios-stale", [
        "notificationId": stale.notificationId,
        "messageId": "m_10",
        "targetId": "dm_1",
        "viewerUserId": "viewer_1",
        "targetKind": "dm",
        "seq": 10,
      ], nowMs),
      ("ios-newer", [
        "notificationId": newer.notificationId,
        "messageId": "m_11",
        "targetId": "dm_1",
        "viewerUserId": "viewer_1",
        "targetKind": "dm",
        "seq": 11,
      ], nowMs),
      ("ios-server", [
        "notificationId": "6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        "messageId": "m_5",
        "targetId": "ch_1",
        "viewerUserId": "viewer_1",
        "targetKind": "server",
        "serverId": "srv_1",
        "seq": 5,
      ], nowMs),
    ]
    XCTAssertEqual(
      mobilePushDeliveredNotificationIdentifiersForDismissal(
        dismissal: dismissal,
        delivered: delivered
      ),
      ["ios-stale"]
    )

    let dmScope = MobilePushDismissal.from([
      "kind": "dismiss",
      "viewerUserId": "viewer_1",
      "scope": "dm",
      "issuedAtMs": nowMs,
    ], fallbackNowMs: nowMs)!
    XCTAssertEqual(
      mobilePushDeliveredNotificationIdentifiersForDismissal(
        dismissal: dmScope,
        delivered: delivered
      ),
      ["ios-stale", "ios-newer"]
    )

    nowMs += mobilePushDismissalLedgerTtlMs + 1
    XCTAssertFalse(store.shouldSuppressAlert(stale))
  }

  func testIosBadgeCountIsNumericOnlyAndClamped() {
    XCTAssertEqual(mobilePushIosBadgeCount(count: 0, hasUnread: false), 0)
    XCTAssertEqual(mobilePushIosBadgeCount(count: 0, hasUnread: true), 0)
    XCTAssertEqual(mobilePushIosBadgeCount(count: -4, hasUnread: true), 0)
    XCTAssertEqual(mobilePushIosBadgeCount(count: 7, hasUnread: true), 7)
    XCTAssertEqual(mobilePushIosBadgeCount(count: 25_000, hasUnread: true), 9999)
  }

  func testIosBadgeAuthorizationUpgradeRunsOnceWhenAuthorizedWithoutBadge() {
    XCTAssertTrue(
      mobilePushShouldUpgradeBadgeAuthorization(
        status: .authorized,
        badgeSetting: .disabled,
        alreadyAttempted: false
      )
    )
    XCTAssertTrue(
      mobilePushShouldUpgradeBadgeAuthorization(
        status: .provisional,
        badgeSetting: .notSupported,
        alreadyAttempted: false
      )
    )
    XCTAssertFalse(
      mobilePushShouldUpgradeBadgeAuthorization(
        status: .authorized,
        badgeSetting: .disabled,
        alreadyAttempted: true
      )
    )
    XCTAssertFalse(
      mobilePushShouldUpgradeBadgeAuthorization(
        status: .authorized,
        badgeSetting: .enabled,
        alreadyAttempted: false
      )
    )
    XCTAssertFalse(
      mobilePushShouldUpgradeBadgeAuthorization(
        status: .denied,
        badgeSetting: .disabled,
        alreadyAttempted: false
      )
    )
    XCTAssertFalse(
      mobilePushShouldUpgradeBadgeAuthorization(
        status: .notDetermined,
        badgeSetting: .disabled,
        alreadyAttempted: false
      )
    )
  }

  func testIosBadgeSequenceSuppressesStaleAsyncCompletionWithoutDroppingResolution() {
    let sequence = MobilePushBadgeSequence()
    var applied: [Int] = []
    var resolved: [UInt64] = []

    // Older count=3 enters slow async auth check while newer count=0 applies immediately.
    let staleSeq = sequence.next()
    let clearSeq = sequence.next()

    sequence.runIfCurrent(
      clearSeq,
      apply: { done in
        applied.append(0)
        done()
      },
      resolve: { resolved.append(clearSeq) }
    )
    XCTAssertEqual(applied, [0])
    XCTAssertEqual(resolved, [clearSeq])

    // Late completion of stale count=3 must not overwrite 0, yet must still resolve.
    sequence.runIfCurrent(
      staleSeq,
      apply: { done in
        applied.append(3)
        done()
      },
      resolve: { resolved.append(staleSeq) }
    )
    XCTAssertEqual(applied, [0])
    XCTAssertEqual(resolved, [clearSeq, staleSeq])

    let nextSeq = sequence.next()
    sequence.runIfCurrent(
      nextSeq,
      apply: { done in
        applied.append(5)
        done()
      },
      resolve: { resolved.append(nextSeq) }
    )
    XCTAssertEqual(applied, [0, 5])
    XCTAssertEqual(resolved, [clearSeq, staleSeq, nextSeq])
  }

  func testIosHapticStyleMapsAllowlistedValuesAndRejectsUnknown() {
    XCTAssertEqual(mobilePushIosHapticKind(style: "light"), .impactLight)
    XCTAssertEqual(mobilePushIosHapticKind(style: "medium"), .impactMedium)
    XCTAssertEqual(mobilePushIosHapticKind(style: "selection"), .selection)
    XCTAssertEqual(mobilePushIosHapticKind(style: "success"), .notificationSuccess)
    XCTAssertEqual(mobilePushIosHapticKind(style: "warning"), .notificationWarning)
    XCTAssertEqual(mobilePushIosHapticKind(style: "error"), .notificationError)
    XCTAssertNil(mobilePushIosHapticKind(style: ""))
    XCTAssertNil(mobilePushIosHapticKind(style: "heavy"))
    XCTAssertNil(mobilePushIosHapticKind(style: "LIGHT"))
  }

  func testLiveStatusContentStateMatchesApnsPayloadSchema() {
    let apnsJson = """
    {"version":1,"revision":7,"updatedAtMs":1767000000000,"liveCount":2,"tasksCount":3,\
    "needsYouCount":1,"tasksGlyphState":"blocked_by_you","phase":"active",\
    "liveBots":[{"id":"bot_1","name":"Alli","avatarUrl":"/api/community/users/bot_1/avatar"},\
    {"id":"bot_2","name":"Cecilia"}],\
    "items":[{"kind":"needs_you","title":"Approve deploy","subtitle":"",\
    "deepLink":"/c/channels/srv_1/ch_1?seq=12","accent":"amber","updatedAtMs":1767000000000}]}
    """
    let decoded = alookLiveStatusDecodeSnapshot(apnsJson)
    XCTAssertNotNil(decoded)
    XCTAssertEqual(decoded?.liveCount, 2)
    XCTAssertEqual(decoded?.tasksCount, 3)
    XCTAssertEqual(decoded?.needsYouCount, 1)
    XCTAssertEqual(decoded?.liveBots.count, 2)
    XCTAssertEqual(decoded?.items.first?.deepLink, "/c/channels/srv_1/ch_1?seq=12")

    // Rejects invalid version, oversized payload, and bad deep link.
    XCTAssertNil(alookLiveStatusDecodeSnapshot("{\"version\":2,\"revision\":1}"))
    XCTAssertNil(alookLiveStatusDecodeSnapshot(String(repeating: "a", count: 1600)))
    let badLink = apnsJson.replacingOccurrences(of: "/c/channels/srv_1/ch_1?seq=12", with: "//evil.test/x")
    XCTAssertNil(alookLiveStatusDecodeSnapshot(badLink))
  }

  func testLiveStatusDotGlyphsAvatarSlotsAndCopyMinimalism() {
    XCTAssertEqual(alookLiveStatusDotGlyphs["0"]?.count, 7)
    XCTAssertEqual(alookLiveStatusDotGlyphs["2"]?.count, 7)
    XCTAssertEqual(alookLiveStatusDotGlyphs["9"]?.count, 7)
    XCTAssertEqual(alookLiveStatusDotGlyphs["+"]?.count, 7)
    XCTAssertEqual(alookLiveStatusFormatCompactCount(0), "0")
    XCTAssertEqual(alookLiveStatusFormatCompactCount(2), "2")
    XCTAssertEqual(alookLiveStatusFormatCompactCount(120), "99+")

    let bots = (1...4).map { AlookLiveStatusBot(id: "b\($0)", name: "Bot\($0)", avatarUrl: nil) }
    let zero = alookLiveStatusAvatarSlots(liveCount: 0, liveBots: [])
    XCTAssertFalse(zero.showLiveCluster)
    XCTAssertEqual(zero.visibleBots.count, 0)
    XCTAssertEqual(zero.overflowCount, 0)

    let four = alookLiveStatusAvatarSlots(liveCount: 4, liveBots: bots)
    XCTAssertTrue(four.showLiveCluster)
    XCTAssertEqual(four.visibleBots.count, 4)
    XCTAssertEqual(four.overflowCount, 0)

    let five = alookLiveStatusAvatarSlots(liveCount: 5, liveBots: bots)
    XCTAssertTrue(five.showLiveCluster)
    XCTAssertEqual(five.visibleBots.count, 3)
    XCTAssertEqual(five.overflowCount, 2)

    XCTAssertEqual(alookLiveStatusSanitizedSubtitle("Waiting on you"), "")
    XCTAssertEqual(alookLiveStatusSanitizedSubtitle("  waiting on you  "), "")
    XCTAssertEqual(alookLiveStatusSanitizedSubtitle("Needs DB sign-off"), "Needs DB sign-off")
  }

  func testLiveActivityRedesignFilteringComboBandsAndZeroStateDismiss() {
    XCTAssertEqual(alookLiveActivityBrandFontName, "Caveat-Bold")
    XCTAssertEqual(
      alookLiveActivityRunningWords,
      ["Cooking", "Thinking", "Tinkering", "Building", "Crafting"]
    )
    XCTAssertFalse(alookLiveActivityRunningWords.contains("Working"))
    XCTAssertEqual(alookLiveActivityRunningWord(revision: 0), "Cooking")
    XCTAssertEqual(alookLiveActivityRunningWord(revision: 1), "Thinking")
    XCTAssertEqual(alookLiveActivityRunningWord(revision: 4), "Crafting")
    XCTAssertEqual(alookLiveActivityRunningWord(revision: 5), "Cooking")
    XCTAssertTrue(alookLiveActivityRunningWords.contains(alookLiveActivityRunningWord(revision: -3)))
    XCTAssertTrue(alookLiveActivityRunningWords.contains(alookLiveActivityRunningWord(revision: Int64.min)))

    XCTAssertEqual(alookLiveActivityComboBand(for: -1), .calm)
    XCTAssertEqual(alookLiveActivityComboBand(for: 0), .calm)
    XCTAssertEqual(alookLiveActivityComboBand(for: 3), .calm)
    XCTAssertEqual(alookLiveActivityComboBand(for: 4), .charged)
    XCTAssertEqual(alookLiveActivityComboBand(for: 8), .charged)
    XCTAssertEqual(alookLiveActivityComboBand(for: 9), .ignition)
    XCTAssertEqual(alookLiveActivityComboBand(for: 11), .ignition)
    XCTAssertEqual(alookLiveActivityComboBand(for: 12), .solar)
    XCTAssertEqual(alookLiveActivityComboBand(for: 14), .solar)
    XCTAssertEqual(alookLiveActivityComboBand(for: 15), .surge)
    XCTAssertEqual(alookLiveActivityComboBand(for: 17), .surge)
    XCTAssertEqual(alookLiveActivityComboBand(for: 18), .supercharge)
    XCTAssertEqual(alookLiveActivityComboBand(for: 19), .supercharge)
    XCTAssertEqual(alookLiveActivityComboBand(for: 20), .liftoff)
    XCTAssertEqual(alookLiveActivityComboBand(for: 99), .liftoff)

    let nowMs: Int64 = 1_767_000_000_000
    let mixedState = AlookLiveStatusContentState(
      version: 1,
      revision: 2,
      updatedAtMs: nowMs,
      liveCount: 6,
      tasksCount: 3,
      needsYouCount: 1,
      tasksGlyphState: "blocked_by_you",
      phase: "active",
      liveBots: [AlookLiveStatusBot(id: "b1", name: "Alli", avatarUrl: nil)],
      items: [
        AlookLiveStatusRow(
          kind: "needs_you",
          title: "Alli",
          subtitle: "Approve prod deploy",
          deepLink: "/c/channels/s1/c1?seq=9",
          accent: "amber",
          updatedAtMs: nowMs
        ),
        AlookLiveStatusRow(
          kind: "task",
          title: "Cecilia",
          subtitle: "Drafting release notes",
          deepLink: "/c/channels/s1/c2?seq=4",
          accent: "green",
          updatedAtMs: nowMs
        ),
        AlookLiveStatusRow(
          kind: "live_bot",
          title: "Maia",
          subtitle: "2 active",
          deepLink: "/c/me/bots",
          accent: "green",
          updatedAtMs: nowMs
        ),
      ]
    )
    let blockedOnly = alookLiveActivityBlockedByYouItems(mixedState)
    XCTAssertEqual(blockedOnly.count, 1)
    XCTAssertEqual(blockedOnly.first?.title, "Alli")
    XCTAssertFalse(alookLiveActivityShouldEnd(viewerUserId: "u1", state: mixedState))

    let ordinaryTasksOnly = AlookLiveStatusContentState(
      version: 1,
      revision: 3,
      updatedAtMs: nowMs,
      liveCount: 0,
      tasksCount: 2,
      needsYouCount: 0,
      tasksGlyphState: "running",
      phase: "active",
      liveBots: [],
      items: [
        AlookLiveStatusRow(
          kind: "task",
          title: "Cecilia",
          subtitle: "Running",
          deepLink: "/c/channels/s1/c2?seq=4",
          accent: "green",
          updatedAtMs: nowMs
        ),
      ]
    )
    XCTAssertTrue(alookLiveActivityBlockedByYouItems(ordinaryTasksOnly).isEmpty)
    XCTAssertTrue(alookLiveActivityShouldEnd(viewerUserId: "u1", state: ordinaryTasksOnly))

    let workingOnly = AlookLiveStatusContentState(
      version: 1,
      revision: 4,
      updatedAtMs: nowMs,
      liveCount: 14,
      tasksCount: 0,
      needsYouCount: 0,
      tasksGlyphState: "idle",
      phase: "active",
      liveBots: [],
      items: []
    )
    XCTAssertFalse(alookLiveActivityShouldEnd(viewerUserId: "u1", state: workingOnly))
    XCTAssertTrue(alookLiveActivityShouldEnd(viewerUserId: "", state: workingOnly))

    let blockedZeroWorking = AlookLiveStatusContentState(
      version: 1,
      revision: 5,
      updatedAtMs: nowMs,
      liveCount: 0,
      tasksCount: 1,
      needsYouCount: 1,
      tasksGlyphState: "blocked_by_you",
      phase: "active",
      liveBots: [],
      items: []
    )
    XCTAssertFalse(alookLiveActivityShouldEnd(viewerUserId: "u1", state: blockedZeroWorking))

    let negativeCounts = AlookLiveStatusContentState(
      version: 1,
      revision: 6,
      updatedAtMs: nowMs,
      liveCount: -1,
      tasksCount: 1,
      needsYouCount: -1,
      tasksGlyphState: "idle",
      phase: "active",
      liveBots: [],
      items: []
    )
    XCTAssertTrue(alookLiveActivityShouldEnd(viewerUserId: "u1", state: negativeCounts))
  }

  func testLiveStatusDeepLinkTrustedMediaAndRevisionGuard() {
    XCTAssertTrue(alookIsValidLiveStatusDeepLink("/c/me/bots"))
    XCTAssertTrue(alookIsValidLiveStatusDeepLink(alookOpenTasksPanelDeepLink))
    XCTAssertTrue(alookIsValidLiveStatusDeepLink("/c/channels/s1/c2?seq=9"))
    XCTAssertFalse(alookIsValidLiveStatusDeepLink("//evil.example/c/me/bots"))
    XCTAssertFalse(alookIsValidLiveStatusDeepLink("/c/me/../admin"))
    XCTAssertFalse(alookIsValidLiveStatusDeepLink("/c/me"))
    XCTAssertFalse(alookIsValidLiveStatusDeepLink("/c/me?panel=unknown"))
    XCTAssertFalse(alookIsValidLiveStatusDeepLink("/c/me?panel=tasks&extra=1"))
    XCTAssertFalse(alookIsValidLiveStatusDeepLink("/c/me?panel=tasks|pipe"))
    XCTAssertFalse(alookIsValidLiveStatusDeepLink("/c/me?panel=tasks#frag"))
    XCTAssertEqual(
      alookLiveStatusDeepLinkURL("/c/me/bots").absoluteString,
      "ai.alook://live?path=/c/me/bots"
    )
    XCTAssertEqual(
      alookLiveStatusDeepLinkURL(alookOpenTasksPanelDeepLink).absoluteString,
      "ai.alook://live?path=/c/me?panel%3Dtasks"
    )
    XCTAssertEqual(
      alookLiveStatusDeepLinkURL("/bad").absoluteString,
      "ai.alook://live?path=/c/me?panel%3Dtasks"
    )

    XCTAssertNotNil(alookLiveStatusTrustedMediaURL("https://alook.ai/api/community/users/u1/avatar?sig=abc"))
    XCTAssertNotNil(alookLiveStatusTrustedMediaURL("https://media.alook.ai/thumb/1?exp=1"))
    XCTAssertNil(alookLiveStatusTrustedMediaURL("http://alook.ai/api/community/users/u1/avatar"))
    XCTAssertNil(alookLiveStatusTrustedMediaURL("https://evil.example/avatar.png"))
    XCTAssertNil(alookLiveStatusTrustedMediaURL("https://alook.ai/api/community/bots/b1/avatar"))

    let guardState = MobileLiveActivityRevisionGuard()
    let rev5 = AlookLiveStatusContentState(
      version: 1, revision: 5, updatedAtMs: 1000, liveCount: 1, tasksCount: 0, needsYouCount: 0,
      tasksGlyphState: "idle", phase: "active", liveBots: [], items: []
    )
    let rev4 = AlookLiveStatusContentState(
      version: 1, revision: 4, updatedAtMs: 900, liveCount: 1, tasksCount: 0, needsYouCount: 0,
      tasksGlyphState: "idle", phase: "active", liveBots: [], items: []
    )
    let ended = AlookLiveStatusContentState(
      version: 1, revision: 6, updatedAtMs: 2000, liveCount: 0, tasksCount: 0, needsYouCount: 0,
      tasksGlyphState: "idle", phase: "ended", liveBots: [], items: []
    )
    XCTAssertTrue(guardState.shouldApply(viewerUserId: "u1", state: rev5))
    XCTAssertFalse(guardState.shouldApply(viewerUserId: "u1", state: rev4))
    XCTAssertTrue(guardState.shouldApply(viewerUserId: "u1", state: ended))
    XCTAssertTrue(guardState.shouldApply(viewerUserId: "u1", state: rev4))
  }

  func testAppGroupDismissalLedgerMigratesAndSharesWithExtension() {
    let stdSuite = "alook.test.std.\(UUID().uuidString)"
    let grpSuite = "alook.test.grp.\(UUID().uuidString)"
    let stdDefaults = UserDefaults(suiteName: stdSuite)!
    let grpDefaults = UserDefaults(suiteName: grpSuite)!
    defer {
      stdDefaults.removePersistentDomain(forName: stdSuite)
      grpDefaults.removePersistentDomain(forName: grpSuite)
    }
    let nowMs: Int64 = 1_767_000_000_000
    let legacyStore = MobilePushStore(defaults: stdDefaults, sharedDefaults: stdDefaults, nowMs: { nowMs })
    let dismissal = MobilePushDismissal(
      viewerUserId: "v1", targetId: "ch_1", scope: nil, readThroughSeq: 42, issuedAtMs: nowMs
    )
    legacyStore.recordDismissal(dismissal)
    XCTAssertNotNil(stdDefaults.data(forKey: "alook.mobilePush.dismissalLedger"))

    let migratedStore = MobilePushStore(defaults: stdDefaults, sharedDefaults: grpDefaults, nowMs: { nowMs })
    XCTAssertNil(stdDefaults.data(forKey: "alook.mobilePush.dismissalLedger"))
    XCTAssertNotNil(grpDefaults.data(forKey: "alook.mobilePush.dismissalLedger"))
    let route = MobilePushRoute(
      notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      messageId: "m1",
      targetId: "ch_1",
      viewerUserId: "v1",
      seq: 42,
      deepLinkPath: "/c/channels/s1/ch_1?seq=42"
    )
    XCTAssertTrue(migratedStore.shouldSuppressAlert(route))
    migratedStore.saveActivation(route)
    XCTAssertEqual(migratedStore.peekActivation()?.deepLinkPath, "/c/channels/s1/ch_1?seq=42")
  }

  func testHomeWidgetStorePersistsDedupesSeparatesEmptyFromSignedOutAndClears() {
    let suite = "alook.test.widget.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }

    var reloads = 0
    var nowMs: Int64 = 1_767_000_000_000
    let store = AlookHomeWidgetStore(
      defaults: defaults,
      nowMs: { nowMs },
      reloadHandler: { reloads += 1 }
    )

    // Initial state is signed out with unified tasks panel deep link.
    XCTAssertNil(store.read())
    XCTAssertEqual(alookHomeWidgetResolveDisplayMode(store.read()), .signedOut)
    XCTAssertEqual(
      alookHomeWidgetPrimaryDeepLink(.signedOut).absoluteString,
      "ai.alook://live?path=/c/me?panel%3Dtasks"
    )

    let activeState = AlookLiveStatusContentState(
      version: 1,
      revision: 3,
      updatedAtMs: nowMs,
      liveCount: 2,
      tasksCount: 3,
      needsYouCount: 1,
      tasksGlyphState: "blocked_by_you",
      phase: "active",
      liveBots: [AlookLiveStatusBot(id: "b1", name: "Alli", avatarUrl: nil)],
      items: [
        AlookLiveStatusRow(
          kind: "needs_you",
          title: "Approve deploy",
          subtitle: "Waiting on you",
          deepLink: "/c/channels/srv_1/ch_9?seq=7",
          accent: "amber",
          updatedAtMs: nowMs
        ),
      ]
    )

    XCTAssertTrue(store.write(viewerUserId: "u1", state: activeState))
    XCTAssertEqual(reloads, 1)
    let mode = alookHomeWidgetResolveDisplayMode(store.read())
    XCTAssertEqual(mode, .active(activeState))
    let linkUrl = alookHomeWidgetPrimaryDeepLink(mode)
    let components = URLComponents(url: linkUrl, resolvingAgainstBaseURL: false)
    XCTAssertEqual(components?.scheme, "ai.alook")
    XCTAssertEqual(components?.host, "live")
    XCTAssertEqual(
      components?.queryItems?.first(where: { $0.name == "path" })?.value,
      "/c/channels/srv_1/ch_9?seq=7"
    )
    XCTAssertEqual(alookLiveStatusSanitizedSubtitle(activeState.items[0].subtitle), "")

    // Duplicate exact state does not trigger redundant timeline reload.
    XCTAssertFalse(store.write(viewerUserId: "u1", state: activeState))
    XCTAssertEqual(reloads, 1)

    // Stale lower revision for same viewer is ignored.
    let staleState = AlookLiveStatusContentState(
      version: 1, revision: 2, updatedAtMs: nowMs - 1000, liveCount: 1, tasksCount: 0,
      needsYouCount: 0, tasksGlyphState: "idle", phase: "active", liveBots: [], items: []
    )
    XCTAssertFalse(store.write(viewerUserId: "u1", state: staleState))
    XCTAssertEqual(reloads, 1)

    // Signed-in empty (ended 0·0 with non-empty viewer) maps to .empty, NOT .signedOut.
    nowMs += 5000
    let emptyState = AlookLiveStatusContentState(
      version: 1, revision: 4, updatedAtMs: nowMs, liveCount: 0, tasksCount: 0,
      needsYouCount: 0, tasksGlyphState: "idle", phase: "ended", liveBots: [], items: []
    )
    XCTAssertTrue(store.write(viewerUserId: "u1", state: emptyState))
    XCTAssertEqual(reloads, 2)
    XCTAssertEqual(alookHomeWidgetResolveDisplayMode(store.read()), .empty)
    XCTAssertEqual(
      alookHomeWidgetPrimaryDeepLink(.empty).absoluteString,
      "ai.alook://live?path=/c/me?panel%3Dtasks"
    )

    // Sign-out wipes cached snapshot and reloads once.
    XCTAssertTrue(store.clear())
    XCTAssertEqual(reloads, 3)
    XCTAssertNil(store.read())
    XCTAssertEqual(alookHomeWidgetResolveDisplayMode(store.read()), .signedOut)
    XCTAssertFalse(store.clear())
    XCTAssertEqual(reloads, 3)

    // Corrupt or oversized stored payload fails closed to nil (.signedOut).
    defaults.set(Data("not-json".utf8), forKey: alookHomeWidgetDefaultsKey)
    XCTAssertNil(store.read())
    defaults.set(Data(repeating: 0x41, count: alookHomeWidgetMaxStoredBytes + 1), forKey: alookHomeWidgetDefaultsKey)
    XCTAssertNil(store.read())
  }

  func testPushTrustedMediaURLRejectsRelativeAndForeignAndIntentHandlesDmVsGroup() {
    XCTAssertEqual(
      alookPushTrustedMediaURL("https://alook.ai/api/community/users/u1/avatar?v=2&exp=123&sig=abc")?.absoluteString,
      "https://alook.ai/api/community/users/u1/avatar?v=2&exp=123&sig=abc"
    )
    XCTAssertEqual(
      alookPushTrustedMediaURL("https://staging.alook.ai/media/v1/c/ch1/a/att1/thumb/tok.sig")?.absoluteString,
      "https://staging.alook.ai/media/v1/c/ch1/a/att1/thumb/tok.sig"
    )
    for bad in [
      "/api/community/users/u1/avatar?v=2&exp=123&sig=abc",
      "/media/v1/c/ch1/a/att1/thumb/tok.sig",
      "https://alook.ai/media-edge/c/ch1/a/att1/thumb/tok.sig",
      "https://alook.ai/api/community/bots/b1/avatar",
      "https://lh3.googleusercontent.com/a/avatar",
      "http://alook.ai/api/community/users/u1/avatar",
      "https://alook.ai/api/community/users/../admin",
      "https://alook.ai/api/community/users/u1/avatar/extra",
      "https://alook.ai/media/v1/",
      "https://alook.ai:8443/api/community/users/u1/avatar",
    ] {
      XCTAssertNil(alookPushTrustedMediaURL(bad), "Expected rejection for \(bad)")
    }

    let dmSpec = alookResolveCommunicationIntentSpec(
      targetKind: "dm",
      contentTitle: "Alice",
      senderName: "Alice"
    )
    XCTAssertNil(dmSpec.speakableGroupName)
    XCTAssertTrue(dmSpec.bindsSenderAvatar)
    XCTAssertFalse(dmSpec.bindsGroupAvatar)

    let serverSpec = alookResolveCommunicationIntentSpec(
      targetKind: "server",
      contentTitle: "Studio · #general",
      senderName: "Alice"
    )
    XCTAssertEqual(serverSpec.speakableGroupName, "Studio · #general")
    XCTAssertTrue(serverSpec.bindsSenderAvatar)
    XCTAssertTrue(serverSpec.bindsGroupAvatar)
  }

  func testLiveAvatarCacheEnforcesAllowlistDownsampleLruTtlIsolationAndClear() throws {
    XCTAssertEqual(
      alookNormalizeLiveAvatarUrl("https://alook.ai/api/community/users/b1/avatar?v=2&exp=1&sig=s"),
      "/api/community/users/b1/avatar?v=2"
    )
    XCTAssertNil(alookNormalizeLiveAvatarUrl("/api/community/bots/b1/avatar"))
    XCTAssertNil(alookNormalizeLiveAvatarUrl("https://lh3.googleusercontent.com/a/example"))
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 128, height: 128))
    let png = renderer.pngData { ctx in
      UIColor.systemTeal.setFill()
      ctx.fill(CGRect(x: 0, y: 0, width: 128, height: 128))
    }
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("alook-av-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    var now = Date(timeIntervalSince1970: 1_767_000_000)
    let cache = AlookLiveAvatarCache(directory: dir, now: { now }, maxFiles: 2, maxTotalBytes: 64 * 1024)
    XCTAssertTrue(cache.store(viewerUserId: "v1", avatarUrl: "/api/community/users/b1/avatar?v=2", imageData: png))
    let img = cache.loadUIImage(
      viewerUserId: "v1",
      avatarUrl: "https://alook.ai/api/community/users/b1/avatar?v=2&sig=x"
    )
    XCTAssertNotNil(img)
    XCTAssertLessThanOrEqual(Int(img?.size.width ?? 999), alookLiveAvatarMaxPixelSize)
    XCTAssertNil(cache.loadUIImage(viewerUserId: "v2", avatarUrl: "/api/community/users/b1/avatar?v=2"))
    now.addTimeInterval(10)
    XCTAssertTrue(cache.store(viewerUserId: "v1", avatarUrl: "/api/community/users/b2/avatar", imageData: png))
    now.addTimeInterval(10)
    XCTAssertTrue(cache.store(viewerUserId: "v1", avatarUrl: "/api/community/users/b3/avatar", imageData: png))
    XCTAssertNil(cache.loadData(viewerUserId: "v1", avatarUrl: "/api/community/users/b1/avatar?v=2"))
    now.addTimeInterval(alookLiveAvatarTtlSeconds + 10)
    XCTAssertNil(cache.loadData(viewerUserId: "v1", avatarUrl: "/api/community/users/b3/avatar"))
    let badName = alookLiveAvatarCacheFileName(viewerUserId: "v1", avatarUrl: "/api/community/users/b4/avatar")!
    try Data("corrupt".utf8).write(to: dir.appendingPathComponent(badName))
    XCTAssertNil(cache.loadUIImage(viewerUserId: "v1", avatarUrl: "/api/community/users/b4/avatar"))
    cache.clearAll()
    XCTAssertFalse(FileManager.default.fileExists(atPath: dir.path))
  }

  func testMobileOwnerDeviceStorePersistsIsolatesSignsAndClears() {
    final class MemoryKC: MobileOwnerKeychainBridge {
      var map: [String: Data] = [:]
      func load(account: String) -> Data? { map[account] }
      func save(account: String, data: Data) -> Bool { map[account] = data; return true }
      func delete(account: String?) -> Bool {
        if let account { map.removeValue(forKey: account) } else { map.removeAll() }
        return true
      }
    }
    let kc = MemoryKC()
    let store = MobileOwnerDeviceStore(keychain: kc)
    XCTAssertNil(store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: "iPhone", ownerHandle: nil, create: false))
    let created = store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: "iPhone", ownerHandle: "@alice#1234", create: true)
    XCTAssertNotNil(created)
    XCTAssertEqual(created?.ownerHandle, "alice#1234")
    XCTAssertEqual(created?.devicePubKey.count, 43)
    XCTAssertNotNil(store.sign(ownerUserId: "u_alice", signingInput: "alook-owner-msg-v1\n{\"v\":1}"))
    XCTAssertNil(store.sign(ownerUserId: "u_alice", signingInput: "alook-owner-root-v1\n{\"v\":1}"))
    let goodCert = "{\"v\":1,\"ownerUserId\":\"u_alice\",\"deviceKeyId\":\"\(created!.deviceKeyId)\",\"devicePubKey\":\"\(created!.devicePubKey)\"}"
    XCTAssertTrue(store.saveCert(ownerUserId: "u_alice", ownerRootPubKey: String(repeating: "A", count: 43), certJson: goodCert, minRevocationRev: 3, deviceLabel: nil, ownerHandle: nil))
    XCTAssertTrue(store.clear(ownerUserId: "u_alice", certOnly: true))
    XCTAssertNil(store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: nil, ownerHandle: nil, create: false)?.certJson)
    XCTAssertTrue(store.clear(ownerUserId: nil, certOnly: false))
    XCTAssertTrue(kc.map.isEmpty)
  }
}
