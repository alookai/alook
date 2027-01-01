import CryptoKit
import Foundation

// Matches MobilePushPlugin.swift's mobilePushValidTargetId for standalone macOS swiftc check.
func mobilePushValidTargetId(_ value: String) -> Bool {
  !value.isEmpty && value.count <= 128 && value.unicodeScalars.allSatisfy { s in
    CharacterSet.alphanumerics.contains(s) || s == "_" || s == "-"
  }
}

// Standalone macOS behavioral check for MobileOwnerDeviceStore (mirrors LiveActivityAttributesCheck).
private func check(_ cond: Bool, _ msg: String) {
  if !cond {
    fputs("FAIL: \(msg)\n", stderr)
    exit(1)
  }
}

private final class InMemoryKeychain: MobileOwnerKeychainBridge {
  var items: [String: Data] = [:]
  func load(account: String) -> Data? { items[account] }
  func save(account: String, data: Data) -> Bool {
    items[account] = data
    return true
  }
  func delete(account: String?) -> Bool {
    if let account { items.removeValue(forKey: account) } else { items.removeAll() }
    return true
  }
}

private func base64UrlDecode(_ value: String) -> Data? {
  var norm = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
  let rem = norm.count % 4
  if rem != 0 { norm += String(repeating: "=", count: 4 - rem) }
  return Data(base64Encoded: norm)
}

enum OwnerDeviceStoreCheck {
  static func main() {
    let kc = InMemoryKeychain()
    let store = MobileOwnerDeviceStore(keychain: kc)

    // 1. Missing record returns nil when create=false; creates Ed25519 key when create=true.
    check(store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: "iPhone 16", ownerHandle: "@alice#1234", create: false) == nil, "create=false must return nil")
    guard let a = store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: "iPhone 16", ownerHandle: "@alice#1234", create: true) else {
      check(false, "create=true must create device")
      return
    }
    check(a.ownerHandle == "alice#1234", "ownerHandle normalized")
    check(a.devicePubKey.count == 43, "43-char b64url Ed25519 pubKey")
    check(a.deviceKeyId.count == 22, "22-char b64url keyId")

    // 2. Reload returns identical keypair; second account is strictly isolated.
    let a2 = store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: nil, ownerHandle: nil, create: false)
    check(a2 == a, "reload returns identical keypair")
    let b = store.loadOrCreate(ownerUserId: "u_bob", deviceLabel: "iPad", ownerHandle: "bob#5678", create: true)!
    check(b.devicePubKey != a.devicePubKey, "multi-account isolation")

    // 3. Domain-prefix enforcement & CryptoKit Ed25519 signature verification.
    let msgInput = "alook-owner-msg-v1\n{\"v\":1,\"scope\":\"message:send\"}"
    guard let sigB64 = store.sign(ownerUserId: "u_alice", signingInput: msgInput),
          let sigData = base64UrlDecode(sigB64),
          let pubData = base64UrlDecode(a.devicePubKey),
          let pubKey = try? Curve25519.Signing.PublicKey(rawRepresentation: pubData) else {
      check(false, "sign failed")
      return
    }
    check(pubKey.isValidSignature(sigData, for: Data(msgInput.utf8)), "CryptoKit verifies Ed25519 signature")
    check(store.sign(ownerUserId: "u_alice", signingInput: "alook-owner-root-v1\n{}") == nil, "disallowed domain rejected")
    check(store.sign(ownerUserId: "u_alice", signingInput: "alook-owner-msg-v1\n" + String(repeating: "x", count: 17_000)) == nil, "oversize input rejected")

    // 4. SaveCert enforces ownerUserId / deviceKeyId / devicePubKey binding + monotonic minRevocationRev.
    let rootPub = String(repeating: "A", count: 43)
    let badCert = "{\"v\":1,\"ownerUserId\":\"u_bob\",\"deviceKeyId\":\"\(a.deviceKeyId)\",\"devicePubKey\":\"\(a.devicePubKey)\"}"
    check(!store.saveCert(ownerUserId: "u_alice", ownerRootPubKey: rootPub, certJson: badCert, minRevocationRev: 1, deviceLabel: nil, ownerHandle: nil), "wrong owner cert rejected")
    let goodCert = "{\"v\":1,\"ownerUserId\":\"u_alice\",\"deviceKeyId\":\"\(a.deviceKeyId)\",\"devicePubKey\":\"\(a.devicePubKey)\"}"
    check(store.saveCert(ownerUserId: "u_alice", ownerRootPubKey: rootPub, certJson: goodCert, minRevocationRev: 5, deviceLabel: nil, ownerHandle: nil), "valid cert saved")
    check(store.saveCert(ownerUserId: "u_alice", ownerRootPubKey: rootPub, certJson: goodCert, minRevocationRev: 2, deviceLabel: nil, ownerHandle: nil), "monotonic rev floor kept")
    let withCert = store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: nil, ownerHandle: nil, create: false)!
    check(withCert.certJson == goodCert && withCert.minRevocationRev == 5, "cert persisted with max rev")

    // 4b. Root replacement resets minRevocationRev to the new root's floor (P1-5).
    let rootPub2 = String(repeating: "B", count: 43)
    check(store.saveCert(ownerUserId: "u_alice", ownerRootPubKey: rootPub2, certJson: goodCert, minRevocationRev: 1, deviceLabel: nil, ownerHandle: nil), "new root saves cert")
    let afterRootReplace = store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: nil, ownerHandle: nil, create: false)!
    check(afterRootReplace.ownerRootPubKey == rootPub2 && afterRootReplace.minRevocationRev == 1, "root replacement resets minRevocationRev")

    // 5. clear(certOnly: true) keeps keypair, wipes cert; clear(ownerUserId: nil) wipes all.
    check(store.clear(ownerUserId: "u_alice", certOnly: true), "certOnly clear succeeds")
    let afterCertClear = store.loadOrCreate(ownerUserId: "u_alice", deviceLabel: nil, ownerHandle: nil, create: false)!
    check(afterCertClear.devicePubKey == a.devicePubKey && afterCertClear.certJson == nil && afterCertClear.minRevocationRev == 0, "cert cleared, key kept")
    check(store.clear(ownerUserId: nil, certOnly: false), "global clear succeeds")
    check(kc.items.isEmpty, "all keychain items deleted")

    // 6. Space-containing ownerHandle support + basic Swift guard cases.
    let spaced = store.loadOrCreate(ownerUserId: "u_evan", deviceLabel: "iPhone", ownerHandle: " @Evan You#6524 ", create: true)!
    check(spaced.ownerHandle == "Evan You#6524", "single internal space handle preserved")
    let spaced2 = store.loadOrCreate(ownerUserId: "u_john", deviceLabel: "iPhone", ownerHandle: "John Doe#1234", create: true)!
    check(spaced2.ownerHandle == "John Doe#1234", "John Doe handle preserved")
    for bad in ["a/b#6524", "a@b#6524", "a#b#6524", "x#123", "nohash", ""] {
      let uid = "u_bad_\(bad.hashValue & 0x7fff_ffff)"
      let rec = store.loadOrCreate(ownerUserId: uid, deviceLabel: "iPhone", ownerHandle: bad, create: true)!
      check(rec.ownerHandle == nil, "unsafe handle rejected: \(bad)")
    }

    print("MobileOwnerDeviceStore behavioral check PASSED (7/7)")
  }
}

OwnerDeviceStoreCheck.main()
