import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

public let alookLiveAvatarMaxPixelSize = 64
public let alookLiveAvatarMaxFileBytes = 16 * 1024
public let alookLiveAvatarMaxFiles = 32
public let alookLiveAvatarMaxTotalBytes = 512 * 1024
public let alookLiveAvatarTtlSeconds: TimeInterval = 7 * 24 * 60 * 60
private let alookAvatarIdRe = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,128}$")
private let alookAvatarVerRe = try! NSRegularExpression(pattern: "^[1-9]\\d*$")
private let alookAvatarKeys: Set<URLResourceKey> = [
  .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey,
]

private func matchAvatar(_ s: String, _ re: NSRegularExpression) -> Bool {
  let r = NSRange(s.startIndex..<s.endIndex, in: s)
  return re.firstMatch(in: s, range: r)?.range == r
}

public func alookNormalizeLiveAvatarUrl(_ raw: String?) -> String? {
  guard let t = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
        !t.isEmpty, t.utf8.count <= 2048, !t.contains(".."),
        t.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)) == nil,
        let url = URL(string: t.hasPrefix("/api/community/users/") ? "https://alook.ai\(t)" : t),
        url.scheme?.lowercased() == "https", url.user == nil, url.password == nil,
        url.port == nil || url.port == 443,
        let host = url.host?.lowercased(), host == "alook.ai" || host.hasSuffix(".alook.ai")
  else { return nil }
  let c = url.pathComponents
  guard c.count == 6, c[1] == "api", c[2] == "community", c[3] == "users", c[5] == "avatar",
        matchAvatar(c[4], alookAvatarIdRe)
  else { return nil }
  let ver = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
    .first(where: { $0.name == "v" })?.value.flatMap { matchAvatar($0, alookAvatarVerRe) ? $0 : nil }
  return "/api/community/users/\(c[4])/avatar" + (ver.map { "?v=\($0)" } ?? "")
}

public func alookLiveAvatarCacheFileName(viewerUserId: String?, avatarUrl: String?) -> String? {
  guard let viewer = viewerUserId, matchAvatar(viewer, alookAvatarIdRe),
        let canonical = alookNormalizeLiveAvatarUrl(avatarUrl)
  else { return nil }
  return SHA256.hash(data: Data("\(viewer)\n\(canonical)".utf8)).map { String(format: "%02x", $0) }.joined() + ".jpg"
}

public func alookDownsampleImageToJpeg(
  _ rawData: Data, maxPixelSize: Int = alookLiveAvatarMaxPixelSize,
  maxFileBytes: Int? = alookLiveAvatarMaxFileBytes, qualities: [Double] = [0.80, 0.65, 0.50]
) -> Data? {
  guard !rawData.isEmpty else { return nil }
  return autoreleasepool {
    let opts: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: false, kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    guard let src = CGImageSourceCreateWithData(rawData as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          let img = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary),
          (1...maxPixelSize).contains(img.width), (1...maxPixelSize).contains(img.height)
    else { return nil }
    for q in qualities {
      let out = NSMutableData()
      guard let dst = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else {
        return nil
      }
      CGImageDestinationAddImage(dst, img, [kCGImageDestinationLossyCompressionQuality: q] as CFDictionary)
      if CGImageDestinationFinalize(dst), out.length > 0, maxFileBytes.map({ out.length <= $0 }) ?? true {
        return out as Data
      }
    }
    return nil
  }
}

public final class AlookLiveAvatarCache: @unchecked Sendable {
  public static let shared = AlookLiveAvatarCache()
  private let lock = NSLock()
  private let fm = FileManager.default
  private let dirProvider: () -> URL?
  private let now: () -> Date
  private let maxFiles: Int
  private let maxTotalBytes: Int

  public init(
    directory: URL? = nil, now: @escaping () -> Date = { Date() },
    maxFiles: Int = alookLiveAvatarMaxFiles, maxTotalBytes: Int = alookLiveAvatarMaxTotalBytes
  ) {
    self.dirProvider = directory.map { d in { d } } ?? {
      FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.ai.alook.ios")?
        .appendingPathComponent("live-avatars", isDirectory: true)
    }
    self.now = now
    self.maxFiles = maxFiles
    self.maxTotalBytes = maxTotalBytes
  }

  @discardableResult
  public func store(viewerUserId: String?, avatarUrl: String?, imageData: Data) -> Bool {
    guard let name = alookLiveAvatarCacheFileName(viewerUserId: viewerUserId, avatarUrl: avatarUrl),
          let jpeg = alookDownsampleImageToJpeg(imageData)
    else { return false }
    lock.lock()
    defer { lock.unlock() }
    guard var dir = dirProvider(), (try? fm.createDirectory(at: dir, withIntermediateDirectories: true)) != nil else {
      return false
    }
    var rv = URLResourceValues()
    rv.isExcludedFromBackup = true
    try? dir.setResourceValues(rv)
    var target = dir.appendingPathComponent(name, isDirectory: false)
    guard (try? jpeg.write(to: target, options: .atomic)) != nil else { return false }
    try? target.setResourceValues(rv)
    try? fm.setAttributes([.modificationDate: now()], ofItemAtPath: target.path)
    pruneUnlocked(dir: dir)
    return true
  }

  public func loadData(viewerUserId: String?, avatarUrl: String?) -> Data? {
    guard let name = alookLiveAvatarCacheFileName(viewerUserId: viewerUserId, avatarUrl: avatarUrl) else { return nil }
    lock.lock()
    defer { lock.unlock() }
    guard let file = dirProvider()?.appendingPathComponent(name, isDirectory: false) else { return nil }
    let current = now()
    guard validMeta(file, cutoff: current.addingTimeInterval(-alookLiveAvatarTtlSeconds)) != nil else {
      try? fm.removeItem(at: file)
      return nil
    }
    guard let data = try? Data(contentsOf: file), (1...alookLiveAvatarMaxFileBytes).contains(data.count) else {
      return nil
    }
    try? fm.setAttributes([.modificationDate: current], ofItemAtPath: file.path)
    return data
  }

  #if canImport(UIKit)
  public func loadUIImage(viewerUserId: String?, avatarUrl: String?) -> UIImage? {
    loadData(viewerUserId: viewerUserId, avatarUrl: avatarUrl)
      .flatMap(UIImage.init(data:)).flatMap { $0.size.width > 0 && $0.size.height > 0 ? $0 : nil }
  }
  #endif

  public func clearAll() {
    lock.lock()
    defer { lock.unlock() }
    if let dir = dirProvider() { try? fm.removeItem(at: dir) }
  }

  private func validMeta(_ url: URL, cutoff: Date) -> (Int, Date)? {
    guard let v = try? url.resourceValues(forKeys: alookAvatarKeys),
          v.isRegularFile == true, v.isSymbolicLink != true,
          let size = v.fileSize, (1...alookLiveAvatarMaxFileBytes).contains(size),
          let mtime = v.contentModificationDate, mtime >= cutoff
    else { return nil }
    return (size, mtime)
  }

  private func pruneUnlocked(dir: URL) {
    guard let urls = try? fm.contentsOfDirectory(
      at: dir, includingPropertiesForKeys: Array(alookAvatarKeys), options: [.skipsHiddenFiles]
    ) else { return }
    let cutoff = now().addingTimeInterval(-alookLiveAvatarTtlSeconds)
    var kept: [(URL, Int, Date)] = []
    for url in urls {
      if let (size, mtime) = validMeta(url, cutoff: cutoff) { kept.append((url, size, mtime)) }
      else { try? fm.removeItem(at: url) }
    }
    kept.sort { $0.2 < $1.2 }
    var total = kept.reduce(0) { $0 + $1.1 }
    var count = kept.count
    for (url, size, _) in kept where count > maxFiles || total > maxTotalBytes {
      try? fm.removeItem(at: url)
      count -= 1
      total -= size
    }
  }
}
