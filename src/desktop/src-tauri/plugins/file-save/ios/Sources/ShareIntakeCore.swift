import Foundation
import ImageIO
import UniformTypeIdentifiers

public enum ShareIntakeConstants {
  public static let appGroupIdentifier = "group.ai.alook.ios"
  public static let directoryName = "share-intake"
  public static let stagingPrefix = ".staging-"
  public static let stagingGraceSeconds: TimeInterval = 30
  public static let maxFiles = 10
  public static let maxFileBytes: Int64 = 25 * 1024 * 1024
  public static let maxTextBytes = 32 * 1024
  public static let maxUrlBytes = 4_096
  public static let maxNameBytes = 180
  public static let maxMimeLength = 127
  public static let ttlSeconds: TimeInterval = 24 * 60 * 60
  public static let maxCacheBytes: UInt64 = 256 * 1024 * 1024
  public static let copyBufferBytes = 64 * 1024
}

public struct StagedShareFileEntry: Codable, Equatable {
  public let fileId: String
  public let stagedName: String
  public let name: String
  public let mime: String
  public let bytes: Int64
  public let width: Int?
  public let height: Int?

  public init(
    fileId: String,
    stagedName: String,
    name: String,
    mime: String,
    bytes: Int64,
    width: Int? = nil,
    height: Int? = nil
  ) {
    self.fileId = fileId
    self.stagedName = stagedName
    self.name = name
    self.mime = mime
    self.bytes = bytes
    self.width = width
    self.height = height
  }
}

public struct StagedShareManifest: Codable, Equatable {
  public let batchId: String
  public let receivedAtMs: Int64
  public let text: String?
  public let url: String?
  public let files: [StagedShareFileEntry]
  public let truncatedFileCount: Int?

  public init(
    batchId: String,
    receivedAtMs: Int64,
    text: String? = nil,
    url: String? = nil,
    files: [StagedShareFileEntry] = [],
    truncatedFileCount: Int? = nil
  ) {
    self.batchId = batchId
    self.receivedAtMs = receivedAtMs
    self.text = text
    self.url = url
    self.files = files
    self.truncatedFileCount = truncatedFileCount
  }
}

public struct ShareIntakeClassifiedText: Equatable {
  public let text: String?
  public let url: String?
}

public enum ShareIntakeProviderRoute: Equatable {
  case fileRepresentation(typeIdentifier: String)
  case fileURL
  case webURL
  case plainText
  case unsupported
}

public struct ShareIntakeSourceItem {
  public let sourceURL: URL
  public let suggestedName: String?
  public let mimeType: String?
  public let typeIdentifier: String?

  public init(
    sourceURL: URL,
    suggestedName: String? = nil,
    mimeType: String? = nil,
    typeIdentifier: String? = nil
  ) {
    self.sourceURL = sourceURL
    self.suggestedName = suggestedName
    self.mimeType = mimeType
    self.typeIdentifier = typeIdentifier
  }
}

public enum ShareIntakeCore {
  private static let reservedWindowsNames: Set<String> = [
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
  ]

  private static let abstractFileTypes: Set<UTType> = [
    .movie, .video, .audiovisualContent, .image, .data, .content, .item, .archive, .audio,
  ]

  public static func resolveProviderRoute(
    typeIdentifiers: [String]
  ) -> ShareIntakeProviderRoute {
    let entries: [(id: String, type: UTType)] = typeIdentifiers.compactMap { id in
      guard !id.isEmpty, let utType = UTType(id) else { return nil }
      return (id, utType)
    }
    let categories: [UTType] = [.movie, .image, .pdf, .data]
    let fileCandidates = entries.filter { entry in
      !entry.type.conforms(to: .url) && !entry.type.conforms(to: .plainText)
    }
    for category in categories {
      if let concrete = fileCandidates.first(where: {
        $0.type.conforms(to: category) && !abstractFileTypes.contains($0.type)
      }) {
        return .fileRepresentation(typeIdentifier: concrete.id)
      }
    }
    for category in categories {
      if let fallback = fileCandidates.first(where: { $0.type.conforms(to: category) }) {
        return .fileRepresentation(typeIdentifier: fallback.id)
      }
    }
    if entries.contains(where: { $0.type.conforms(to: .fileURL) }) {
      return .fileURL
    }
    if entries.contains(where: { $0.type.conforms(to: .url) }) {
      return .webURL
    }
    if entries.contains(where: { $0.type.conforms(to: .plainText) }) {
      return .plainText
    }
    return .unsupported
  }

  public static func appGroupShareIntakeRootURL(
    fileManager: FileManager = .default
  ) -> URL? {
    guard let container = fileManager.containerURL(
      forSecurityApplicationGroupIdentifier: ShareIntakeConstants.appGroupIdentifier
    ) else {
      return nil
    }
    return container.appendingPathComponent(ShareIntakeConstants.directoryName, isDirectory: true)
  }

  public static func cleanText(_ raw: String?) -> String? {
    guard let raw = raw else { return nil }
    let cleaned = raw
      .replacingOccurrences(of: "\0", with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty ? nil : cleaned
  }

  public static func isValidHttpURL(_ candidate: String) -> Bool {
    guard !candidate.isEmpty,
          candidate.utf8.count <= ShareIntakeConstants.maxUrlBytes,
          !candidate.contains("\0"),
          candidate.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
      return false
    }
    guard let components = URLComponents(string: candidate),
          let scheme = components.scheme?.lowercased(),
          (scheme == "http" || scheme == "https"),
          let host = components.host,
          !host.isEmpty else {
      return false
    }
    if let port = components.port {
      return port >= 1 && port <= 65535
    }
    return true
  }

  public static func classifyTextAndURL(
    texts: [String],
    urls: [String]
  ) -> ShareIntakeClassifiedText {
    let cleanedTexts = texts.compactMap(cleanText)
    let cleanedUrls = urls.compactMap(cleanText)

    var resolvedURL: String?
    var textParts: [String] = []

    for candidate in cleanedUrls {
      if resolvedURL == nil && isValidHttpURL(candidate) {
        resolvedURL = candidate
      } else {
        textParts.append(candidate)
      }
    }

    for part in cleanedTexts {
      if resolvedURL == nil && isValidHttpURL(part) {
        resolvedURL = part
      } else if part != resolvedURL {
        textParts.append(part)
      }
    }

    let joined = textParts.isEmpty
      ? nil
      : truncateUTF8(textParts.joined(separator: "\n"), maxBytes: ShareIntakeConstants.maxTextBytes)
    return ShareIntakeClassifiedText(text: joined, url: resolvedURL)
  }

  public static func sanitizeFileName(_ raw: String?, fallbackIndex: Int) -> String {
    let base = (raw ?? "")
      .split(whereSeparator: { $0 == "/" || $0 == "\\" })
      .last
      .map(String.init) ?? ""
    let normalized = base.precomposedStringWithCanonicalMapping
    var filtered = ""
    filtered.reserveCapacity(normalized.count)
    for scalar in normalized.unicodeScalars {
      if scalar.value < 0x20 || scalar.value == 0x7F || CharacterSet.controlCharacters.contains(scalar) {
        continue
      }
      if "<>:\"|?*".unicodeScalars.contains(scalar) {
        filtered.append("_")
      } else {
        filtered.unicodeScalars.append(scalar)
      }
    }
    var name = trimDotsAndWhitespace(filtered)
    if name.isEmpty {
      name = "file-\(fallbackIndex + 1)"
    }
    let stem = name.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
      .first
      .map { String($0).uppercased() } ?? ""
    if reservedWindowsNames.contains(stem) {
      name = "_" + name
    }
    name = trimTrailingDotsAndWhitespace(truncateUTF8(name, maxBytes: ShareIntakeConstants.maxNameBytes))
    return name.isEmpty ? "file-\(fallbackIndex + 1)" : name
  }

  public static func normalizeMime(
    primary: String?,
    typeIdentifier: String? = nil,
    fileExtension: String? = nil
  ) -> String {
    if let primary = primary, let valid = validConcreteMime(primary) {
      return valid
    }
    if let typeIdentifier = typeIdentifier,
       let utType = UTType(typeIdentifier),
       let preferred = utType.preferredMIMEType,
       let valid = validConcreteMime(preferred) {
      return valid
    }
    if let ext = fileExtension,
       !ext.isEmpty,
       let utType = UTType(filenameExtension: ext),
       let preferred = utType.preferredMIMEType,
       let valid = validConcreteMime(preferred) {
      return valid
    }
    return "application/octet-stream"
  }

  public static func validConcreteMime(_ raw: String) -> String? {
    let candidate = raw
      .split(separator: ";", maxSplits: 1)
      .first
      .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
    guard !candidate.isEmpty, candidate.utf8.count <= ShareIntakeConstants.maxMimeLength else {
      return nil
    }
    let parts = candidate.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 2 else { return nil }
    let type = String(parts[0])
    let subtype = String(parts[1])
    guard !type.isEmpty, !subtype.isEmpty, type != "*", subtype != "*" else { return nil }
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789!#$&^_.+-")
    guard type.unicodeScalars.allSatisfy({ allowed.contains($0) }),
          subtype.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
      return nil
    }
    return candidate
  }

  public static func truncateUTF8(_ value: String, maxBytes: Int) -> String {
    if value.utf8.count <= maxBytes { return value }
    var out = ""
    out.reserveCapacity(min(value.count, maxBytes))
    var used = 0
    for ch in value {
      let len = String(ch).utf8.count
      if used + len > maxBytes { break }
      out.append(ch)
      used += len
    }
    return out
  }

  public static func copyBounded(
    from sourceURL: URL,
    to destinationURL: URL,
    maxBytes: Int64 = ShareIntakeConstants.maxFileBytes
  ) -> Int64? {
    guard let input = InputStream(url: sourceURL) else { return nil }
    input.open()
    defer { input.close() }

    FileManager.default.createFile(atPath: destinationURL.path, contents: nil)
    guard let output = try? FileHandle(forWritingTo: destinationURL) else {
      try? FileManager.default.removeItem(at: destinationURL)
      return nil
    }

    var total: Int64 = 0
    let bufferSize = ShareIntakeConstants.copyBufferBytes
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
    defer { buffer.deallocate() }

    var failed = false
    while true {
      let readCount = input.read(buffer, maxLength: bufferSize)
      if readCount < 0 {
        failed = true
        break
      }
      if readCount == 0 {
        break
      }
      total += Int64(readCount)
      if total > maxBytes {
        failed = true
        break
      }
      let data = Data(bytesNoCopy: buffer, count: readCount, deallocator: .none)
      do {
        try output.write(contentsOf: data)
      } catch {
        failed = true
        break
      }
    }

    do {
      try output.synchronize()
      try output.close()
    } catch {
      failed = true
    }

    if failed || total <= 0 {
      try? FileManager.default.removeItem(at: destinationURL)
      return nil
    }
    return total
  }

  public static func probeImageBounds(url: URL) -> (width: Int, height: Int)? {
    let options: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithURL(url as CFURL, options as CFDictionary),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, options as CFDictionary)
            as? [CFString: Any],
          let width = props[kCGImagePropertyPixelWidth] as? Int,
          let height = props[kCGImagePropertyPixelHeight] as? Int,
          width > 0, height > 0 else {
      return nil
    }
    return (width, height)
  }

  private static func excludeFromBackup(_ url: URL) {
    var target = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? target.setResourceValues(values)
  }

  private static func isStagingDirectoryName(_ name: String) -> Bool {
    guard name.hasPrefix(ShareIntakeConstants.stagingPrefix) else { return false }
    let rawId = String(name.dropFirst(ShareIntakeConstants.stagingPrefix.count))
    guard let parsed = UUID(uuidString: rawId) else { return false }
    return parsed.uuidString.lowercased() == rawId
  }

  public static func createBatchDirectory(
    rootURL: URL,
    batchId: String = UUID().uuidString.lowercased(),
    now: Date = Date()
  ) -> (batchId: String, directoryURL: URL)? {
    let fm = FileManager.default
    do {
      try fm.createDirectory(at: rootURL, withIntermediateDirectories: true)
    } catch {
      return nil
    }
    excludeFromBackup(rootURL)
    let normalizedId = batchId.lowercased()
    let stagingName = "\(ShareIntakeConstants.stagingPrefix)\(normalizedId)"
    sweep(rootURL: rootURL, now: now, keepName: stagingName)
    let dir = rootURL.appendingPathComponent(stagingName, isDirectory: true)
    do {
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
    } catch {
      return nil
    }
    excludeFromBackup(dir)
    return (normalizedId, dir)
  }

  public static func stageItem(
    _ item: ShareIntakeSourceItem,
    into batchDirectory: URL,
    slot: Int,
    fallbackIndex: Int,
    maxBytes: Int64 = ShareIntakeConstants.maxFileBytes
  ) -> StagedShareFileEntry? {
    let stagedName = "item-\(slot).bin"
    let destination = batchDirectory.appendingPathComponent(stagedName)
    guard let copiedBytes = copyBounded(
      from: item.sourceURL,
      to: destination,
      maxBytes: maxBytes
    ) else {
      return nil
    }
    let suggestedTrimmed = item.suggestedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let suggestedExt = (suggestedTrimmed as NSString).pathExtension
    let sourceExt = item.sourceURL.pathExtension
    let ext = !suggestedExt.isEmpty ? suggestedExt : sourceExt
    let mime = normalizeMime(
      primary: item.mimeType,
      typeIdentifier: item.typeIdentifier,
      fileExtension: ext.isEmpty ? nil : ext
    )
    let rawName: String?
    if !suggestedTrimmed.isEmpty {
      rawName = suggestedExt.isEmpty && !sourceExt.isEmpty
        ? "\(suggestedTrimmed).\(sourceExt)"
        : suggestedTrimmed
    } else {
      rawName = item.sourceURL.lastPathComponent
    }
    let bounds = mime.hasPrefix("image/") ? probeImageBounds(url: destination) : nil
    return StagedShareFileEntry(
      fileId: "item-\(slot)",
      stagedName: stagedName,
      name: sanitizeFileName(rawName, fallbackIndex: fallbackIndex),
      mime: mime,
      bytes: copiedBytes,
      width: bounds?.width,
      height: bounds?.height
    )
  }

  public static func finalizeBatch(
    batchId: String,
    batchDirectory: URL,
    texts: [String],
    urls: [String],
    files: [StagedShareFileEntry],
    skippedCount: Int,
    nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
  ) -> StagedShareManifest? {
    let fm = FileManager.default
    let normalizedId = batchId.lowercased()
    let classified = classifyTextAndURL(texts: texts, urls: urls)
    if classified.text == nil && classified.url == nil && files.isEmpty {
      try? fm.removeItem(at: batchDirectory)
      return nil
    }
    let manifest = StagedShareManifest(
      batchId: normalizedId,
      receivedAtMs: max(1, nowMs),
      text: classified.text,
      url: classified.url,
      files: files,
      truncatedFileCount: skippedCount > 0 ? skippedCount : nil
    )
    let tmpURL = batchDirectory.appendingPathComponent("manifest.json.tmp")
    let finalURL = batchDirectory.appendingPathComponent("manifest.json")
    let finalDirectory = batchDirectory
      .deletingLastPathComponent()
      .appendingPathComponent(normalizedId, isDirectory: true)
    do {
      let data = try JSONEncoder().encode(manifest)
      try data.write(to: tmpURL, options: [.atomic])
      if fm.fileExists(atPath: finalURL.path) {
        try fm.removeItem(at: finalURL)
      }
      try fm.moveItem(at: tmpURL, to: finalURL)
      excludeFromBackup(batchDirectory)
      if batchDirectory.standardizedFileURL != finalDirectory.standardizedFileURL {
        if fm.fileExists(atPath: finalDirectory.path) {
          try fm.removeItem(at: finalDirectory)
        }
        try fm.moveItem(at: batchDirectory, to: finalDirectory)
        excludeFromBackup(finalDirectory)
      }
      return manifest
    } catch {
      try? fm.removeItem(at: tmpURL)
      try? fm.removeItem(at: batchDirectory)
      return nil
    }
  }

  public static func stageBatch(
    rootURL: URL,
    texts: [String],
    urls: [String],
    items: [ShareIntakeSourceItem],
    now: Date = Date(),
    batchId: String = UUID().uuidString.lowercased(),
    maxBytes: Int64 = ShareIntakeConstants.maxFileBytes
  ) -> StagedShareManifest? {
    guard let created = createBatchDirectory(rootURL: rootURL, batchId: batchId, now: now) else {
      return nil
    }
    var stagedFiles: [StagedShareFileEntry] = []
    var skipped = 0
    for (index, item) in items.enumerated() {
      if stagedFiles.count >= ShareIntakeConstants.maxFiles {
        skipped += 1
        continue
      }
      if let entry = stageItem(
        item,
        into: created.directoryURL,
        slot: stagedFiles.count,
        fallbackIndex: index,
        maxBytes: maxBytes
      ) {
        stagedFiles.append(entry)
      } else {
        skipped += 1
      }
    }
    return finalizeBatch(
      batchId: created.batchId,
      batchDirectory: created.directoryURL,
      texts: texts,
      urls: urls,
      files: stagedFiles,
      skippedCount: skipped,
      nowMs: Int64(now.timeIntervalSince1970 * 1000)
    )
  }

  public static func sweep(
    rootURL: URL,
    now: Date = Date(),
    ttlSeconds: TimeInterval = ShareIntakeConstants.ttlSeconds,
    maxBytes: UInt64 = ShareIntakeConstants.maxCacheBytes,
    keepName: String? = nil
  ) {
    let fm = FileManager.default
    if fm.fileExists(atPath: rootURL.path) {
      excludeFromBackup(rootURL)
    }
    guard let entries = try? fm.contentsOfDirectory(
      at: rootURL,
      includingPropertiesForKeys: [.contentModificationDateKey],
      options: []
    ) else { return }

    let cutoff = now.addingTimeInterval(-ttlSeconds)
    var retained: [(url: URL, modified: Date, size: UInt64)] = []
    var totalBytes: UInt64 = 0

    for entry in entries {
      let name = entry.lastPathComponent
      if let keep = keepName, name == keep { continue }
      let values = try? entry.resourceValues(forKeys: [.contentModificationDateKey])
      let modified = values?.contentModificationDate ?? .distantPast
      if name.hasPrefix(ShareIntakeConstants.stagingPrefix) {
        let withinGrace = isStagingDirectoryName(name)
          && now.timeIntervalSince(modified) < ShareIntakeConstants.stagingGraceSeconds
        if !withinGrace {
          try? fm.removeItem(at: entry)
        }
        continue
      }
      if modified < cutoff {
        try? fm.removeItem(at: entry)
        continue
      }
      let size = directorySize(entry)
      totalBytes += size
      retained.append((entry, modified, size))
    }

    guard totalBytes > maxBytes else { return }
    retained.sort { $0.modified < $1.modified }
    for item in retained {
      if totalBytes <= maxBytes { break }
      try? fm.removeItem(at: item.url)
      totalBytes = totalBytes > item.size ? totalBytes - item.size : 0
    }
  }

  private static func directorySize(_ url: URL) -> UInt64 {
    let fm = FileManager.default
    guard let enumerator = fm.enumerator(
      at: url,
      includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
      options: []
    ) else { return 0 }
    var total: UInt64 = 0
    for case let fileURL as URL in enumerator {
      let values = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
      if values?.isRegularFile == true, let size = values?.fileSize, size > 0 {
        total += UInt64(size)
      }
    }
    return total
  }

  private static func trimDotsAndWhitespace(_ value: String) -> String {
    var result = value
    while let first = result.first, first == "." || first.isWhitespace {
      result.removeFirst()
    }
    return trimTrailingDotsAndWhitespace(result)
  }

  private static func trimTrailingDotsAndWhitespace(_ value: String) -> String {
    var result = value
    while let last = result.last, last == "." || last.isWhitespace {
      result.removeLast()
    }
    return result
  }
}
