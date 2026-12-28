import Foundation
import Photos
import Tauri
import UIKit
import UniformTypeIdentifiers
import WebKit

struct ExportArgs: Decodable {
  let attemptId: String
  let path: String
  let name: String
  let mime: String
  let bytes: UInt64
  let sha256: String
  let action: String?
}
struct CopyImageArgs: Decodable {
  let attemptId: String
  let path: String
  let bytes: UInt64
  let sha256: String
}
struct ShareTextArgs: Decodable {
  let title: String?
  let text: String?
  let url: String?
}
struct CancelArgs: Decodable { let attemptId: String }
struct ExportResult: Encodable { let attemptId: String; let status: String; let destination: String }
struct ShareTextResult: Encodable { let status: String; let destination: String }

private enum FileSaveShareCache {
  static let directoryName = "alook-files"
  static let ttlSeconds: TimeInterval = 60 * 60
  static let maxTotalBytes: UInt64 = 256 * 1024 * 1024

  static func rootURL() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent(directoryName, isDirectory: true)
  }

  static func sweep(
    root: URL = rootURL(),
    now: Date = Date(),
    ttl: TimeInterval = ttlSeconds,
    maxBytes: UInt64 = maxTotalBytes,
    keepName: String? = nil
  ) {
    let fm = FileManager.default
    guard let entries = try? fm.contentsOfDirectory(
      at: root,
      includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey, .isDirectoryKey],
      options: []
    ) else { return }

    let cutoff = now.addingTimeInterval(-ttl)
    var retained: [(url: URL, modified: Date, size: UInt64)] = []
    var totalBytes: UInt64 = 0

    for entry in entries {
      if let keepName = keepName, entry.lastPathComponent == keepName { continue }
      let values = try? entry.resourceValues(forKeys: [.contentModificationDateKey])
      let modified = values?.contentModificationDate ?? Date.distantPast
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
}

private func configureCenteredPopover(_ controller: UIViewController, presenter: UIViewController) {
  if let popover = controller.popoverPresentationController {
    popover.sourceView = presenter.view
    popover.sourceRect = CGRect(
      x: presenter.view.bounds.midX,
      y: presenter.view.bounds.midY,
      width: 1,
      height: 1
    )
    popover.permittedArrowDirections = []
  }
}

final class ExportSession: NSObject, UIAdaptivePresentationControllerDelegate, UIDocumentPickerDelegate {
  let attemptId: String
  let invoke: Invoke
  let directory: URL?
  var activityPicker: UIActivityViewController?
  var documentPicker: UIDocumentPickerViewController?
  private let lock = NSLock()
  private var stopped = false
  var cancelled: Bool {
    get { lock.lock(); defer { lock.unlock() }; return stopped }
    set { lock.lock(); stopped = newValue; lock.unlock() }
  }
  var finished = false
  var release: (() -> Void)?

  init(_ attemptId: String, _ invoke: Invoke, _ directory: URL?) {
    self.attemptId = attemptId
    self.invoke = invoke
    self.directory = directory
  }

  func finish(
    _ status: String,
    destination: String = "",
    errorCode: String = "write_failed",
    errorMessage: String = "File export failed",
    keepDirectory: Bool = false
  ) {
    if !Thread.isMainThread {
      DispatchQueue.main.async {
        self.finish(
          status,
          destination: destination,
          errorCode: errorCode,
          errorMessage: errorMessage,
          keepDirectory: keepDirectory
        )
      }
      return
    }
    guard !finished else { return }
    finished = true
    activityPicker?.completionWithItemsHandler = nil
    activityPicker?.presentationController?.delegate = nil
    documentPicker?.delegate = nil
    documentPicker?.presentationController?.delegate = nil
    if status == "error" {
      invoke.reject(errorMessage, code: errorCode)
    } else {
      invoke.resolve(ExportResult(attemptId: attemptId, status: status, destination: destination))
    }
    if !keepDirectory, let directoryToDelete = directory {
      DispatchQueue.global(qos: .utility).async {
        try? FileManager.default.removeItem(at: directoryToDelete)
      }
    }
    release?()
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish("saved", destination: "files")
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish("cancelled")
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish("cancelled")
  }

  func cancel() {
    if !Thread.isMainThread {
      DispatchQueue.main.async { self.cancel() }
      return
    }
    cancelled = true
    let activeController: UIViewController? = activityPicker ?? documentPicker
    if let picker = activeController {
      if picker.presentingViewController != nil && !picker.isBeingPresented {
        picker.dismiss(animated: true) { self.finish("cancelled") }
      } else {
        self.finish("cancelled")
      }
    }
  }
}

final class ShareTextSession: NSObject, UIAdaptivePresentationControllerDelegate {
  let invoke: Invoke
  weak var picker: UIActivityViewController?
  var finished = false
  var release: (() -> Void)?

  init(_ invoke: Invoke) {
    self.invoke = invoke
  }

  func finish(_ status: String, errorCode: String = "write_failed", errorMessage: String = "Share failed") {
    if !Thread.isMainThread {
      DispatchQueue.main.async { self.finish(status, errorCode: errorCode, errorMessage: errorMessage) }
      return
    }
    guard !finished else { return }
    finished = true
    picker?.completionWithItemsHandler = nil
    picker?.presentationController?.delegate = nil
    if status == "error" {
      invoke.reject(errorMessage, code: errorCode)
    } else {
      invoke.resolve(ShareTextResult(status: status, destination: status == "started" ? "share" : ""))
    }
    release?()
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish("cancelled")
  }
}

final class FileSavePlugin: Plugin {
  private var session: ExportSession?
  private var shareTextSession: ShareTextSession?
  private let queue = DispatchQueue(label: "ai.alook.file-save")
  private var cancelledAttempts = Set<String>()

  override func load(webview: WKWebView) {
    let activeId = session?.attemptId
    queue.async {
      FileSaveShareCache.sweep(keepName: activeId)
      if let intakeRoot = ShareIntakeCore.appGroupShareIntakeRootURL() {
        ShareIntakeCore.sweep(rootURL: intakeRoot)
      }
    }
  }

  @objc public func cancel(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(CancelArgs.self)
    DispatchQueue.main.async {
      if self.session?.attemptId == args.attemptId {
        self.session?.cancel()
      } else {
        if self.cancelledAttempts.count > 128 { self.cancelledAttempts.removeAll() }
        self.cancelledAttempts.insert(args.attemptId)
      }
      invoke.resolve()
    }
  }

  @objc public func copyImage(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(CopyImageArgs.self)
    DispatchQueue.main.async {
      guard self.session == nil, self.shareTextSession == nil else {
        invoke.reject("Another file is being saved", code: "busy")
        return
      }
      let session = ExportSession(args.attemptId, invoke, nil)
      session.release = { [weak self] in self?.session = nil }
      self.session = session
      self.queue.async {
        do {
          let source = try self.validateStagedSource(attemptId: args.attemptId, path: args.path, name: nil)
          let data = try Data(contentsOf: source, options: .mappedIfSafe)
          try FileSaveTransferRules.validatePngData(data, expectedBytes: args.bytes, sha256: args.sha256)
          DispatchQueue.main.async {
            if session.cancelled {
              session.finish("cancelled")
              return
            }
            UIPasteboard.general.setData(data, forPasteboardType: UTType.png.identifier)
            session.finish("copied", destination: "clipboard")
          }
        } catch let failure as FileSaveTransferError {
          session.finish("error", errorCode: failure.code, errorMessage: failure.message)
        } catch {
          session.finish("error", errorCode: "write_failed", errorMessage: "Could not copy image")
        }
      }
    }
  }

  @objc public func shareText(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ShareTextArgs.self)
    let items: [Any]
    do {
      items = try FileSaveTransferRules.buildShareItems(text: args.text, url: args.url)
    } catch let failure as FileSaveTransferError {
      invoke.reject(failure.message, code: failure.code)
      return
    }
    let subject = args.title?.trimmingCharacters(in: .whitespacesAndNewlines)
    DispatchQueue.main.async {
      guard self.session == nil, self.shareTextSession == nil else {
        invoke.reject("Another transfer is in progress", code: "busy")
        return
      }
      guard let presenter = self.manager.viewController,
            presenter.presentedViewController == nil,
            presenter.view.window != nil else {
        invoke.reject("Share sheet is unavailable", code: "unavailable")
        return
      }
      let textSession = ShareTextSession(invoke)
      textSession.release = { [weak self] in self?.shareTextSession = nil }
      self.shareTextSession = textSession
      let picker = UIActivityViewController(activityItems: items, applicationActivities: nil)
      if let subject = subject, !subject.isEmpty {
        picker.setValue(subject, forKey: "subject")
      }
      textSession.picker = picker
      picker.completionWithItemsHandler = { [weak textSession] _, completed, _, error in
        textSession?.finish(error != nil ? "error" : completed ? "started" : "cancelled")
      }
      configureCenteredPopover(picker, presenter: presenter)
      presenter.present(picker, animated: true)
      picker.presentationController?.delegate = textSession
    }
  }

  @objc public func exportFile(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ExportArgs.self)
    DispatchQueue.main.async {
      guard self.session == nil, self.shareTextSession == nil else {
        invoke.reject("Another file is being saved", code: "busy")
        return
      }
      if self.cancelledAttempts.remove(args.attemptId) != nil {
        invoke.resolve(ExportResult(attemptId: args.attemptId, status: "cancelled", destination: ""))
        return
      }
      self.cancelledAttempts.removeAll()
      let root = FileSaveShareCache.rootURL()
      let directory = root.appendingPathComponent(args.attemptId, isDirectory: true)
      let session = ExportSession(args.attemptId, invoke, directory)
      session.release = { [weak self] in self?.session = nil }
      self.session = session
      self.queue.async {
        do {
          let action = try FileSaveTransferRules.normalizeAction(args.action)
          let source = try self.validateStagedSource(attemptId: args.attemptId, path: args.path, name: args.name)
          FileSaveShareCache.sweep(root: root, keepName: args.attemptId)
          try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
          let destination = directory.appendingPathComponent(args.name)
          try FileSaveCopy.write(
            source: source,
            destination: destination,
            bytes: args.bytes,
            sha256: args.sha256
          ) { session.cancelled }

          switch action {
          case "save_to_photos":
            let isVideo = try FileSaveTransferRules.isVideoPhotoMime(args.mime)
            self.saveFileToPhotos(
              destination: destination,
              filename: args.name,
              mime: args.mime,
              isVideo: isVideo,
              session: session
            )
          case "save_to_files":
            self.presentDocumentExport(destination: destination, session: session)
          default:
            self.presentShareSheet(destination: destination, session: session)
          }
        } catch let failure as FileSaveTransferError {
          session.finish("error", errorCode: failure.code, errorMessage: failure.message)
        } catch {
          session.finish(session.cancelled ? "cancelled" : "error")
        }
      }
    }
  }

  private func validateStagedSource(attemptId: String, path: String, name: String?) throws -> URL {
    guard UUID(uuidString: attemptId) != nil else {
      throw FileSaveTransferError(code: "invalid_request", message: "Invalid attempt identifier")
    }
    if let name = name {
      guard name == URL(fileURLWithPath: name).lastPathComponent,
            !name.isEmpty, name != ".", name != ".." else {
        throw FileSaveTransferError(code: "invalid_request", message: "Invalid file name")
      }
    }
    let source = URL(fileURLWithPath: path).resolvingSymlinksInPath()
    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .resolvingSymlinksInPath().path + "/"
    let parentName = source.deletingLastPathComponent().lastPathComponent
    let validFileSave = parentName == "user-file-save" && source.lastPathComponent == attemptId + ".partial"
    let validShareImage = parentName == "mobile-share-image-staging" && source.lastPathComponent == attemptId + ".png"
    guard source.path.hasPrefix(caches), validFileSave || validShareImage else {
      throw FileSaveTransferError(code: "invalid_request", message: "Invalid staged path")
    }
    return source
  }

  private func saveFileToPhotos(
    destination: URL,
    filename: String,
    mime: String,
    isVideo: Bool,
    session: ExportSession
  ) {
    if session.cancelled {
      session.finish("cancelled")
      return
    }
    let writeToLibrary = {
      if session.cancelled {
        session.finish("cancelled")
        return
      }
      PHPhotoLibrary.shared().performChanges({
        let request = PHAssetCreationRequest.forAsset()
        let options = PHAssetResourceCreationOptions()
        options.originalFilename = filename
        options.shouldMoveFile = false
        if let uti = UTType(mimeType: mime)?.identifier {
          options.uniformTypeIdentifier = uti
        }
        request.addResource(with: isVideo ? .video : .photo, fileURL: destination, options: options)
      }) { success, error in
        if success {
          session.finish("saved", destination: "photos")
        } else {
          let message = error?.localizedDescription.isEmpty == false
            ? error!.localizedDescription
            : "Could not save media to Photos"
          session.finish("error", errorCode: "write_failed", errorMessage: message)
        }
      }
    }

    let status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
    switch status {
    case .authorized, .limited:
      writeToLibrary()
    case .notDetermined:
      PHPhotoLibrary.requestAuthorization(for: .addOnly) { granted in
        switch granted {
        case .authorized, .limited:
          writeToLibrary()
        case .denied, .restricted:
          session.finish("error", errorCode: "permission_denied", errorMessage: "Photos add access was denied")
        default:
          session.finish("error", errorCode: "unavailable", errorMessage: "Photos add access is unavailable")
        }
      }
    case .denied, .restricted:
      session.finish("error", errorCode: "permission_denied", errorMessage: "Photos add access was denied")
    @unknown default:
      session.finish("error", errorCode: "unavailable", errorMessage: "Photos add access is unavailable")
    }
  }

  private func presentDocumentExport(destination: URL, session: ExportSession) {
    DispatchQueue.main.async {
      if session.cancelled {
        session.finish("cancelled")
        return
      }
      guard let presenter = self.manager.viewController,
            presenter.presentedViewController == nil,
            presenter.view.window != nil else {
        session.finish("error", errorCode: "unavailable", errorMessage: "Document picker is unavailable")
        return
      }
      let picker = UIDocumentPickerViewController(forExporting: [destination], asCopy: true)
      session.documentPicker = picker
      picker.delegate = session
      configureCenteredPopover(picker, presenter: presenter)
      presenter.present(picker, animated: true)
      picker.presentationController?.delegate = session
    }
  }

  private func presentShareSheet(destination: URL, session: ExportSession) {
    DispatchQueue.main.async {
      if session.cancelled {
        session.finish("cancelled")
        return
      }
      guard let presenter = self.manager.viewController,
            presenter.presentedViewController == nil,
            presenter.view.window != nil else {
        session.finish("error")
        return
      }
      let picker = UIActivityViewController(activityItems: [destination], applicationActivities: nil)
      session.activityPicker = picker
      picker.completionWithItemsHandler = { [weak session] _, completed, _, error in
        session?.finish(
          error != nil ? "error" : completed ? "started" : "cancelled",
          destination: completed && error == nil ? "share" : "",
          keepDirectory: completed && error == nil
        )
      }
      configureCenteredPopover(picker, presenter: presenter)
      presenter.present(picker, animated: true)
      picker.presentationController?.delegate = session
    }
  }
}

@_cdecl("init_plugin_file_save")
func initPlugin() -> Plugin { FileSavePlugin() }

@_cdecl("alook_share_intake_app_group_dir")
public func alookShareIntakeAppGroupDir(
  _ buffer: UnsafeMutablePointer<CChar>?,
  _ capacity: Int
) -> Int {
  guard let url = ShareIntakeCore.appGroupShareIntakeRootURL() else { return 0 }
  let utf8 = Array(url.path.utf8)
  guard let buffer = buffer, capacity > utf8.count else { return 0 }
  for index in 0..<utf8.count {
    buffer[index] = CChar(bitPattern: utf8[index])
  }
  buffer[utf8.count] = 0
  return utf8.count
}
