import CoreGraphics
import Foundation
import ImageIO
import Intents
import UniformTypeIdentifiers
import UserNotifications

private let nseAppGroupId = "group.ai.alook.ios"
private let nseDismissalLedgerKey = "alook.mobilePush.dismissalLedger"
private let nseDismissalTtlMs: Int64 = 24 * 60 * 60 * 1000
private let nseMaxDownloadBytes = 2 * 1024 * 1024
private let nseRequestTimeoutSec: TimeInterval = 8

private struct SharedDismissalEntry: Decodable {
  let viewerUserId: String
  let targetId: String
  let watermarkSeq: Int64
  let updatedAtMs: Int64
}

private final class BoundedMediaDownloader: NSObject, URLSessionDataDelegate {
  private let maxBytes: Int
  private var buffer = Data()
  private var failed = false
  private var completion: ((Data?) -> Void)?
  private let lock = NSLock()

  init(maxBytes: Int, completion: @escaping (Data?) -> Void) {
    self.maxBytes = maxBytes
    self.completion = completion
  }

  private func finish(_ data: Data?) {
    lock.lock()
    let cb = completion
    completion = nil
    lock.unlock()
    cb?(data)
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let http = response as? HTTPURLResponse,
          (200...299).contains(http.statusCode),
          response.expectedContentLength <= Int64(maxBytes)
    else {
      failed = true
      completionHandler(.cancel)
      finish(nil)
      return
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard !failed else { return }
    if buffer.count + data.count > maxBytes {
      failed = true
      dataTask.cancel()
      finish(nil)
      return
    }
    buffer.append(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let result = (error == nil && !failed && !buffer.isEmpty) ? buffer : nil
    finish(result)
    session.invalidateAndCancel()
  }
}

final class NotificationService: UNNotificationServiceExtension {
  private let stateLock = NSLock()
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttemptContent: UNMutableNotificationContent?
  private var activeSessions: [URLSession] = []

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    guard let mutable = request.content.mutableCopy() as? UNMutableNotificationContent else {
      contentHandler(request.content)
      return
    }
    stateLock.lock()
    self.contentHandler = contentHandler
    self.bestAttemptContent = mutable
    stateLock.unlock()

    let userInfo = request.content.userInfo
    if shouldSkipAlreadyRead(userInfo: userInfo) {
      deliver(mutable)
      return
    }

    let avatarUrl = trustedMediaURL(userInfo["senderAvatarUrl"] as? String)
    let mediaUrl = trustedMediaURL(userInfo["mediaThumbUrl"] as? String)
    let senderName = (userInfo["senderName"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)

    guard avatarUrl != nil || mediaUrl != nil || (senderName?.isEmpty == false) else {
      deliver(mutable)
      return
    }

    let group = DispatchGroup()
    var avatarJpeg: Data?
    var mediaJpeg: Data?

    if let avatarUrl {
      group.enter()
      downloadBounded(url: avatarUrl) { data in
        if let data { avatarJpeg = self.downsampleToJpeg(data: data, maxPixelSize: 128) }
        group.leave()
      }
    }
    if let mediaUrl {
      group.enter()
      downloadBounded(url: mediaUrl) { data in
        if let data { mediaJpeg = self.downsampleToJpeg(data: data, maxPixelSize: 512) }
        group.leave()
      }
    }

    group.notify(queue: DispatchQueue.global(qos: .userInitiated)) {
      if let mediaJpeg, let attachment = self.createAttachment(jpegData: mediaJpeg) {
        mutable.attachments = [attachment]
      }
      if let senderName, !senderName.isEmpty {
        self.applyCommunicationIntent(
          to: mutable,
          senderId: userInfo["senderId"] as? String,
          senderName: senderName,
          targetId: userInfo["targetId"] as? String,
          avatarData: avatarJpeg
        ) { enriched in
          self.deliver(enriched)
        }
      } else {
        self.deliver(mutable)
      }
    }
  }

  override func serviceExtensionTimeWillExpire() {
    stateLock.lock()
    let sessions = activeSessions
    activeSessions.removeAll()
    let fallback = bestAttemptContent
    stateLock.unlock()
    sessions.forEach { $0.invalidateAndCancel() }
    if let fallback { deliver(fallback) }
  }

  private func deliver(_ content: UNNotificationContent) {
    stateLock.lock()
    let handler = contentHandler
    contentHandler = nil
    bestAttemptContent = nil
    let sessions = activeSessions
    activeSessions.removeAll()
    stateLock.unlock()
    sessions.forEach { $0.finishTasksAndInvalidate() }
    handler?(content)
  }

  private func shouldSkipAlreadyRead(userInfo: [AnyHashable: Any]) -> Bool {
    guard let viewer = userInfo["viewerUserId"] as? String,
          let targetId = userInfo["targetId"] as? String,
          let seq = parsePositiveSeq(userInfo["seq"]),
          let defaults = UserDefaults(suiteName: nseAppGroupId),
          let data = defaults.data(forKey: nseDismissalLedgerKey),
          let entries = try? JSONDecoder().decode([SharedDismissalEntry].self, from: data)
    else { return false }
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    return entries.contains { entry in
      entry.viewerUserId == viewer
        && entry.targetId == targetId
        && entry.updatedAtMs > 0
        && nowMs >= entry.updatedAtMs
        && (nowMs - entry.updatedAtMs) <= nseDismissalTtlMs
        && seq <= entry.watermarkSeq
    }
  }

  private func parsePositiveSeq(_ value: Any?) -> Int64? {
    if let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() {
      let val = num.int64Value
      return val > 0 ? val : nil
    }
    if let str = value as? String, let val = Int64(str), val > 0 { return val }
    return nil
  }

  private func trustedMediaURL(_ raw: String?) -> URL? {
    guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
          !raw.isEmpty,
          raw.utf8.count <= 2048,
          let url = URL(string: raw),
          url.scheme?.lowercased() == "https",
          url.user == nil,
          url.password == nil,
          let host = url.host?.lowercased(),
          host == "alook.ai" || host.hasSuffix(".alook.ai"),
          url.port == nil || url.port == 443,
          !url.path.contains("/api/community/bots/")
    else { return nil }
    return url
  }

  private func downloadBounded(url: URL, completion: @escaping (Data?) -> Void) {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.urlCache = nil
    config.timeoutIntervalForRequest = nseRequestTimeoutSec
    config.timeoutIntervalForResource = nseRequestTimeoutSec

    let delegate = BoundedMediaDownloader(maxBytes: nseMaxDownloadBytes, completion: completion)
    let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    stateLock.lock()
    activeSessions.append(session)
    stateLock.unlock()

    var req = URLRequest(
      url: url,
      cachePolicy: .reloadIgnoringLocalCacheData,
      timeoutInterval: nseRequestTimeoutSec
    )
    req.httpMethod = "GET"
    session.dataTask(with: req).resume()
  }

  private func downsampleToJpeg(data: Data, maxPixelSize: Int) -> Data? {
    autoreleasepool {
      let sourceOpts: [CFString: Any] = [kCGImageSourceShouldCache: false]
      guard let source = CGImageSourceCreateWithData(data as CFData, sourceOpts as CFDictionary) else {
        return nil
      }
      let thumbOpts: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: false,
        kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
      ]
      guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts as CFDictionary) else {
        return nil
      }
      let out = NSMutableData()
      guard let dest = CGImageDestinationCreateWithData(
        out,
        UTType.jpeg.identifier as CFString,
        1,
        nil
      ) else { return nil }
      CGImageDestinationAddImage(dest, cgImage, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
      guard CGImageDestinationFinalize(dest) else { return nil }
      return out as Data
    }
  }

  private func createAttachment(jpegData: Data) -> UNNotificationAttachment? {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("alook-nse-\(UUID().uuidString).jpg")
    do {
      try jpegData.write(to: url, options: .atomic)
      return try UNNotificationAttachment(
        identifier: "media",
        url: url,
        options: [UNNotificationAttachmentOptionsTypeHintKey: UTType.jpeg.identifier]
      )
    } catch {
      try? FileManager.default.removeItem(at: url)
      return nil
    }
  }

  private func applyCommunicationIntent(
    to content: UNMutableNotificationContent,
    senderId: String?,
    senderName: String,
    targetId: String?,
    avatarData: Data?,
    completion: @escaping (UNNotificationContent) -> Void
  ) {
    let handle = INPersonHandle(value: senderId ?? senderName, type: .unknown)
    let avatar = avatarData.map { INImage(imageData: $0) }
    let sender = INPerson(
      personHandle: handle,
      nameComponents: nil,
      displayName: senderName,
      image: avatar,
      contactIdentifier: nil,
      customIdentifier: senderId ?? senderName
    )
    let intent = INSendMessageIntent(
      recipients: nil,
      outgoingMessageType: .outgoingMessageText,
      content: content.body,
      speakableGroupName: content.title.isEmpty ? nil : INSpeakableString(spokenPhrase: content.title),
      conversationIdentifier: targetId ?? content.threadIdentifier,
      serviceName: "Alook",
      sender: sender,
      attachments: nil
    )
    if let avatar {
      intent.setImage(avatar, forParameterNamed: \.sender)
    }
    let interaction = INInteraction(intent: intent, response: nil)
    interaction.direction = .incoming
    interaction.donate { _ in
      let updated = (try? content.updating(from: intent)) ?? content
      completion(updated)
    }
  }
}
