import Foundation
import UIKit

let mobilePushDismissalLedgerTtlMs: Int64 = 24 * 60 * 60 * 1000
let mobilePushDismissalLedgerMaxEntries = 256

func mobilePushValidTargetKind(_ value: String) -> Bool { value == "dm" || value == "server" }
func mobilePushValidDismissScope(_ value: String) -> Bool {
  value == "dm" || value == "server" || value == "all"
}

func mobilePushParsePositiveInt64(_ value: Any?) -> Int64? {
  guard let value else { return nil }
  if let number = value as? NSNumber {
    if CFGetTypeID(number) == CFBooleanGetTypeID() { return nil }
    let int64Value = number.int64Value
    guard number.doubleValue.isFinite, number.doubleValue == Double(int64Value), int64Value > 0 else { return nil }
    return int64Value
  }
  guard let text = value as? String, !text.isEmpty, text.first != "0",
        text.allSatisfy({ $0.isASCII && $0.isNumber }), let parsed = Int64(text), parsed > 0
  else { return nil }
  return parsed
}

private func parseOptionalValidated(_ raw: Any?, validate: (String) -> Bool) -> (ok: Bool, value: String?) {
  guard let raw else { return (true, nil) }
  guard let text = raw as? String else { return (false, nil) }
  if text.isEmpty { return (true, nil) }
  return validate(text) ? (true, text) : (false, nil)
}

private func parseOptionalPositiveInt64(_ raw: Any?) -> (ok: Bool, value: Int64?) {
  if raw == nil || (raw as? String)?.isEmpty == true { return (true, nil) }
  guard let parsed = mobilePushParsePositiveInt64(raw) else { return (false, nil) }
  return (true, parsed)
}

struct MobilePushDismissal: Equatable {
  let viewerUserId: String
  let targetId: String?
  let scope: String?
  let readThroughSeq: Int64?
  let issuedAtMs: Int64

  static func from(_ values: [AnyHashable: Any], fallbackNowMs: Int64) -> MobilePushDismissal? {
    guard (values["kind"] as? String) == "dismiss",
          let viewerUserId = values["viewerUserId"] as? String,
          mobilePushValidTargetId(viewerUserId)
    else { return nil }
    let target = parseOptionalValidated(values["targetId"], validate: mobilePushValidTargetId)
    let scope = parseOptionalValidated(values["scope"], validate: mobilePushValidDismissScope)
    let seq = parseOptionalPositiveInt64(values["readThroughSeq"])
    let issued = parseOptionalPositiveInt64(values["issuedAtMs"])
    guard target.ok, scope.ok, seq.ok, issued.ok, target.value != nil || scope.value != nil else { return nil }
    let issuedAtMs = issued.value ?? fallbackNowMs
    guard issuedAtMs > 0 else { return nil }
    return MobilePushDismissal(
      viewerUserId: viewerUserId,
      targetId: target.value,
      scope: scope.value,
      readThroughSeq: seq.value,
      issuedAtMs: issuedAtMs
    )
  }
}

struct PushDismissalLedgerEntry: Codable, Equatable {
  let viewerUserId: String
  let targetId: String
  let watermarkSeq: Int64
  let updatedAtMs: Int64
}

func pushDismissalLedgerIsFresh(updatedAtMs: Int64, nowMs: Int64) -> Bool {
  updatedAtMs > 0 && nowMs >= updatedAtMs && (nowMs - updatedAtMs) <= mobilePushDismissalLedgerTtlMs
}

func pushDismissalLedgerPrune(_ entries: [PushDismissalLedgerEntry], nowMs: Int64) -> ([PushDismissalLedgerEntry], Bool) {
  var byKey: [String: PushDismissalLedgerEntry] = [:]
  var pruned = false
  for item in entries {
    guard mobilePushValidTargetId(item.viewerUserId), mobilePushValidTargetId(item.targetId),
          item.watermarkSeq > 0, pushDismissalLedgerIsFresh(updatedAtMs: item.updatedAtMs, nowMs: nowMs)
    else {
      pruned = true
      continue
    }
    let key = "\(item.viewerUserId):\(item.targetId)"
    let prev = byKey[key]
    if prev != nil { pruned = true }
    byKey[key] = PushDismissalLedgerEntry(
      viewerUserId: item.viewerUserId,
      targetId: item.targetId,
      watermarkSeq: max(prev?.watermarkSeq ?? 0, item.watermarkSeq),
      updatedAtMs: max(prev?.updatedAtMs ?? 0, item.updatedAtMs)
    )
  }
  let sorted = byKey.values.sorted {
    ($0.updatedAtMs, $0.viewerUserId, $0.targetId) < ($1.updatedAtMs, $1.viewerUserId, $1.targetId)
  }
  let bounded = Array(sorted.suffix(mobilePushDismissalLedgerMaxEntries))
  return (bounded, pruned || bounded.count != sorted.count)
}

func pushDismissalLedgerRecord(
  _ current: [PushDismissalLedgerEntry],
  dismissal: MobilePushDismissal,
  nowMs: Int64
) -> [PushDismissalLedgerEntry] {
  guard let targetId = dismissal.targetId, let readThroughSeq = dismissal.readThroughSeq else { return current }
  var next = current
  let prev = next.firstIndex(where: { $0.viewerUserId == dismissal.viewerUserId && $0.targetId == targetId })
    .map { next.remove(at: $0) }
  next.append(PushDismissalLedgerEntry(
    viewerUserId: dismissal.viewerUserId,
    targetId: targetId,
    watermarkSeq: max(prev?.watermarkSeq ?? 0, readThroughSeq),
    updatedAtMs: max(prev?.updatedAtMs ?? 0, nowMs)
  ))
  return pushDismissalLedgerPrune(next, nowMs: nowMs).0
}

func pushDismissalLedgerShouldSuppressAlert(
  _ entries: [PushDismissalLedgerEntry],
  route: MobilePushRoute,
  nowMs: Int64
) -> Bool {
  guard let viewer = route.viewerUserId, let seq = route.seq,
        let entry = entries.first(where: { $0.viewerUserId == viewer && $0.targetId == route.targetId }),
        pushDismissalLedgerIsFresh(updatedAtMs: entry.updatedAtMs, nowMs: nowMs)
  else { return false }
  return Int64(seq) <= entry.watermarkSeq
}

func mobilePushDeliveredNotificationIdentifiersForDismissal(
  dismissal: MobilePushDismissal,
  delivered: [(String, [AnyHashable: Any], Int64)]
) -> [String] {
  delivered.compactMap { identifier, userInfo, deliveredAtMs in
    guard let route = MobilePushRoute.from(userInfo), route.viewerUserId == dismissal.viewerUserId else { return nil }
    if let targetId = dismissal.targetId {
      guard route.targetId == targetId else { return nil }
      if let readThroughSeq = dismissal.readThroughSeq, let seq = route.seq {
        return Int64(seq) <= readThroughSeq ? identifier : nil
      }
      return deliveredAtMs <= dismissal.issuedAtMs ? identifier : nil
    }
    let matches = switch dismissal.scope {
    case "all": true
    case "dm": route.targetKind == "dm" || (route.targetKind == nil && route.serverId == nil)
    case "server": route.targetKind == "server" || route.serverId != nil
    default: false
    }
    return (matches && deliveredAtMs <= dismissal.issuedAtMs) ? identifier : nil
  }
}

final class MobilePushBackgroundFetchCompletion: @unchecked Sendable {
  private let lock = NSLock()
  private var completion: ((UIBackgroundFetchResult) -> Void)?

  init(_ completion: @escaping (UIBackgroundFetchResult) -> Void) { self.completion = completion }

  @discardableResult
  func finish(_ result: UIBackgroundFetchResult) -> Bool {
    lock.lock()
    let callback = completion
    completion = nil
    lock.unlock()
    guard let callback else { return false }
    callback(result)
    return true
  }

  deinit { finish(.noData) }
}
