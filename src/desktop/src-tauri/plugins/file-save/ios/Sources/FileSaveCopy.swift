import Foundation
import CryptoKit

struct FileSaveTransferError: Error, Equatable {
  let code: String
  let message: String
}

enum FileSaveTransferRules {
  static let maxCopyImageBytes: UInt64 = 10 * 1024 * 1024
  private static let pngSignature: [UInt8] = [137, 80, 78, 71, 13, 10, 26, 10]

  static func normalizeAction(_ raw: String?) throws -> String {
    switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case nil, "", "share_out":
      return "share_out"
    case "save_to_files":
      return "save_to_files"
    case "save_to_photos":
      return "save_to_photos"
    default:
      throw FileSaveTransferError(code: "invalid_request", message: "Unsupported transfer action")
    }
  }

  static func isVideoPhotoMime(_ mime: String) throws -> Bool {
    let lower = mime.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower.hasPrefix("image/") { return false }
    if lower.hasPrefix("video/") { return true }
    throw FileSaveTransferError(code: "unsupported_media", message: "Only images and videos can be saved to Photos")
  }

  static func buildShareItems(text: String?, url: String?) throws -> [Any] {
    var items: [Any] = []
    if let trimmedText = text?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedText.isEmpty {
      items.append(trimmedText)
    }
    if let trimmedUrl = url?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedUrl.isEmpty {
      guard let parsed = URL(string: trimmedUrl),
            let scheme = parsed.scheme?.lowercased(),
            scheme == "http" || scheme == "https",
            parsed.host != nil else {
        throw FileSaveTransferError(code: "invalid_request", message: "Share URL is invalid")
      }
      items.append(parsed)
    }
    guard !items.isEmpty else {
      throw FileSaveTransferError(code: "invalid_request", message: "Nothing to share")
    }
    return items
  }

  static func validatePngData(_ data: Data, expectedBytes: UInt64, sha256: String) throws {
    guard expectedBytes > 0, UInt64(data.count) == expectedBytes else {
      throw FileSaveTransferError(code: "invalid_png", message: "Image payload size mismatch")
    }
    guard expectedBytes <= maxCopyImageBytes else {
      throw FileSaveTransferError(code: "image_too_large", message: "Image exceeds the mobile limit")
    }
    guard data.count >= pngSignature.count, Array(data.prefix(pngSignature.count)) == pngSignature else {
      throw FileSaveTransferError(code: "invalid_png", message: "Image payload is not a valid PNG")
    }
    let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    guard digest == sha256 else {
      throw FileSaveTransferError(code: "invalid_png", message: "Image digest mismatch")
    }
  }
}

enum FileSaveCopy {
  static func write(source: URL, destination: URL, bytes expectedBytes: UInt64, sha256: String, cancelled: () -> Bool) throws {
    guard FileManager.default.createFile(atPath: destination.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
    let input = try FileHandle(forReadingFrom: source)
    let output = try FileHandle(forWritingTo: destination)
    defer { try? input.close(); try? output.close() }
    var bytes: UInt64 = 0
    var hash = SHA256()
    while true {
      guard !cancelled() else { throw CocoaError(.userCancelled) }
      guard let data = try input.read(upToCount: 65_536), !data.isEmpty else { break }
      bytes += UInt64(data.count)
      guard bytes <= expectedBytes else { throw CocoaError(.fileReadCorruptFile) }
      try output.write(contentsOf: data)
      hash.update(data: data)
    }
    guard !cancelled(), bytes == expectedBytes,
          hash.finalize().map({ String(format: "%02x", $0) }).joined() == sha256 else { throw CocoaError(.fileReadCorruptFile) }
    try output.synchronize()
    try output.close()
    try input.close()
  }
}
