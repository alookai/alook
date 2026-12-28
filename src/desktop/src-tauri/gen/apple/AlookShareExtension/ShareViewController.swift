import Foundation
import UIKit
import UniformTypeIdentifiers

@objc(ShareViewController)
final class ShareViewController: UIViewController {
  private let stagingQueue = DispatchQueue(label: "ai.alook.ios.share-extension.staging")
  private var hasStarted = false

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !hasStarted else { return }
    hasStarted = true
    beginSerialStaging()
  }

  private func beginSerialStaging() {
    guard let rootURL = ShareIntakeCore.appGroupShareIntakeRootURL(),
          let extensionItems = extensionContext?.inputItems as? [NSExtensionItem] else {
      complete()
      return
    }
    let providers = extensionItems.flatMap { $0.attachments ?? [] }
    let initialTexts = extensionItems.compactMap { item -> String? in
      guard let contentText = item.attributedContentText?.string else { return nil }
      return ShareIntakeCore.cleanText(contentText)
    }
    if providers.isEmpty && initialTexts.isEmpty {
      complete()
      return
    }
    stagingQueue.async { [weak self] in
      guard let self = self else { return }
      guard let created = ShareIntakeCore.createBatchDirectory(rootURL: rootURL) else {
        self.finishOnMain(batchId: nil)
        return
      }

      self.processProvider(
        providers: providers,
        index: 0,
        batchId: created.batchId,
        batchDirectory: created.directoryURL,
        texts: initialTexts,
        urls: [],
        files: [],
        skippedCount: 0
      )
    }
  }

  private func processProvider(
    providers: [NSItemProvider],
    index: Int,
    batchId: String,
    batchDirectory: URL,
    texts: [String],
    urls: [String],
    files: [StagedShareFileEntry],
    skippedCount: Int
  ) {
    if index >= providers.count {
      let manifest = ShareIntakeCore.finalizeBatch(
        batchId: batchId,
        batchDirectory: batchDirectory,
        texts: texts,
        urls: urls,
        files: files,
        skippedCount: skippedCount
      )
      finishOnMain(batchId: manifest?.batchId)
      return
    }

    let provider = providers[index]
    let next: ([String], [String], [StagedShareFileEntry], Int) -> Void = {
      [weak self] nextTexts, nextUrls, nextFiles, nextSkipped in
      self?.stagingQueue.async {
        self?.processProvider(
          providers: providers,
          index: index + 1,
          batchId: batchId,
          batchDirectory: batchDirectory,
          texts: nextTexts,
          urls: nextUrls,
          files: nextFiles,
          skippedCount: nextSkipped
        )
      }
    }

    switch ShareIntakeCore.resolveProviderRoute(typeIdentifiers: provider.registeredTypeIdentifiers) {
    case .fileRepresentation(let fileTypeId):
      if files.count >= ShareIntakeConstants.maxFiles {
        next(texts, urls, files, skippedCount + 1)
        return
      }
      provider.loadFileRepresentation(forTypeIdentifier: fileTypeId) { tempURL, _ in
        var updatedFiles = files
        var updatedSkipped = skippedCount
        if let tempURL = tempURL {
          let source = ShareIntakeSourceItem(
            sourceURL: tempURL,
            suggestedName: provider.suggestedName,
            mimeType: nil,
            typeIdentifier: fileTypeId
          )
          if let entry = ShareIntakeCore.stageItem(
            source,
            into: batchDirectory,
            slot: updatedFiles.count,
            fallbackIndex: index
          ) {
            updatedFiles.append(entry)
          } else {
            updatedSkipped += 1
          }
        } else {
          updatedSkipped += 1
        }
        next(texts, urls, updatedFiles, updatedSkipped)
      }

    case .fileURL:
      if files.count >= ShareIntakeConstants.maxFiles {
        next(texts, urls, files, skippedCount + 1)
        return
      }
      provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) {
        [weak self] item, _ in
        var updatedFiles = files
        var updatedSkipped = skippedCount
        if let fileURL = Self.extractURL(from: item), fileURL.isFileURL,
           let entry = self?.stageSecurityScopedFile(
             url: fileURL,
             suggestedName: provider.suggestedName,
             batchDirectory: batchDirectory,
             slot: updatedFiles.count,
             fallbackIndex: index
           ) {
          updatedFiles.append(entry)
        } else {
          updatedSkipped += 1
        }
        next(texts, urls, updatedFiles, updatedSkipped)
      }

    case .webURL:
      provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) {
        [weak self] item, _ in
        var updatedUrls = urls
        var updatedFiles = files
        var updatedSkipped = skippedCount
        if let nsURL = Self.extractURL(from: item) {
          if nsURL.isFileURL {
            if updatedFiles.count >= ShareIntakeConstants.maxFiles {
              updatedSkipped += 1
            } else if let entry = self?.stageSecurityScopedFile(
              url: nsURL,
              suggestedName: provider.suggestedName,
              batchDirectory: batchDirectory,
              slot: updatedFiles.count,
              fallbackIndex: index
            ) {
              updatedFiles.append(entry)
            } else {
              updatedSkipped += 1
            }
          } else {
            updatedUrls.append(nsURL.absoluteString)
          }
        } else if let raw = item as? String {
          updatedUrls.append(raw)
        }
        next(texts, updatedUrls, updatedFiles, updatedSkipped)
      }

    case .plainText:
      provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
        var updatedTexts = texts
        if let str = item as? String {
          updatedTexts.append(str)
        } else if let data = item as? Data, let str = String(data: data, encoding: .utf8) {
          updatedTexts.append(str)
        }
        next(updatedTexts, urls, files, skippedCount)
      }

    case .unsupported:
      next(texts, urls, files, skippedCount)
    }
  }

  private static func extractURL(from item: NSSecureCoding?) -> URL? {
    if let url = item as? URL {
      return url
    }
    if let data = item as? Data {
      return URL(dataRepresentation: data, relativeTo: nil)
    }
    return nil
  }

  private func stageSecurityScopedFile(
    url: URL,
    suggestedName: String?,
    batchDirectory: URL,
    slot: Int,
    fallbackIndex: Int
  ) -> StagedShareFileEntry? {
    let didStartScope = url.startAccessingSecurityScopedResource()
    defer {
      if didStartScope {
        url.stopAccessingSecurityScopedResource()
      }
    }
    let source = ShareIntakeSourceItem(
      sourceURL: url,
      suggestedName: suggestedName
    )
    return ShareIntakeCore.stageItem(
      source,
      into: batchDirectory,
      slot: slot,
      fallbackIndex: fallbackIndex
    )
  }

  private func finishOnMain(batchId: String?) {
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      guard let batchId = batchId else {
        self.complete()
        return
      }
      self.openHostApp(batchId: batchId)
    }
  }

  private func openHostApp(batchId: String) {
    guard let url = URL(string: "ai.alook://share-in?id=\(batchId)") else {
      complete()
      return
    }
    let selector = NSSelectorFromString("openURL:options:completionHandler:")
    typealias OpenURLFunc = @convention(c) (
      AnyObject,
      Selector,
      NSURL,
      NSDictionary,
      (@convention(block) (Bool) -> Void)?
    ) -> Void

    var responder: UIResponder? = self
    while let current = responder {
      if current.responds(to: selector) {
        let imp = (current as AnyObject).method(for: selector)
        let openURL = unsafeBitCast(imp, to: OpenURLFunc.self)
        openURL(current, selector, url as NSURL, NSDictionary()) { [weak self] _ in
          DispatchQueue.main.async {
            self?.complete()
          }
        }
        return
      }
      responder = current.next
    }
    complete()
  }

  private func complete() {
    extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
  }
}
