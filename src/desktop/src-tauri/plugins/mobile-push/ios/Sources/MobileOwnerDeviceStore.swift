import CryptoKit
import Foundation
import Security
#if canImport(Tauri)
import Tauri
#endif

private let mobileOwnerDeviceService = "ai.alook.mobile.owner-device-auth"
private let mobileOwnerSignDomains = ["alook-owner-msg-v1\n", "alook-owner-ctrl-v1\n", "alook-owner-renew-v1\n"]
private let mobileOwnerMaxSignInputBytes = 16 * 1024

private func matches(_ s: String, _ p: String) -> Bool {
  s.range(of: p, options: .regularExpression) == s.startIndex..<s.endIndex
}
private func b64UrlEnc(_ d: Data) -> String {
  d.base64EncodedString().replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}
private func b64UrlDec(_ v: String) -> Data? {
  let n = v.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
  return Data(base64Encoded: n + String(repeating: "=", count: (4 - n.count % 4) % 4))
}
private func cleanHandle(_ raw: String?) -> String? {
  // Full isSafeAlookHandle filtering runs in Rust mobile_owner_auth_runtime; keep a basic guard here.
  guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
  let body = s.hasPrefix("@") ? String(s.dropFirst()) : s
  guard let hashIdx = body.lastIndex(of: "#") else { return nil }
  let name = body[..<hashIdx]
  let disc = body[body.index(after: hashIdx)...]
  guard !name.isEmpty, name.count <= 80, disc.count >= 4,
        disc.allSatisfy(\.isASCII), disc.allSatisfy(\.isNumber),
        !name.contains("/"), !name.contains("@"), !name.contains("#") else { return nil }
  return body
}
private func cleanLabel(_ raw: String?) -> String? {
  let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return !s.isEmpty && s.count <= 120 ? s : nil
}

protocol MobileOwnerKeychainBridge: AnyObject {
  func load(account: String) -> Data?
  func save(account: String, data: Data) -> Bool
  func delete(account: String?) -> Bool
}

final class SecurityMobileOwnerKeychainBridge: MobileOwnerKeychainBridge {
  private let service: String
  init(service: String = mobileOwnerDeviceService) { self.service = service }
  private func query(_ acct: String?, _ extra: [String: Any] = [:]) -> [String: Any] {
    var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
    if let acct { q[kSecAttrAccount as String] = acct }
    return q.merging(extra) { _, r in r }
  }
  func load(account: String) -> Data? {
    var item: CFTypeRef?
    let q = query(account, [kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne])
    return SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess ? (item as? Data) : nil
  }
  func save(account: String, data: Data) -> Bool {
    let add = query(account, [
      kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ])
    var st = SecItemAdd(add as CFDictionary, nil)
    if st == errSecDuplicateItem {
      st = SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    }
    return st == errSecSuccess
  }
  func delete(account: String?) -> Bool {
    let st = SecItemDelete(query(account) as CFDictionary)
    return st == errSecSuccess || st == errSecItemNotFound
  }
}

struct MobileOwnerDeviceRecordPublic: Codable, Equatable {
  let deviceId: String
  let deviceKeyId: String
  let devicePubKey: String
  let ownerUserId: String
  var deviceLabel: String
  var ownerHandle: String?
  var ownerRootPubKey: String?
  var certJson: String?
  var minRevocationRev: UInt64
}
private struct MobileOwnerDeviceSecretRecord: Codable {
  let seedB64: String
  var pub: MobileOwnerDeviceRecordPublic
}

final class MobileOwnerDeviceStore {
  static let shared = MobileOwnerDeviceStore()
  private let keychain: MobileOwnerKeychainBridge
  private let lock = NSLock()
  init(keychain: MobileOwnerKeychainBridge = SecurityMobileOwnerKeychainBridge()) { self.keychain = keychain }
  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
  private func readSecret(_ uid: String) -> MobileOwnerDeviceSecretRecord? {
    guard mobilePushValidTargetId(uid), let data = keychain.load(account: uid) else { return nil }
    guard let rec = try? JSONDecoder().decode(MobileOwnerDeviceSecretRecord.self, from: data),
          rec.pub.ownerUserId == uid, !rec.pub.deviceId.isEmpty, !rec.pub.deviceLabel.isEmpty,
          matches(rec.pub.deviceKeyId, "^[A-Za-z0-9_-]{22}$"),
          matches(rec.pub.devicePubKey, "^[A-Za-z0-9_-]{43}$") else {
      _ = keychain.delete(account: uid)
      return nil
    }
    return rec
  }
  private func writeSecret(_ rec: MobileOwnerDeviceSecretRecord) -> Bool {
    (try? JSONEncoder().encode(rec)).map { keychain.save(account: rec.pub.ownerUserId, data: $0) } ?? false
  }
  func loadOrCreate(
    ownerUserId: String, deviceLabel: String?, ownerHandle: String?, create: Bool
  ) -> MobileOwnerDeviceRecordPublic? {
    withLock {
      guard mobilePushValidTargetId(ownerUserId) else { return nil }
      let vLabel = cleanLabel(deviceLabel)
      let vHandle = cleanHandle(ownerHandle)
      if var ex = readSecret(ownerUserId) {
        let nl = vLabel ?? ex.pub.deviceLabel
        let nh = vHandle ?? ex.pub.ownerHandle
        if nl != ex.pub.deviceLabel || nh != ex.pub.ownerHandle {
          ex.pub.deviceLabel = nl
          ex.pub.ownerHandle = nh
          _ = writeSecret(ex)
        }
        return ex.pub
      }
      guard create, let label = vLabel else { return nil }
      let key = Curve25519.Signing.PrivateKey()
      let rawPub = key.publicKey.rawRepresentation
      let rand = Data((0..<12).map { _ in UInt8.random(in: 0...255) })
      let pub = MobileOwnerDeviceRecordPublic(
        deviceId: "dev_\(b64UrlEnc(rand))", deviceKeyId: b64UrlEnc(Data(SHA256.hash(data: rawPub).prefix(16))),
        devicePubKey: b64UrlEnc(rawPub), ownerUserId: ownerUserId, deviceLabel: label,
        ownerHandle: vHandle, ownerRootPubKey: nil, certJson: nil, minRevocationRev: 0
      )
      return writeSecret(.init(seedB64: b64UrlEnc(key.rawRepresentation), pub: pub)) ? pub : nil
    }
  }
  func saveCert(
    ownerUserId: String, ownerRootPubKey: String, certJson: String,
    minRevocationRev: UInt64, deviceLabel: String?, ownerHandle: String?
  ) -> Bool {
    withLock {
      guard matches(ownerRootPubKey, "^[A-Za-z0-9_-]{43}$"), var ex = readSecret(ownerUserId),
            let certData = certJson.data(using: .utf8),
            let obj = (try? JSONSerialization.jsonObject(with: certData)) as? [String: Any],
            (obj["ownerUserId"] as? String) == ownerUserId, (obj["deviceKeyId"] as? String) == ex.pub.deviceKeyId,
            (obj["devicePubKey"] as? String) == ex.pub.devicePubKey else { return false }
      ex.pub.deviceLabel = cleanLabel(deviceLabel) ?? ex.pub.deviceLabel
      ex.pub.ownerHandle = cleanHandle(ownerHandle) ?? ex.pub.ownerHandle
      ex.pub.minRevocationRev = ex.pub.ownerRootPubKey == ownerRootPubKey
        ? max(ex.pub.minRevocationRev, minRevocationRev) : minRevocationRev
      ex.pub.ownerRootPubKey = ownerRootPubKey
      ex.pub.certJson = certJson
      return writeSecret(ex)
    }
  }
  func sign(ownerUserId: String, signingInput: String) -> String? {
    withLock {
      guard mobileOwnerSignDomains.contains(where: signingInput.hasPrefix),
            let payload = signingInput.data(using: .utf8), payload.count <= mobileOwnerMaxSignInputBytes,
            let ex = readSecret(ownerUserId), let seed = b64UrlDec(ex.seedB64), seed.count == 32,
            let privKey = try? Curve25519.Signing.PrivateKey(rawRepresentation: seed),
            let sig = try? privKey.signature(for: payload) else { return nil }
      return b64UrlEnc(sig)
    }
  }
  func clear(ownerUserId: String?, certOnly: Bool) -> Bool {
    withLock {
      guard let ownerUserId else { return keychain.delete(account: nil) }
      guard mobilePushValidTargetId(ownerUserId) else { return false }
      if !certOnly { return keychain.delete(account: ownerUserId) }
      guard var ex = readSecret(ownerUserId) else { return true }
      ex.pub.ownerRootPubKey = nil
      ex.pub.certJson = nil
      ex.pub.minRevocationRev = 0
      return writeSecret(ex)
    }
  }
}

#if canImport(Tauri)
private struct OwnerDeviceAuthArgs: Decodable {
  let action: String
  let ownerUserId, deviceLabel, ownerHandle, ownerRootPubKey, certJson, signingInput: String?
  let create, certOnly: Bool?
  let minRevocationRev: UInt64?
}
extension MobilePushPlugin {
  @objc public func ownerDeviceAuth(_ invoke: Invoke) {
    guard let a = try? invoke.parseArgs(OwnerDeviceAuthArgs.self) else {
      return invoke.reject("Owner device auth payload is invalid", code: "invalid_request")
    }
    let s = MobileOwnerDeviceStore.shared
    switch a.action {
    case "load":
      guard let uid = a.ownerUserId else { return invoke.reject("Owner user id required", code: "invalid_request") }
      if let r = s.loadOrCreate(
        ownerUserId: uid, deviceLabel: a.deviceLabel, ownerHandle: a.ownerHandle, create: a.create ?? false
      ) { invoke.resolve(r) } else { invoke.resolve() }
    case "saveCert":
      guard let uid = a.ownerUserId, let root = a.ownerRootPubKey, let cert = a.certJson, s.saveCert(
        ownerUserId: uid, ownerRootPubKey: root, certJson: cert,
        minRevocationRev: a.minRevocationRev ?? 0, deviceLabel: a.deviceLabel, ownerHandle: a.ownerHandle
      ) else { return invoke.reject("Owner device cert could not be stored", code: "store_unavailable") }
      invoke.resolve()
    case "sign":
      guard let uid = a.ownerUserId, let input = a.signingInput, let sig = s.sign(ownerUserId: uid, signingInput: input)
      else { return invoke.reject("Owner device signing failed", code: "sign_failed") }
      invoke.resolve(["signature": sig])
    case "clear":
      _ = s.clear(ownerUserId: a.ownerUserId, certOnly: a.certOnly ?? false)
      invoke.resolve()
    default: invoke.reject("Unknown owner device action", code: "invalid_request")
    }
  }
}
#endif
