import Foundation
import UIKit
import UniformTypeIdentifiers

@objc(ShareViewController)
final class ShareViewController: UIViewController {
  private let stagingQueue = DispatchQueue(label: "ai.alook.ios.share-extension.staging")
  private var hasStarted = false
  private var stagedBatchId: String?
  private var launchState = ShareLaunchStateMachine()
  private var launchWatchdog: DispatchWorkItem?
  private var fallbackBackdrop: UIView?
  private var fallbackSubtitleLabel: UILabel?
  private var openAlookButton: UIButton?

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
        self.handleLaunchEvent(.stagingFailed, attempt: nil)
        return
      }
      self.stagedBatchId = batchId
      self.handleLaunchEvent(.stagingSucceeded, attempt: nil)
    }
  }

  private func handleLaunchEvent(_ event: ShareLaunchEvent, attempt: Int?) {
    guard launchState.apply(event, attempt: attempt) else { return }
    if launchState.phase != .launching {
      launchWatchdog?.cancel()
      launchWatchdog = nil
    }
    switch launchState.phase {
    case .staging:
      break
    case .launching:
      openAlookButton?.isEnabled = false
      if let batchId = stagedBatchId {
        attemptOpenHostApp(batchId: batchId)
      } else {
        handleLaunchEvent(.openURLUnavailable, attempt: launchState.attempt)
      }
    case .fallback(let retryFailed):
      presentFallbackSheet(retryFailed: retryFailed)
    case .completed:
      complete()
    }
  }

  private func attemptOpenHostApp(batchId: String) {
    let attempt = launchState.attempt
    guard let url = URL(string: "ai.alook://share-in?id=\(batchId)") else {
      handleLaunchEvent(.openURLUnavailable, attempt: attempt)
      return
    }
    armLaunchWatchdog(attempt: attempt)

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
        openURL(current, selector, url as NSURL, NSDictionary()) { [weak self] success in
          DispatchQueue.main.async {
            self?.handleLaunchEvent(.openURLResult(success), attempt: attempt)
          }
        }
        return
      }
      responder = current.next
    }
    handleLaunchEvent(.openURLUnavailable, attempt: attempt)
  }

  private func armLaunchWatchdog(attempt: Int) {
    launchWatchdog?.cancel()
    let workItem = DispatchWorkItem { [weak self] in
      self?.handleLaunchEvent(.watchdogExpired, attempt: attempt)
    }
    launchWatchdog = workItem
    DispatchQueue.main.asyncAfter(
      deadline: .now() + ShareIntakeConstants.hostLaunchWatchdogSeconds,
      execute: workItem
    )
  }

  private func presentFallbackSheet(retryFailed: Bool) {
    let subtitle = retryFailed
      ? "Switch to Alook from the Home Screen or Dock."
      : "Open Alook to send your share."
    if let existingLabel = fallbackSubtitleLabel {
      existingLabel.text = subtitle
      openAlookButton?.isEnabled = true
      return
    }

    let backdrop = UIView()
    backdrop.translatesAutoresizingMaskIntoConstraints = false
    backdrop.backgroundColor = UIColor.black.withAlphaComponent(0.32)
    backdrop.alpha = 0

    let card = UIView()
    card.translatesAutoresizingMaskIntoConstraints = false
    card.backgroundColor = .secondarySystemBackground
    card.layer.cornerRadius = 20
    card.layer.cornerCurve = .continuous

    let titleLabel = UILabel()
    titleLabel.text = "Saved to Alook"
    titleLabel.font = UIFont.preferredFont(forTextStyle: .headline)
    titleLabel.adjustsFontForContentSizeCategory = true
    titleLabel.textColor = .label
    titleLabel.textAlignment = .center
    titleLabel.numberOfLines = 0

    let subtitleLabel = UILabel()
    subtitleLabel.text = subtitle
    subtitleLabel.font = UIFont.preferredFont(forTextStyle: .subheadline)
    subtitleLabel.adjustsFontForContentSizeCategory = true
    subtitleLabel.textColor = .secondaryLabel
    subtitleLabel.textAlignment = .center
    subtitleLabel.numberOfLines = 0

    var openConfig = UIButton.Configuration.filled()
    openConfig.title = "Open Alook"
    openConfig.cornerStyle = .medium
    openConfig.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 16)
    let openButton = UIButton(configuration: openConfig)
    openButton.addTarget(self, action: #selector(handleOpenAlookTapped), for: .touchUpInside)

    var doneConfig = UIButton.Configuration.gray()
    doneConfig.title = "Done"
    doneConfig.cornerStyle = .medium
    doneConfig.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 16)
    let doneButton = UIButton(configuration: doneConfig)
    doneButton.addTarget(self, action: #selector(handleDoneTapped), for: .touchUpInside)

    let buttonStack = UIStackView(arrangedSubviews: [doneButton, openButton])
    buttonStack.axis = .horizontal
    buttonStack.spacing = 10
    buttonStack.distribution = .fillEqually

    let contentStack = UIStackView(arrangedSubviews: [titleLabel, subtitleLabel, buttonStack])
    contentStack.translatesAutoresizingMaskIntoConstraints = false
    contentStack.axis = .vertical
    contentStack.spacing = 12
    contentStack.setCustomSpacing(18, after: subtitleLabel)

    card.addSubview(contentStack)
    backdrop.addSubview(card)
    view.addSubview(backdrop)

    NSLayoutConstraint.activate([
      backdrop.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      backdrop.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      backdrop.topAnchor.constraint(equalTo: view.topAnchor),
      backdrop.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      card.centerXAnchor.constraint(equalTo: backdrop.safeAreaLayoutGuide.centerXAnchor),
      card.centerYAnchor.constraint(equalTo: backdrop.safeAreaLayoutGuide.centerYAnchor),
      card.leadingAnchor.constraint(
        greaterThanOrEqualTo: backdrop.safeAreaLayoutGuide.leadingAnchor,
        constant: 24
      ),
      card.trailingAnchor.constraint(
        lessThanOrEqualTo: backdrop.safeAreaLayoutGuide.trailingAnchor,
        constant: -24
      ),
      card.widthAnchor.constraint(equalToConstant: 320).withPriority(.defaultHigh),
      contentStack.topAnchor.constraint(equalTo: card.topAnchor, constant: 22),
      contentStack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -20),
      contentStack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 20),
      contentStack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -20),
    ])

    fallbackBackdrop = backdrop
    fallbackSubtitleLabel = subtitleLabel
    openAlookButton = openButton
    UIView.animate(withDuration: 0.18) {
      backdrop.alpha = 1
    }
  }

  @objc private func handleOpenAlookTapped() {
    handleLaunchEvent(.userTappedOpen, attempt: nil)
  }

  @objc private func handleDoneTapped() {
    handleLaunchEvent(.userTappedDone, attempt: nil)
  }

  private func complete() {
    launchWatchdog?.cancel()
    launchWatchdog = nil
    extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
  }
}

private extension NSLayoutConstraint {
  func withPriority(_ priority: UILayoutPriority) -> NSLayoutConstraint {
    self.priority = priority
    return self
  }
}
