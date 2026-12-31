import XCTest
import UniformTypeIdentifiers
@testable import tauri_plugin_file_save

final class ShareIntakeCoreTests: XCTestCase {
  private func makeTempDir(_ label: String) throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("alook-share-core-\(label)-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private func tinyPngData() -> Data {
    // Valid 1x1 transparent PNG
    return Data(base64Encoded:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )!
  }

  func testClassifiesHttpUrlsWithPortBoundsAndRejectsUnsafeSchemes() {
    let pure = ShareIntakeCore.classifyTextAndURL(texts: ["https://example.com/c/1"], urls: [])
    XCTAssertNil(pure.text)
    XCTAssertEqual(pure.url, "https://example.com/c/1")

    let validPort = ShareIntakeCore.classifyTextAndURL(
      texts: ["Title"],
      urls: ["https://example.com:8443/path"]
    )
    XCTAssertEqual(validPort.text, "Title")
    XCTAssertEqual(validPort.url, "https://example.com:8443/path")

    let highPort = ShareIntakeCore.classifyTextAndURL(
      texts: [],
      urls: ["https://example.com:70000/path"]
    )
    XCTAssertNil(highPort.url)
    XCTAssertEqual(highPort.text, "https://example.com:70000/path")

    let zeroPort = ShareIntakeCore.classifyTextAndURL(
      texts: [],
      urls: ["https://example.com:0/path"]
    )
    XCTAssertNil(zeroPort.url)
    XCTAssertEqual(zeroPort.text, "https://example.com:0/path")

    let jsScheme = ShareIntakeCore.classifyTextAndURL(
      texts: ["javascript:alert(1)"],
      urls: ["file:///etc/passwd"]
    )
    XCTAssertNil(jsScheme.url)
    XCTAssertEqual(jsScheme.text, "file:///etc/passwd\njavascript:alert(1)")

    let nulStripped = ShareIntakeCore.classifyTextAndURL(
      texts: ["hello\0world"],
      urls: []
    )
    XCTAssertEqual(nulStripped.text, "helloworld")

    let huge = String(repeating: "a", count: ShareIntakeConstants.maxTextBytes + 100)
    let clamped = ShareIntakeCore.classifyTextAndURL(texts: [huge], urls: [])
    XCTAssertEqual(clamped.text?.utf8.count, ShareIntakeConstants.maxTextBytes)
  }

  func testSanitizesFilenamesAndNormalizesMimes() {
    XCTAssertEqual(
      ShareIntakeCore.sanitizeFileName("../../secret/photo.jpg", fallbackIndex: 0),
      "photo.jpg"
    )
    XCTAssertEqual(
      ShareIntakeCore.sanitizeFileName("C:\\tmp\\a:b.txt", fallbackIndex: 0),
      "a_b.txt"
    )
    XCTAssertEqual(ShareIntakeCore.sanitizeFileName("CON.txt", fallbackIndex: 0), "_CON.txt")
    XCTAssertEqual(ShareIntakeCore.sanitizeFileName("...\0\n...", fallbackIndex: 2), "file-3")

    let longName = String(repeating: "x", count: 240) + ".png"
    XCTAssertLessThanOrEqual(
      ShareIntakeCore.sanitizeFileName(longName, fallbackIndex: 0).utf8.count,
      ShareIntakeConstants.maxNameBytes
    )

    XCTAssertEqual(ShareIntakeCore.normalizeMime(primary: "IMAGE/PNG; charset=utf-8"), "image/png")
    XCTAssertEqual(
      ShareIntakeCore.normalizeMime(primary: nil, typeIdentifier: UTType.jpeg.identifier),
      "image/jpeg"
    )
    XCTAssertEqual(
      ShareIntakeCore.normalizeMime(primary: "*/*", typeIdentifier: nil, fileExtension: "pdf"),
      "application/pdf"
    )
    XCTAssertEqual(ShareIntakeCore.normalizeMime(primary: "*/*"), "application/octet-stream")
  }

  func testCopyBoundedAbortsAtLimitPlusOneAndRejectsEmpty() throws {
    let dir = try makeTempDir("copy")
    defer { try? FileManager.default.removeItem(at: dir) }

    let okSrc = dir.appendingPathComponent("ok.src")
    try Data(repeating: 0x41, count: 16).write(to: okSrc)
    let okDst = dir.appendingPathComponent("ok.dst")
    XCTAssertEqual(ShareIntakeCore.copyBounded(from: okSrc, to: okDst, maxBytes: 16), 16)

    let overSrc = dir.appendingPathComponent("over.src")
    try Data(repeating: 0x42, count: 17).write(to: overSrc)
    let overDst = dir.appendingPathComponent("over.dst")
    XCTAssertNil(ShareIntakeCore.copyBounded(from: overSrc, to: overDst, maxBytes: 16))
    XCTAssertFalse(FileManager.default.fileExists(atPath: overDst.path))

    let emptySrc = dir.appendingPathComponent("empty.src")
    try Data().write(to: emptySrc)
    let emptyDst = dir.appendingPathComponent("empty.dst")
    XCTAssertNil(ShareIntakeCore.copyBounded(from: emptySrc, to: emptyDst, maxBytes: 16))
    XCTAssertFalse(FileManager.default.fileExists(atPath: emptyDst.path))
  }

  func testStageBatchEnforcesTenFileCapProbesImageBoundsWritesAtomicManifestAndSweepsTtl() throws {
    let root = try makeTempDir("stage")
    let srcDir = try makeTempDir("src")
    defer {
      try? FileManager.default.removeItem(at: root)
      try? FileManager.default.removeItem(at: srcDir)
    }

    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let staleId = "11111111-1111-4111-8111-111111111111"
    let staleDir = root.appendingPathComponent(staleId, isDirectory: true)
    try FileManager.default.createDirectory(at: staleDir, withIntermediateDirectories: true)
    let staleDate = now.addingTimeInterval(-(ShareIntakeConstants.ttlSeconds + 120))
    try FileManager.default.setAttributes(
      [.modificationDate: staleDate],
      ofItemAtPath: staleDir.path
    )

    let pngSrc = srcDir.appendingPathComponent("shot.png")
    try tinyPngData().write(to: pngSrc)
    let bigSrc = srcDir.appendingPathComponent("huge.bin")
    try Data(repeating: 0x55, count: 1025).write(to: bigSrc)

    var items: [ShareIntakeSourceItem] = [
      ShareIntakeSourceItem(
        sourceURL: pngSrc,
        suggestedName: "../shot.png",
        mimeType: nil,
        typeIdentifier: UTType.png.identifier
      ),
      ShareIntakeSourceItem(
        sourceURL: bigSrc,
        suggestedName: "huge.bin",
        mimeType: "application/octet-stream"
      ),
    ]
    for idx in 1...11 {
      let extra = srcDir.appendingPathComponent("doc-\(idx).txt")
      try Data("doc-\(idx)".utf8).write(to: extra)
      items.append(
        ShareIntakeSourceItem(
          sourceURL: extra,
          suggestedName: "doc-\(idx).txt",
          mimeType: "text/plain"
        )
      )
    }

    let batchId = "22222222-2222-4222-8222-222222222222"
    let manifest = ShareIntakeCore.stageBatch(
      rootURL: root,
      texts: ["Look at these"],
      urls: ["https://example.com/share"],
      items: items,
      now: now,
      batchId: batchId,
      maxBytes: 1024
    )

    XCTAssertFalse(FileManager.default.fileExists(atPath: staleDir.path))
    XCTAssertNotNil(manifest)
    XCTAssertEqual(manifest?.batchId, batchId)
    XCTAssertEqual(manifest?.text, "Look at these")
    XCTAssertEqual(manifest?.url, "https://example.com/share")
    XCTAssertEqual(manifest?.files.count, ShareIntakeConstants.maxFiles)
    // 1 oversized skipped + 2 overflow items beyond 10
    XCTAssertEqual(manifest?.truncatedFileCount, 3)

    let first = try XCTUnwrap(manifest?.files.first)
    XCTAssertEqual(first.fileId, "item-0")
    XCTAssertEqual(first.stagedName, "item-0.bin")
    XCTAssertEqual(first.name, "shot.png")
    XCTAssertEqual(first.mime, "image/png")
    XCTAssertEqual(first.width, 1)
    XCTAssertEqual(first.height, 1)

    let batchDir = root.appendingPathComponent(batchId, isDirectory: true)
    let manifestPath = batchDir.appendingPathComponent("manifest.json").path
    let tmpManifestPath = batchDir.appendingPathComponent("manifest.json.tmp").path
    let firstItemPath = batchDir.appendingPathComponent("item-0.bin").path
    XCTAssertTrue(FileManager.default.fileExists(atPath: manifestPath))
    XCTAssertFalse(FileManager.default.fileExists(atPath: tmpManifestPath))
    XCTAssertTrue(FileManager.default.fileExists(atPath: firstItemPath))

    let decoded = try JSONDecoder().decode(
      StagedShareManifest.self,
      from: Data(contentsOf: batchDir.appendingPathComponent("manifest.json"))
    )
    XCTAssertEqual(decoded, manifest)

    let empty = ShareIntakeCore.stageBatch(
      rootURL: root,
      texts: ["   "],
      urls: [],
      items: [],
      now: now,
      batchId: "33333333-3333-4333-8333-333333333333"
    )
    XCTAssertNil(empty)
    XCTAssertFalse(
      FileManager.default.fileExists(
        atPath: root.appendingPathComponent("33333333-3333-4333-8333-333333333333").path
      )
    )
  }

  func testResolveProviderRoutePrefersConcreteUtisAndSeparatesFileUrlOnly() {
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(
        typeIdentifiers: [UTType.fileURL.identifier, UTType.jpeg.identifier]
      ),
      .fileRepresentation(typeIdentifier: UTType.jpeg.identifier)
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(
        typeIdentifiers: [UTType.fileURL.identifier, UTType.heic.identifier]
      ),
      .fileRepresentation(typeIdentifier: UTType.heic.identifier)
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(
        typeIdentifiers: [UTType.image.identifier, UTType.heic.identifier]
      ),
      .fileRepresentation(typeIdentifier: UTType.heic.identifier)
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(
        typeIdentifiers: [UTType.fileURL.identifier, UTType.pdf.identifier]
      ),
      .fileRepresentation(typeIdentifier: UTType.pdf.identifier)
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(
        typeIdentifiers: [UTType.image.identifier, UTType.data.identifier]
      ),
      .fileRepresentation(typeIdentifier: UTType.image.identifier)
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(typeIdentifiers: [UTType.fileURL.identifier]),
      .fileURL
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(
        typeIdentifiers: [UTType.fileURL.identifier, UTType.plainText.identifier]
      ),
      .fileURL
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(
        typeIdentifiers: [UTType.url.identifier, UTType.plainText.identifier]
      ),
      .webURL
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(typeIdentifiers: [UTType.plainText.identifier]),
      .plainText
    )
    XCTAssertEqual(
      ShareIntakeCore.resolveProviderRoute(typeIdentifiers: []),
      .unsupported
    )
  }

  func testExtensionlessSuggestedNameFallsBackToSourceExtensionForMimeAndImageBounds() throws {
    let root = try makeTempDir("ext-fallback")
    let srcDir = try makeTempDir("ext-src")
    defer {
      try? FileManager.default.removeItem(at: root)
      try? FileManager.default.removeItem(at: srcDir)
    }

    let pngSrc = srcDir.appendingPathComponent("temp-export.png")
    try tinyPngData().write(to: pngSrc)

    let item = ShareIntakeSourceItem(
      sourceURL: pngSrc,
      suggestedName: "IMG_1234",
      mimeType: nil,
      typeIdentifier: nil
    )
    let manifest = ShareIntakeCore.stageBatch(
      rootURL: root,
      texts: [],
      urls: [],
      items: [item],
      batchId: "44444444-4444-4444-8444-444444444444"
    )
    let entry = try XCTUnwrap(manifest?.files.first)
    XCTAssertEqual(entry.name, "IMG_1234.png")
    XCTAssertEqual(entry.mime, "image/png")
    XCTAssertEqual(entry.width, 1)
    XCTAssertEqual(entry.height, 1)
  }

  func testStagingUsesDotPrefixExcludesBackupAndRenamesAtomically() throws {
    let root = try makeTempDir("atomic-staging")
    defer { try? FileManager.default.removeItem(at: root) }

    let now = Date(timeIntervalSince1970: 1_700_000_000)
    let staleStagingDir = root.appendingPathComponent(
      ".staging-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      isDirectory: true
    )
    let freshStagingDir = root.appendingPathComponent(
      ".staging-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      isDirectory: true
    )
    try FileManager.default.createDirectory(at: staleStagingDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: freshStagingDir, withIntermediateDirectories: true)
    try FileManager.default.setAttributes(
      [.modificationDate: now.addingTimeInterval(-60)],
      ofItemAtPath: staleStagingDir.path
    )
    try FileManager.default.setAttributes(
      [.modificationDate: now.addingTimeInterval(-5)],
      ofItemAtPath: freshStagingDir.path
    )

    let batchId = "55555555-5555-4555-8555-555555555555"
    let created = try XCTUnwrap(
      ShareIntakeCore.createBatchDirectory(rootURL: root, batchId: batchId, now: now)
    )
    XCTAssertEqual(created.batchId, batchId)
    XCTAssertEqual(created.directoryURL.lastPathComponent, ".staging-\(batchId)")
    XCTAssertTrue(FileManager.default.fileExists(atPath: created.directoryURL.path))
    XCTAssertFalse(
      FileManager.default.fileExists(
        atPath: root.appendingPathComponent(batchId, isDirectory: true).path
      )
    )
    XCTAssertFalse(FileManager.default.fileExists(atPath: staleStagingDir.path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: freshStagingDir.path))

    let rootExcluded = try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
    let stagingExcluded = try created.directoryURL.resourceValues(
      forKeys: [.isExcludedFromBackupKey]
    ).isExcludedFromBackup
    XCTAssertEqual(rootExcluded, true)
    XCTAssertEqual(stagingExcluded, true)

    let manifest = ShareIntakeCore.finalizeBatch(
      batchId: created.batchId,
      batchDirectory: created.directoryURL,
      texts: ["hello"],
      urls: [],
      files: [],
      skippedCount: 0,
      nowMs: Int64(now.timeIntervalSince1970 * 1000)
    )
    XCTAssertNotNil(manifest)
    let finalDir = root.appendingPathComponent(batchId, isDirectory: true)
    XCTAssertFalse(FileManager.default.fileExists(atPath: created.directoryURL.path))
    XCTAssertTrue(
      FileManager.default.fileExists(
        atPath: finalDir.appendingPathComponent("manifest.json").path
      )
    )
    let finalExcluded = try finalDir.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
    XCTAssertEqual(finalExcluded, true)

    let emptyBatchId = "66666666-6666-4666-8666-666666666666"
    let emptyCreated = try XCTUnwrap(
      ShareIntakeCore.createBatchDirectory(rootURL: root, batchId: emptyBatchId, now: now)
    )
    let emptyManifest = ShareIntakeCore.finalizeBatch(
      batchId: emptyCreated.batchId,
      batchDirectory: emptyCreated.directoryURL,
      texts: ["  "],
      urls: [],
      files: [],
      skippedCount: 0
    )
    XCTAssertNil(emptyManifest)
    XCTAssertFalse(FileManager.default.fileExists(atPath: emptyCreated.directoryURL.path))
    XCTAssertFalse(
      FileManager.default.fileExists(
        atPath: root.appendingPathComponent(emptyBatchId, isDirectory: true).path
      )
    )
  }

  func testContentFingerprintDeduplicatesMatchingPendingBatchesAndPreservesDistinctOnes() throws {
    let root = try makeTempDir("dedupe")
    let srcDir = try makeTempDir("dedupe-src")
    defer {
      try? FileManager.default.removeItem(at: root)
      try? FileManager.default.removeItem(at: srcDir)
    }

    let pngSrc = srcDir.appendingPathComponent("clip.png")
    try tinyPngData().write(to: pngSrc)
    let now = Date(timeIntervalSince1970: 1_700_000_000)

    let firstId = "11111111-1111-4111-8111-111111111111"
    let first = try XCTUnwrap(
      ShareIntakeCore.stageBatch(
        rootURL: root,
        texts: ["Check this out"],
        urls: ["https://example.com/post"],
        items: [ShareIntakeSourceItem(sourceURL: pngSrc, suggestedName: "clip.png", mimeType: "image/png")],
        now: now,
        batchId: firstId
      )
    )
    let fp = try XCTUnwrap(first.contentFingerprint)
    XCTAssertEqual(fp.count, 64)

    // Re-sharing identical content replaces the prior pending batch instead of queuing duplicates.
    let dupId = "22222222-2222-4222-8222-222222222222"
    let dup = try XCTUnwrap(
      ShareIntakeCore.stageBatch(
        rootURL: root,
        texts: ["Check this out"],
        urls: ["https://example.com/post"],
        items: [ShareIntakeSourceItem(sourceURL: pngSrc, suggestedName: "clip.png", mimeType: "image/png")],
        now: now.addingTimeInterval(5),
        batchId: dupId
      )
    )
    XCTAssertEqual(dup.contentFingerprint, fp)
    XCTAssertFalse(FileManager.default.fileExists(atPath: root.appendingPathComponent(firstId).path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent(dupId).path))

    // Sharing distinct content keeps both batches with different fingerprints.
    let otherId = "33333333-3333-4333-8333-333333333333"
    let other = try XCTUnwrap(
      ShareIntakeCore.stageBatch(
        rootURL: root,
        texts: ["Different note"],
        urls: [],
        items: [],
        now: now.addingTimeInterval(10),
        batchId: otherId
      )
    )
    XCTAssertNotEqual(other.contentFingerprint, fp)
    XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent(dupId).path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: root.appendingPathComponent(otherId).path))
  }

  func testPendingBatchCapEvictsOldestBeyondFiveBatches() throws {
    let root = try makeTempDir("cap-five")
    defer { try? FileManager.default.removeItem(at: root) }

    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let ids = (1...7).map { idx in
      String(format: "00000000-0000-4000-8000-%012d", idx)
    }

    for (offset, batchId) in ids.enumerated() {
      let manifest = ShareIntakeCore.stageBatch(
        rootURL: root,
        texts: ["Share item \(offset + 1)"],
        urls: [],
        items: [],
        now: base.addingTimeInterval(TimeInterval(offset * 10)),
        batchId: batchId
      )
      XCTAssertNotNil(manifest)
    }

    let entries = try FileManager.default.contentsOfDirectory(atPath: root.path).sorted()
    XCTAssertEqual(entries.count, ShareIntakeConstants.maxPendingBatches)
    XCTAssertEqual(entries, Array(ids.suffix(ShareIntakeConstants.maxPendingBatches)))
  }

  func testShareLaunchStateMachineHandlesSuccessFailureWatchdogRetryAndDone() {
    // Happy path: staging succeeds -> openURL returns true -> completed.
    var happy = ShareLaunchStateMachine()
    XCTAssertEqual(happy.phase, .staging)
    XCTAssertTrue(happy.apply(.stagingSucceeded))
    XCTAssertEqual(happy.phase, .launching)
    let firstAttempt = happy.attempt
    XCTAssertTrue(happy.apply(.openURLResult(true), attempt: firstAttempt))
    XCTAssertEqual(happy.phase, .completed)
    // Late watchdog after completion is ignored.
    XCTAssertFalse(happy.apply(.watchdogExpired, attempt: firstAttempt))

    // Blocked path: openURL returns false -> fallback -> tap Open Alook -> retry succeeds.
    var retryOk = ShareLaunchStateMachine()
    XCTAssertTrue(retryOk.apply(.stagingSucceeded))
    let a1 = retryOk.attempt
    XCTAssertTrue(retryOk.apply(.openURLResult(false), attempt: a1))
    XCTAssertEqual(retryOk.phase, .fallback(retryFailed: false))
    XCTAssertTrue(retryOk.apply(.userTappedOpen))
    XCTAssertEqual(retryOk.phase, .launching)
    let a2 = retryOk.attempt
    XCTAssertNotEqual(a1, a2)
    // Stale callback from attempt 1 must be ignored.
    XCTAssertFalse(retryOk.apply(.openURLResult(false), attempt: a1))
    XCTAssertEqual(retryOk.phase, .launching)
    XCTAssertTrue(retryOk.apply(.openURLResult(true), attempt: a2))
    XCTAssertEqual(retryOk.phase, .completed)

    // Watchdog timeout -> fallback -> tap Open Alook -> blocked again -> retryFailed=true -> Done.
    var blocked = ShareLaunchStateMachine()
    XCTAssertTrue(blocked.apply(.stagingSucceeded))
    XCTAssertTrue(blocked.apply(.watchdogExpired, attempt: blocked.attempt))
    XCTAssertEqual(blocked.phase, .fallback(retryFailed: false))
    XCTAssertTrue(blocked.apply(.userTappedOpen))
    XCTAssertTrue(blocked.apply(.openURLUnavailable, attempt: blocked.attempt))
    XCTAssertEqual(blocked.phase, .fallback(retryFailed: true))
    XCTAssertTrue(blocked.apply(.userTappedDone))
    XCTAssertEqual(blocked.phase, .completed)

    // Staging failure completes immediately without showing fallback UI.
    var failed = ShareLaunchStateMachine()
    XCTAssertTrue(failed.apply(.stagingFailed))
    XCTAssertEqual(failed.phase, .completed)
  }
}
