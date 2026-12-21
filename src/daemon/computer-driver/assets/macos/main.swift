import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct HelperError: Error {
  let code: String
  let message: String
  let hint: String?
  init(_ code: String, _ message: String, hint: String? = nil) { self.code = code; self.message = message; self.hint = hint }
}

private let securityPromptTokens = [
  "securityagent", "universalaccessauthwarn", "coreautha", "coreauthui",
  "coreservicesuiagent", "corelocationagent", "usernotificationcenter", "localauthentication",
  "com.apple.securityagent", "com.apple.universalaccessauthwarn", "com.apple.coreservicesuiagent",
  "com.apple.corelocationagent", "com.apple.usernotificationcenter", "com.apple.localauthentication.uiagent",
]
private let blockedAppTokens = [
  "1password", "agilebits.onepassword", "bitwarden", "dashlane", "lastpass", "nordpass",
  "proton pass", "protonpass", "ch.proton.pass", "me.proton.pass",
  "keepass", "keepassxc", "enpass", "keeper", "strongbox", "roboform",
  "seahorse", "kwallet", "keychain access", "com.apple.keychainaccess", "com.apple.passwords",
]
private let exactBlockedAppNames: Set<String> = ["passwords", "passwords.app"]

private func stripControlAndFormat(_ input: String) -> String {
  String(input.unicodeScalars.filter { let c = $0.properties.generalCategory; return c != .control && c != .format })
}

private func matchesTokens(_ values: [String?], _ tokens: [String], exactNames: Set<String> = []) -> Bool {
  for case let raw? in values {
    let norm = stripControlAndFormat(raw).lowercased()
      .components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
    if norm.isEmpty { continue }
    let base = (norm as NSString).lastPathComponent
    if exactNames.contains(norm) || exactNames.contains(base) { return true }
    let compact = norm.replacingOccurrences(of: " ", with: "")
    if tokens.contains(where: { norm.contains($0) || compact.contains($0.replacingOccurrences(of: " ", with: "")) }) { return true }
  }
  return false
}

private func assertAppAllowed(name: String?, bundleId: String? = nil) throws {
  let label = stripControlAndFormat(name ?? bundleId ?? "app").trimmingCharacters(in: .whitespacesAndNewlines)
  if matchesTokens([name, bundleId], securityPromptTokens) {
    throw HelperError("security_prompt_blocked", "Automation is blocked for OS security prompt \"\(label)\".",
                      hint: "Security and permission dialogs require direct user interaction.")
  }
  if matchesTokens([name, bundleId], blockedAppTokens, exactNames: exactBlockedAppNames) {
    throw HelperError("app_blocked", "Automation is blocked for sensitive credential manager \"\(label)\".",
                      hint: "Password managers and system keychains are blocked to protect secrets.")
  }
}

private func assertNoActiveSecurityPrompt() throws {
  if let front = NSWorkspace.shared.frontmostApplication, matchesTokens([front.localizedName, front.bundleIdentifier], securityPromptTokens) {
    throw HelperError("security_prompt_blocked", "Synthetic input blocked while OS security prompt \"\(front.localizedName ?? "SecurityPrompt")\" is frontmost.",
                      hint: "Security and permission dialogs require direct user interaction.")
  }
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return }
  for item in list {
    let owner = item[kCGWindowOwnerName as String] as? String
    if matchesTokens([owner], securityPromptTokens) {
      var rect = CGRect.zero
      if let b = item[kCGWindowBounds as String] as? NSDictionary { CGRectMakeWithDictionaryRepresentation(b, &rect) }
      if rect.width > 1 && rect.height > 1 {
        throw HelperError("security_prompt_blocked", "Synthetic input blocked while OS security dialog \"\(owner ?? "SecurityPrompt")\" is visible.",
                          hint: "Security and permission dialogs require direct user interaction.")
      }
    }
  }
}

private func axAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
  var value: AnyObject?
  return AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success ? value : nil
}
private func asString(_ raw: AnyObject?) -> String? {
  guard let raw, CFGetTypeID(raw) != AXValueGetTypeID() else { return nil }
  return (raw as? String) ?? (raw as? NSNumber)?.stringValue
}
private func asBool(_ raw: AnyObject?) -> Bool? {
  guard let raw, CFGetTypeID(raw) != AXValueGetTypeID() else { return nil }
  return (raw as? Bool) ?? (raw as? NSNumber)?.boolValue
}
private func axString(_ el: AXUIElement, _ attr: String) -> String? { asString(axAttr(el, attr)) }
private func axBool(_ el: AXUIElement, _ attr: String) -> Bool? { asBool(axAttr(el, attr)) }

private let nodeBatchAttrs: CFArray = [
  kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
  kAXPlaceholderValueAttribute, kAXValueAttribute, kAXEnabledAttribute,
  kAXFocusedAttribute, kAXChildrenAttribute, kAXIdentifierAttribute,
] as [CFString] as CFArray

private let passthroughContainerRoles: Set<String> = [
  "AXGroup", "AXGenericElement", "AXUnknown", "AXScrollArea",
  "AXSplitGroup", "AXLayoutArea", "AXList", "AXSection",
]
private let interactiveAxActions: Set<String> = [
  kAXPressAction, kAXConfirmAction, kAXIncrementAction, kAXDecrementAction,
]

private func hasInteractiveAction(_ el: AXUIElement) -> Bool {
  var names: CFArray?
  guard AXUIElementCopyActionNames(el, &names) == .success, let list = names as? [String] else { return false }
  return list.contains { interactiveAxActions.contains($0) }
}

private func axCopyBatch(_ el: AXUIElement) -> [AnyObject?] {
  var values: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(el, nodeBatchAttrs, [], &values) == .success,
        let arr = values as? [AnyObject] else { return Array(repeating: nil, count: 10) }
  return arr.map { CFGetTypeID($0) == AXValueGetTypeID() && AXValueGetType($0 as! AXValue) == .axError ? nil : $0 }
}

private func axBounds(_ el: AXUIElement) -> CGRect? {
  guard let posRaw = axAttr(el, kAXPositionAttribute), let sizeRaw = axAttr(el, kAXSizeAttribute),
        CFGetTypeID(posRaw) == AXValueGetTypeID(), CFGetTypeID(sizeRaw) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero
  var sz = CGSize.zero
  return AXValueGetValue(posRaw as! AXValue, .cgPoint, &pt) && AXValueGetValue(sizeRaw as! AXValue, .cgSize, &sz)
    ? CGRect(origin: pt, size: sz) : nil
}

private func boundsDict(_ r: CGRect) -> [String: Any] {
  ["x": Int(r.origin.x.rounded()), "y": Int(r.origin.y.rounded()),
   "width": Int(r.size.width.rounded()), "height": Int(r.size.height.rounded())]
}
private func isSecureRole(_ role: String, _ subrole: String) -> Bool {
  role == "AXSecureTextField" || role == "AXSecureTextArea" || subrole == "AXSecureTextField"
}
private func isSecureElement(_ el: AXUIElement) -> Bool {
  isSecureRole(axString(el, kAXRoleAttribute) ?? "", axString(el, kAXSubroleAttribute) ?? "")
}
private func sanitizeText(_ raw: String, limit: Int = 120) -> String {
  let clean = raw.replacingOccurrences(of: "\r\n", with: " ")
    .replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\t", with: " ")
    .trimmingCharacters(in: .whitespacesAndNewlines)
  return clean.count <= limit ? clean : String(clean.prefix(limit)) + "..."
}
private func quote(_ text: String) -> String {
  "\"\(text.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\""))\""
}

private struct CGWinRecord { let windowId: CGWindowID; let pid: pid_t; let title: String; let bounds: CGRect }
private struct ResolvedWindow { let axWindow: AXUIElement; let cgWindowId: CGWindowID?; let info: [String: Any]; let id: String; let bounds: CGRect? }

private func queryCGWindows(onScreenOnly: Bool) -> [CGWinRecord] {
  let opts: CGWindowListOption = onScreenOnly ? [.optionOnScreenOnly, .excludeDesktopElements] : [.excludeDesktopElements]
  guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return [] }
  return list.compactMap { item in
    guard let wid = (item[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
          let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
          ((item[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0) == 0 else { return nil }
    var rect = CGRect.zero
    if let b = item[kCGWindowBounds as String] as? NSDictionary { CGRectMakeWithDictionaryRepresentation(b, &rect) }
    guard rect.width > 1 && rect.height > 1 else { return nil }
    return CGWinRecord(windowId: wid, pid: pid, title: (item[kCGWindowName as String] as? String) ?? "", bounds: rect)
  }
}

private func appInfoDict(_ app: NSRunningApplication) -> [String: Any] {
  let pid = Int(app.processIdentifier)
  var dict: [String: Any] = [
    "id": app.bundleIdentifier ?? "pid-\(pid)", "name": app.localizedName ?? app.bundleIdentifier ?? "pid-\(pid)",
    "pid": pid, "active": app.isActive, "accessory": app.activationPolicy == .accessory,
  ]
  if let bundleId = app.bundleIdentifier { dict["bundleId"] = bundleId }
  return dict
}

private func freshRunningApps() -> [NSRunningApplication] {
  var byPid: [pid_t: NSRunningApplication] = [:]
  for app in NSWorkspace.shared.runningApplications where !app.isTerminated {
    byPid[app.processIdentifier] = app
  }
  if let list = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
    for item in list {
      if let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, byPid[pid] == nil,
         let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated {
        byPid[pid] = app
      }
    }
  }
  return Array(byPid.values)
}

private func resolveRunningApp(_ selector: String) throws -> NSRunningApplication {
  try assertAppAllowed(name: selector, bundleId: selector)
  let needle = selector.trimmingCharacters(in: .whitespacesAndNewlines)
  let lower = needle.lowercased()
  let pidTarget = lower.hasPrefix("pid:") ? Int32(lower.dropFirst(4)) : Int32(needle)
  if let pid = pidTarget, let byPid = NSRunningApplication(processIdentifier: pid), !byPid.isTerminated {
    try assertAppAllowed(name: byPid.localizedName, bundleId: byPid.bundleIdentifier)
    return byPid
  }
  if let byBid = NSRunningApplication.runningApplications(withBundleIdentifier: needle).first(where: { !$0.isTerminated }) {
    try assertAppAllowed(name: byBid.localizedName, bundleId: byBid.bundleIdentifier)
    return byBid
  }
  let apps = freshRunningApps()
  let match: NSRunningApplication? = apps.first { $0.bundleIdentifier?.lowercased() == lower || $0.localizedName?.lowercased() == lower }
    ?? apps.first { ($0.localizedName?.lowercased().contains(lower) ?? false) || ($0.bundleIdentifier?.lowercased().contains(lower) ?? false) }
  guard let found = match else { throw HelperError("app_not_found", "Application \"\(selector)\" is not running.") }
  try assertAppAllowed(name: found.localizedName, bundleId: found.bundleIdentifier)
  return found
}

private func enumerateWindows(for app: NSRunningApplication) throws -> [ResolvedWindow] {
  guard AXIsProcessTrusted() else {
    throw HelperError("permission_denied", "Accessibility permission is not granted.",
                      hint: "Grant Accessibility permission in System Settings -> Privacy & Security -> Accessibility.")
  }
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(appEl, 1.5)
  AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  let focusedWin = axAttr(appEl, kAXFocusedWindowAttribute)
  let axWindows = (axAttr(appEl, kAXWindowsAttribute) as? [AXUIElement]) ?? []
  let cgWins = queryCGWindows(onScreenOnly: false).filter { $0.pid == app.processIdentifier }
  var usedCG = Set<CGWindowID>()

  return axWindows.enumerated().map { idx, win in
    let title = axString(win, kAXTitleAttribute) ?? ""
    let bounds = axBounds(win)
    let minimized = axBool(win, kAXMinimizedAttribute) ?? false
    let focused = (focusedWin != nil && CFEqual(focusedWin!, win)) || (app.isActive && idx == 0 && !minimized)
    let matchedCG = bounds.flatMap { b in
      cgWins.first { !usedCG.contains($0.windowId) && abs($0.bounds.origin.x - b.origin.x) <= 4
        && abs($0.bounds.origin.y - b.origin.y) <= 4 && abs($0.bounds.width - b.width) <= 4 && abs($0.bounds.height - b.height) <= 4 }
    } ?? (!title.isEmpty ? cgWins.first { !usedCG.contains($0.windowId) && $0.title == title } : nil)
      ?? cgWins.first { !usedCG.contains($0.windowId) }
    if let m = matchedCG { usedCG.insert(m.windowId) }

    let widStr = matchedCG.map { String($0.windowId) } ?? "ax-\(app.processIdentifier)-\(idx)"
    let finalBounds = bounds ?? matchedCG?.bounds
    var info: [String: Any] = ["id": widStr, "index": idx, "title": title, "appPid": Int(app.processIdentifier), "minimized": minimized, "focused": focused]
    if let b = finalBounds { info["bounds"] = boundsDict(b) }
    return ResolvedWindow(axWindow: win, cgWindowId: matchedCG?.windowId, info: info, id: widStr, bounds: finalBounds)
  }
}

private func selectWindow(_ app: NSRunningApplication, params: [String: Any]) throws -> ResolvedWindow {
  let windows = try enumerateWindows(for: app)
  guard !windows.isEmpty else { throw HelperError("window_not_found", "No accessible windows found for \"\(app.localizedName ?? "app")\".") }
  if let wid = params["windowId"] as? String, !wid.isEmpty {
    guard let match = windows.first(where: { $0.id == wid }) else { throw HelperError("window_not_found", "Window id \"\(wid)\" not found.") }
    return match
  }
  if let widx = (params["windowIndex"] as? NSNumber)?.intValue {
    guard widx >= 0 && widx < windows.count else { throw HelperError("window_not_found", "Window index \(widx) out of range (0..<\(windows.count)).") }
    return windows[widx]
  }
  return windows.first(where: { ($0.info["focused"] as? Bool) == true }) ?? windows[0]
}

private final class SingleFrameReceiver: NSObject, SCStreamOutput {
  private let sema: DispatchSemaphore
  private let lock = NSLock()
  private let ciContext = CIContext()
  private var storedImage: CGImage?
  private var captured = false
  init(_ sema: DispatchSemaphore) { self.sema = sema }
  func readImage() -> CGImage? { lock.lock(); defer { lock.unlock() }; return storedImage }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    lock.lock()
    if captured { lock.unlock(); return }
    captured = true
    lock.unlock()
    let ci = CIImage(cvPixelBuffer: pb)
    let cg = ciContext.createCGImage(ci, from: ci.extent)
    lock.lock(); storedImage = cg; lock.unlock()
    sema.signal()
  }
}

private func captureWindowScreenshot(cgWindowId: CGWindowID?, captureId: String, params: [String: Any]) -> [String: Any] {
  let format = ((params["screenshotFormat"] as? String)?.lowercased() == "jpeg") ? "jpeg" : "png"
  let shotError: (String) -> [String: Any] = { ["path": "", "format": format, "error": $0] }
  guard CGPreflightScreenCaptureAccess() else { return shotError("Screen Recording permission not granted.") }
  guard let wid = cgWindowId else { return shotError("Window does not have a capturable CoreGraphics window ID.") }

  let lock = NSLock()
  var scWindow: SCWindow?
  var contentErr: Error?
  let contentSema = DispatchSemaphore(value: 0)
  SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, err in
    lock.lock(); contentErr = err; scWindow = content?.windows.first { $0.windowID == wid }; lock.unlock()
    contentSema.signal()
  }
  if contentSema.wait(timeout: .now() + 6.0) == .timedOut { return shotError("Timed out enumerating ScreenCaptureKit windows.") }
  lock.lock(); let resolvedWin = scWindow; let resolvedContentErr = contentErr; lock.unlock()
  if let err = resolvedContentErr { return shotError(err.localizedDescription) }
  guard let targetWin = resolvedWin, targetWin.frame.width > 1, targetWin.frame.height > 1 else {
    return shotError("Target window is minimized or unavailable to ScreenCaptureKit.")
  }

  let requestedScale = max(0.25, min(2.0, (params["screenshotScale"] as? NSNumber)?.doubleValue ?? 1.0))
  let maxEdge = max(64.0, (params["screenshotMaxEdge"] as? NSNumber)?.doubleValue ?? 1280.0)
  let rawW = targetWin.frame.width * requestedScale
  let rawH = targetWin.frame.height * requestedScale
  let ratio = min(1.0, maxEdge / max(rawW, rawH))
  let outW = max(1, Int((rawW * ratio).rounded()))
  let outH = max(1, Int((rawH * ratio).rounded()))

  let filter = SCContentFilter(desktopIndependentWindow: targetWin)
  let config = SCStreamConfiguration()
  config.showsCursor = false; config.scalesToFit = true; config.width = outW; config.height = outH

  var capturedImage: CGImage?
  var captureErr: Error?
  if #available(macOS 14.0, *) {
    let sema = DispatchSemaphore(value: 0)
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, err in
      lock.lock(); capturedImage = img; captureErr = err; lock.unlock()
      sema.signal()
    }
    if sema.wait(timeout: .now() + 6.0) == .timedOut { return shotError("ScreenCaptureKit screenshot timed out.") }
  } else {
    let sema = DispatchSemaphore(value: 0)
    let receiver = SingleFrameReceiver(sema)
    let stream = SCStream(filter: filter, configuration: config, delegate: nil)
    do {
      try stream.addStreamOutput(receiver, type: .screen, sampleHandlerQueue: DispatchQueue(label: "computer-driver.sck"))
      let startSema = DispatchSemaphore(value: 0)
      stream.startCapture { err in lock.lock(); captureErr = err; lock.unlock(); startSema.signal() }
      _ = startSema.wait(timeout: .now() + 4.0)
      lock.lock(); let startFailed = captureErr != nil; lock.unlock()
      if !startFailed { _ = sema.wait(timeout: .now() + 4.0) }
      let stopSema = DispatchSemaphore(value: 0)
      stream.stopCapture { _ in stopSema.signal() }
      _ = stopSema.wait(timeout: .now() + 2.0)
      lock.lock(); capturedImage = receiver.readImage(); lock.unlock()
    } catch { lock.lock(); captureErr = error; lock.unlock() }
  }

  lock.lock(); let finalImage = capturedImage; let finalErr = captureErr; lock.unlock()
  if let err = finalErr { return shotError(err.localizedDescription) }
  guard let cgImage = finalImage else { return shotError("Failed to capture window image.") }

  let ext = format == "jpeg" ? "jpg" : "png"
  let uti = (format == "jpeg" ? UTType.jpeg : UTType.png).identifier as CFString
  let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("computer-driver-\(captureId).\(ext)")
  guard let dest = CGImageDestinationCreateWithURL(fileURL as CFURL, uti, 1, nil) else { return shotError("Failed creating screenshot output file.") }
  CGImageDestinationAddImage(dest, cgImage, format == "jpeg" ? ([kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary) : nil)
  guard CGImageDestinationFinalize(dest) else { return shotError("Failed writing screenshot image data.") }
  return [
    "captureId": captureId, "path": fileURL.path, "format": format,
    "scale": (Double(outW) / Double(targetWin.frame.width) * 1000).rounded() / 1000,
    "width": cgImage.width, "height": cgImage.height,
  ]
}

private final class HelperState {
  static let maxNodes = 1200
  static let maxDepth = 64
  static let maxCachedWindows = 32
  var windowElements: [String: [Int: AXUIElement]] = [:]
  var windowOrder: [String] = []
  var snapshotCounter = 0

  func nextSnapshotId() -> String { snapshotCounter += 1; return "mac-\(snapshotCounter)-\(UUID().uuidString.prefix(8))" }
  func element(windowKey: String, index: Int) -> AXUIElement? { windowElements[windowKey]?[index] }
  func storeElements(windowKey: String, map: [Int: AXUIElement]) {
    windowElements[windowKey] = map
    windowOrder.removeAll { $0 == windowKey }
    windowOrder.append(windowKey)
    while windowOrder.count > HelperState.maxCachedWindows { windowElements.removeValue(forKey: windowOrder.removeFirst()) }
  }
}

private func observeWindow(
  app: NSRunningApplication, win: ResolvedWindow, params: [String: Any], subtreeIndex: Int?, state: HelperState
) throws -> [String: Any] {
  let windowKey = "\(app.processIdentifier):\(win.id)"
  var rootEl = win.axWindow
  if let subIdx = subtreeIndex {
    guard let found = state.element(windowKey: windowKey, index: subIdx) else {
      throw HelperError("element_not_found", "Element index \(subIdx) not found in cached snapshot.", hint: "Re-observe the window first.")
    }
    rootEl = found
  }

  let requestedMax = (params["maxElements"] as? NSNumber)?.intValue
  let nodeLimit = requestedMax != nil ? min(max(1, requestedMax!), HelperState.maxNodes) : HelperState.maxNodes
  let deadline = ProcessInfo.processInfo.systemUptime + 8.0
  var lines: [String] = []
  var elMap: [Int: AXUIElement] = [:]
  var truncated = false
  var nextIndex = 0

  func walk(_ el: AXUIElement, depth: Int, traversalDepth: Int) {
    if nextIndex >= nodeLimit || ProcessInfo.processInfo.systemUptime >= deadline { truncated = true; return }
    if traversalDepth > HelperState.maxDepth { return }
    let b = axCopyBatch(el)
    let rawRole = asString(b[0]) ?? "AXUnknown"
    let subrole = asString(b[1]) ?? ""
    let shortRole = rawRole.hasPrefix("AX") ? String(rawRole.dropFirst(2)) : rawRole
    let title = asString(b[2]) ?? ""; let desc = asString(b[3]) ?? ""; let placeholder = asString(b[4]) ?? ""
    let cleanLabel = sanitizeText(!title.isEmpty ? title : (!desc.isEmpty ? desc : placeholder))
    let cleanVal = isSecureRole(rawRole, subrole) ? "[REDACTED]" : sanitizeText(asString(b[5]) ?? "")
    let cleanId = sanitizeText(asString(b[9]) ?? "")
    let focused = asBool(b[7]) == true
    let children = b[8] as? [AXUIElement]

    if traversalDepth > 0 && passthroughContainerRoles.contains(rawRole)
      && cleanLabel.isEmpty && cleanVal.isEmpty && cleanId.isEmpty && !focused && !hasInteractiveAction(el) {
      if let children {
        for child in children {
          if nextIndex >= nodeLimit || ProcessInfo.processInfo.systemUptime >= deadline { truncated = true; break }
          walk(child, depth: depth, traversalDepth: traversalDepth + 1)
        }
      }
      return
    }

    let idx = nextIndex; nextIndex += 1; elMap[idx] = el
    var parts = ["\(String(repeating: "\t", count: depth))\(idx) \(shortRole)"]
    if !cleanLabel.isEmpty { parts.append(quote(cleanLabel)) }
    if !cleanVal.isEmpty && cleanVal != cleanLabel { parts.append("value=\(quote(cleanVal))") }
    if asBool(b[6]) == false { parts.append("[disabled]") }
    if focused && depth > 0 { parts.append("[focused]") }
    lines.append(parts.joined(separator: " "))

    if let children {
      for child in children {
        if nextIndex >= nodeLimit || ProcessInfo.processInfo.systemUptime >= deadline { truncated = true; break }
        walk(child, depth: depth + 1, traversalDepth: traversalDepth + 1)
      }
    }
  }

  walk(rootEl, depth: 0, traversalDepth: 0)
  if subtreeIndex == nil { state.storeElements(windowKey: windowKey, map: elMap) }
  let snapId = state.nextSnapshotId()
  var result: [String: Any] = ["id": snapId, "app": appInfoDict(app), "window": win.info, "treeText": lines.joined(separator: "\n"), "elementCount": nextIndex]
  if truncated { result["truncated"] = true }
  if (params["noScreenshot"] as? Bool) != true && (params["textOnly"] as? Bool) != true {
    result["screenshot"] = captureWindowScreenshot(cgWindowId: win.cgWindowId, captureId: snapId, params: params)
  }
  return result
}

private let keyCodeMap: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "+": 24, "9": 25, "7": 26, "-": 27, "8": 28,
  "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36,
  "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
  "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51, "esc": 53, "escape": 53,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
  "f9": 101, "f10": 109, "f11": 103, "f12": 111, "home": 115, "pageup": 116, "del": 117,
  "delete": 117, "forwarddelete": 117, "end": 119, "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126,
]

private func isTargetWindowFocused(_ app: NSRunningApplication, win: ResolvedWindow) -> Bool {
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  if !(app.isActive || axBool(appEl, kAXFrontmostAttribute) == true) || axBool(win.axWindow, kAXMinimizedAttribute) == true { return false }
  if let focusedWin = axAttr(appEl, kAXFocusedWindowAttribute) { return CFEqual(focusedWin, win.axWindow) }
  return true
}

private func ensureForeground(_ app: NSRunningApplication, win: ResolvedWindow, restoreWindow: Bool) throws {
  try assertNoActiveSecurityPrompt()
  if isTargetWindowFocused(app, win: win) { return }
  guard restoreWindow else {
    throw HelperError("background_unavailable", "Target window in \"\(app.localizedName ?? "app")\" is not focused for synthetic input.",
                      hint: "Pass \"restoreWindow\": true to bring the target window forward for synthetic pointer/keyboard input.")
  }
  if axBool(win.axWindow, kAXMinimizedAttribute) == true {
    _ = AXUIElementSetAttributeValue(win.axWindow, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
  }
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  _ = AXUIElementSetAttributeValue(appEl, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  if #available(macOS 14.0, *) { app.activate() } else { app.activate(options: [.activateIgnoringOtherApps]) }
  _ = AXUIElementSetAttributeValue(win.axWindow, kAXMainAttribute as CFString, kCFBooleanTrue)
  _ = AXUIElementPerformAction(win.axWindow, kAXRaiseAction as CFString)

  let deadline = ProcessInfo.processInfo.systemUptime + 0.45
  while ProcessInfo.processInfo.systemUptime < deadline {
    if isTargetWindowFocused(app, win: win) { try assertNoActiveSecurityPrompt(); return }
    usleep(20_000)
  }
  try assertNoActiveSecurityPrompt()
  guard isTargetWindowFocused(app, win: win) else {
    throw HelperError("window_not_focused", "Failed to focus target window in \"\(app.localizedName ?? "app")\".",
                      hint: "Ensure the window is not blocked by another modal dialog.")
  }
}

private func postMouseClick(at pt: CGPoint, button: String, clicks: Int) throws {
  try assertNoActiveSecurityPrompt()
  let saved = CGEvent(source: nil)?.location
  let (downType, upType, cgBtn): (CGEventType, CGEventType, CGMouseButton) =
    button == "right" ? (.rightMouseDown, .rightMouseUp, .right) :
    button == "middle" ? (.otherMouseDown, .otherMouseUp, .center) : (.leftMouseDown, .leftMouseUp, .left)
  for c in 1...max(1, clicks) {
    guard let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn),
          let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn)
    else { throw HelperError("accessibility_error", "Failed to construct CGEvent mouse click.") }
    down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
    up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
    down.post(tap: .cghidEventTap); up.post(tap: .cghidEventTap)
  }
  if let prev = saved { usleep(20_000); CGWarpMouseCursorPosition(prev) }
}

private func postScroll(at pt: CGPoint?, direction: String, amount: Int) throws {
  try assertNoActiveSecurityPrompt()
  let saved = CGEvent(source: nil)?.location
  if let target = pt { CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: target, mouseButton: .left)?.post(tap: .cghidEventTap) }
  let delta = Int32(min(max(1, amount), 100) * 40)
  let (dy, dx): (Int32, Int32) = direction == "up" ? (delta, 0) : direction == "left" ? (0, delta) : direction == "right" ? (0, -delta) : (-delta, 0)
  guard let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else {
    throw HelperError("accessibility_error", "Failed to construct CGEvent scroll event.")
  }
  ev.post(tap: .cghidEventTap)
  if pt != nil, let prev = saved { usleep(20_000); CGWarpMouseCursorPosition(prev) }
}

private func postUnicodeText(_ text: String) throws {
  try assertNoActiveSecurityPrompt()
  var chunk: [UniChar] = []
  func flushChunk() throws {
    if chunk.isEmpty { return }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
    else { throw HelperError("accessibility_error", "Failed to construct CGEvent keyboard input.") }
    down.flags = []; up.flags = []
    chunk.withUnsafeBufferPointer { buf in
      down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
      up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
    }
    down.post(tap: .cghidEventTap); up.post(tap: .cghidEventTap)
    chunk.removeAll(keepingCapacity: true)
  }
  for scalar in text.unicodeScalars {
    let units = Array(scalar.utf16)
    if chunk.count + units.count > 20 { try flushChunk() }
    chunk.append(contentsOf: units)
  }
  try flushChunk()
}

private func postKeyCombo(_ combo: String) throws {
  try assertNoActiveSecurityPrompt()
  let cleaned = stripControlAndFormat(combo).trimmingCharacters(in: .whitespacesAndNewlines)
  guard !cleaned.isEmpty else { throw HelperError("invalid_argument", "Invalid key combo \"\(combo)\".") }
  let rawParts: [String]
  if cleaned == "+" { rawParts = ["+"] }
  else if cleaned.hasSuffix("++") {
    let prefix = String(cleaned.dropLast(2))
    guard !prefix.isEmpty, !prefix.hasSuffix("+") else { throw HelperError("invalid_argument", "Invalid key combo \"\(combo)\".") }
    rawParts = prefix.components(separatedBy: "+") + ["+"]
  } else { rawParts = cleaned.components(separatedBy: "+") }

  var flags: CGEventFlags = []
  var keyToken: String?
  for raw in rawParts {
    let trimmed = raw.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { throw HelperError("invalid_argument", "Invalid key combo \"\(combo)\".") }
    let token = trimmed == "+" ? "+" : trimmed.lowercased()
    switch token {
    case "cmd", "command", "meta", "super", "win", "cmdorctrl": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "opt", "option", "alt": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    default:
      guard keyToken == nil else { throw HelperError("invalid_argument", "Multiple keys in combo \"\(combo)\".") }
      keyToken = token
    }
  }
  guard let primary = keyToken, let vk = keyCodeMap[primary] else {
    throw HelperError("invalid_argument", "Unsupported key \"\(keyToken ?? "")\" in \"\(combo)\".")
  }
  if primary == "+" { flags.insert(.maskShift) }
  guard let down = CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: false)
  else { throw HelperError("accessibility_error", "Failed to construct CGEvent key event.") }
  down.flags = flags; up.flags = flags
  down.post(tap: .cghidEventTap); up.post(tap: .cghidEventTap)
}

private func performAction(kind: String, params: [String: Any], state: HelperState) throws -> [String: Any] {
  guard let appName = params["app"] as? String else { throw HelperError("invalid_argument", "\"app\" is required.") }
  let app = try resolveRunningApp(appName)
  let win = try selectWindow(app, params: params)
  let windowKey = "\(app.processIdentifier):\(win.id)"
  let restoreWindow = (params["restoreWindow"] as? Bool) == true
  var delivery = "background"; var route = "accessibility"; var effect = "confirmed"
  var evidence: String?; var committed: String?; var verified: Bool?

  func lookupElement(_ idx: Int, requireEnabled: Bool = true) throws -> AXUIElement {
    guard let el = state.element(windowKey: windowKey, index: idx) else {
      throw HelperError("element_not_found", "Element index \(idx) not found in window cache.", hint: "Re-observe the window first.")
    }
    if requireEnabled && axBool(el, kAXEnabledAttribute) == false { throw HelperError("element_not_enabled", "Element \(idx) is disabled.") }
    return el
  }
  func fgClick(at pt: CGPoint, button: String, clicks: Int) throws {
    try ensureForeground(app, win: win, restoreWindow: restoreWindow)
    try postMouseClick(at: pt, button: button, clicks: clicks)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"
    evidence = "cgevent:click(\(button)x\(clicks))"
  }
  func fgType(_ text: String, focusEl: AXUIElement? = nil) throws {
    try ensureForeground(app, win: win, restoreWindow: restoreWindow)
    if let el = focusEl, let rect = axBounds(el) { try postMouseClick(at: CGPoint(x: rect.midX, y: rect.midY), button: "left", clicks: 1) }
    try postUnicodeText(text)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"; committed = "unproven"
    evidence = "cgevent:typeText"
  }

  switch kind {
  case "click":
    let button = (params["button"] as? String) ?? "left"; let clicks = (params["clicks"] as? NSNumber)?.intValue ?? 1
    if let idx = (params["elementIndex"] as? NSNumber)?.intValue {
      let el = try lookupElement(idx)
      if button == "left" && clicks == 1 {
        let role = axString(el, kAXRoleAttribute) ?? ""
        let isToggle = role == "AXCheckBox" || role == "AXSwitch" || role == "AXRadioButton"
        let beforeVal = isToggle ? (axString(el, kAXValueAttribute) ?? "") : ""
        if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
          if isToggle {
            let afterVal = axString(el, kAXValueAttribute) ?? ""
            effect = beforeVal != afterVal ? "confirmed" : "suspected_noop"
            evidence = "ax:AXPress value: \(beforeVal) -> \(afterVal)"; verified = beforeVal != afterVal
          } else { evidence = "ax:AXPress"; verified = true }
          break
        }
      }
      guard let rect = axBounds(el) else { throw HelperError("element_not_clickable", "Element \(idx) does not support AXPress and has no screen bounds.") }
      try fgClick(at: CGPoint(x: rect.midX, y: rect.midY), button: button, clicks: clicks)
    } else if let x = (params["x"] as? NSNumber)?.doubleValue, let y = (params["y"] as? NSNumber)?.doubleValue {
      try fgClick(at: CGPoint(x: x, y: y), button: button, clicks: clicks)
    } else { throw HelperError("invalid_argument", "click requires elementIndex or x/y coordinates.") }

  case "setValue":
    guard let idx = (params["elementIndex"] as? NSNumber)?.intValue, let value = params["value"] as? String else {
      throw HelperError("invalid_argument", "setValue requires elementIndex and value.")
    }
    let el = try lookupElement(idx)
    var settable: DarwinBoolean = false
    if AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) != .success || !settable.boolValue {
      throw HelperError("value_not_settable", "Element \(idx) does not accept AXValue writes.")
    }
    let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, value as CFString)
    guard err == .success else { throw HelperError("accessibility_error", "AXUIElementSetAttributeValue failed (\(err.rawValue)).") }
    if isSecureElement(el) { committed = "unproven"; effect = "unverifiable" } else {
      let matched = (axString(el, kAXValueAttribute) ?? "") == value
      committed = matched ? "committed" : "not_committed"; effect = matched ? "confirmed" : "suspected_noop"
      verified = matched; evidence = matched ? "ax_value readback matched" : "ax_value readback differed"
    }

  case "typeText":
    guard let text = params["text"] as? String else { throw HelperError("invalid_argument", "typeText requires text.") }
    if let idx = (params["elementIndex"] as? NSNumber)?.intValue {
      let el = try lookupElement(idx)
      if isSecureElement(el) { try fgType(text, focusEl: el); break }
      var settable: DarwinBoolean = false
      if AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue {
        let current = axString(el, kAXValueAttribute) ?? ""
        var nextValue = current + text
        if let rangeRaw = axAttr(el, kAXSelectedTextRangeAttribute), CFGetTypeID(rangeRaw) == AXValueGetTypeID() {
          var cfRange = CFRange(location: 0, length: 0)
          if AXValueGetValue(rangeRaw as! AXValue, .cfRange, &cfRange), cfRange.location >= 0, cfRange.location <= current.utf16.count {
            let ns = current as NSString
            nextValue = ns.replacingCharacters(in: NSRange(location: cfRange.location, length: max(0, min(cfRange.length, ns.length - cfRange.location))), with: text)
          }
        }
        if AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, nextValue as CFString) == .success {
          let matched = (axString(el, kAXValueAttribute) ?? "") == nextValue
          committed = matched ? "committed" : "not_committed"; effect = matched ? "confirmed" : "suspected_noop"; verified = matched
          break
        }
      }
      try fgType(text, focusEl: el)
    } else { try fgType(text) }

  case "pressKey", "hotkey":
    guard let key = params["key"] as? String else { throw HelperError("invalid_argument", "\(kind) requires key.") }
    try ensureForeground(app, win: win, restoreWindow: restoreWindow); try postKeyCombo(key)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"

  case "scroll":
    try ensureForeground(app, win: win, restoreWindow: restoreWindow)
    let pt: CGPoint?
    if let x = (params["x"] as? NSNumber)?.doubleValue, let y = (params["y"] as? NSNumber)?.doubleValue {
      pt = CGPoint(x: x, y: y)
    } else if let idx = (params["elementIndex"] as? NSNumber)?.intValue {
      let el = try lookupElement(idx, requireEnabled: false)
      guard let r = axBounds(el) else { throw HelperError("element_not_clickable", "Element \(idx) has no screen bounds for scroll.") }
      pt = CGPoint(x: r.midX, y: r.midY)
    } else {
      pt = win.bounds.map { CGPoint(x: $0.midX, y: $0.midY) }
    }
    try postScroll(at: pt, direction: (params["direction"] as? String) ?? "down", amount: (params["amount"] as? NSNumber)?.intValue ?? 3)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"

  default: throw HelperError("action_not_supported", "Unsupported action kind \"\(kind)\".")
  }

  usleep(30_000)
  let snapshot = try observeWindow(app: app, win: win, params: params, subtreeIndex: nil, state: state)
  var res: [String: Any] = ["action": kind, "effect": effect, "delivery": delivery, "route": route, "snapshot": snapshot]
  if let evidence { res["evidence"] = evidence }; if let committed { res["committed"] = committed }; if let verified { res["verified"] = verified }
  return res
}

private func launchApp(_ params: [String: Any]) throws -> [String: Any] {
  guard let appName = params["app"] as? String, !appName.trimmingCharacters(in: .whitespaces).isEmpty else {
    throw HelperError("invalid_argument", "\"app\" is required.")
  }
  try assertAppAllowed(name: appName, bundleId: appName)
  var appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: appName)
    ?? NSWorkspace.shared.runningApplications.first { $0.localizedName?.lowercased() == appName.lowercased() }?.bundleURL
  if appURL == nil {
    let candidate = appName.hasSuffix(".app") ? appName : "\(appName).app"
    for dir in ["/Applications", "/System/Applications", NSHomeDirectory() + "/Applications"] {
      let full = (dir as NSString).appendingPathComponent(candidate)
      if FileManager.default.fileExists(atPath: full) { appURL = URL(fileURLWithPath: full); break }
    }
  }
  guard let targetURL = appURL else { throw HelperError("app_not_found", "Could not locate application \"\(appName)\".") }
  let expectedName = targetURL.deletingPathExtension().lastPathComponent
  let expectedBundleId = Bundle(url: targetURL)?.bundleIdentifier
  try assertAppAllowed(name: expectedName, bundleId: expectedBundleId)

  let activate = (params["activate"] as? Bool) ?? false
  let findRunning: () -> NSRunningApplication? = {
    if let bid = expectedBundleId,
       let live = NSRunningApplication.runningApplications(withBundleIdentifier: bid).first(where: { !$0.isTerminated }) {
      return live
    }
    let apps = freshRunningApps()
    if let bid = expectedBundleId, let byBid = apps.first(where: { $0.bundleIdentifier?.lowercased() == bid.lowercased() }) { return byBid }
    if let byUrl = apps.first(where: { $0.bundleURL?.standardizedFileURL == targetURL.standardizedFileURL }) { return byUrl }
    return apps.first { $0.localizedName?.lowercased() == expectedName.lowercased() || $0.localizedName?.lowercased() == appName.lowercased() }
  }
  let hasAXWindow: (NSRunningApplication) -> Bool = { running in
    guard AXIsProcessTrusted() else { return true }
    let appEl = AXUIElementCreateApplication(running.processIdentifier)
    AXUIElementSetMessagingTimeout(appEl, 0.5)
    AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    return ((axAttr(appEl, kAXWindowsAttribute) as? [AXUIElement])?.isEmpty == false)
  }

  var launched: NSRunningApplication?
  var usedOpenBg = false
  if !activate {
    let openArgs: [String]
    if appName.contains(".") && !appName.contains("/") && !appName.hasSuffix(".app") {
      openArgs = ["-g", "-b", appName]
    } else if FileManager.default.fileExists(atPath: appName) {
      openArgs = ["-g", appName]
    } else {
      openArgs = ["-g", "-a", appName]
    }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = openArgs
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    if (try? proc.run()) != nil {
      proc.waitUntilExit()
      usedOpenBg = proc.terminationStatus == 0
    }
  }

  if !usedOpenBg {
    let cfg = NSWorkspace.OpenConfiguration(); cfg.activates = activate
    var openErr: Error?
    let sema = DispatchSemaphore(value: 0)
    NSWorkspace.shared.openApplication(at: targetURL, configuration: cfg) { app, err in launched = app; openErr = err; sema.signal() }
    if sema.wait(timeout: .now() + 15.0) == .timedOut { throw HelperError("action_timeout", "Timed out launching \"\(appName)\".") }
    if let err = openErr { throw HelperError("app_not_found", "Failed to launch \"\(appName)\": \(err.localizedDescription)") }
  }

  let waitDeadline = ProcessInfo.processInfo.systemUptime + 1.5
  while ProcessInfo.processInfo.systemUptime < waitDeadline {
    if launched == nil || launched?.isTerminated == true { launched = findRunning() }
    if let running = launched, hasAXWindow(running) { break }
    usleep(100_000)
  }
  if launched == nil { launched = findRunning() }
  guard let resultApp = launched else { throw HelperError("app_not_found", "Application \"\(appName)\" did not return a handle.") }
  try assertAppAllowed(name: resultApp.localizedName, bundleId: resultApp.bundleIdentifier)
  return appInfoDict(resultApp)
}

private func handleOp(_ op: String, params: [String: Any], state: HelperState) throws -> Any {
  switch op {
  case "permissions":
    let ax = AXIsProcessTrusted(); let sc = CGPreflightScreenCaptureAccess()
    var axItem: [String: Any] = ["id": "accessibility", "granted": ax, "status": ax ? "granted" : "denied"]
    if !ax { axItem["hint"] = "Grant Accessibility permission in System Settings -> Privacy & Security -> Accessibility." }
    var scItem: [String: Any] = ["id": "screenshots", "granted": sc, "status": sc ? "granted" : "denied"]
    if !sc { scItem["hint"] = "Grant Screen Recording permission in System Settings -> Privacy & Security -> Screen & System Audio Recording." }
    return [axItem, scItem]
  case "listApps":
    let visiblePids = Set(queryCGWindows(onScreenOnly: true).map { $0.pid })
    return freshRunningApps()
      .filter { $0.activationPolicy == .regular || ($0.activationPolicy == .accessory && visiblePids.contains($0.processIdentifier)) }
      .map(appInfoDict)
  case "launchApp": return try launchApp(params)
  case "listWindows":
    guard let appName = params["app"] as? String else { throw HelperError("invalid_argument", "\"app\" is required.") }
    return try enumerateWindows(for: try resolveRunningApp(appName)).map { $0.info }
  case "getAppState":
    guard let appName = params["app"] as? String else { throw HelperError("invalid_argument", "\"app\" is required.") }
    let app = try resolveRunningApp(appName)
    return try observeWindow(app: app, win: try selectWindow(app, params: params), params: params, subtreeIndex: (params["elementIndex"] as? NSNumber)?.intValue, state: state)
  case "action":
    guard let kind = params["kind"] as? String else { throw HelperError("invalid_argument", "\"kind\" is required.") }
    return try performAction(kind: kind, params: (params["params"] as? [String: Any]) ?? [:], state: state)
  default: throw HelperError("invalid_argument", "Unknown helper op \"\(op)\".")
  }
}

private func writeJSONLine(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: []), let str = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write(Data((str + "\n").utf8)); fflush(stdout)
  }
}

AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.5)

DispatchQueue.global(qos: .userInitiated).async {
  let state = HelperState()
  while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    autoreleasepool {
      do {
        guard let data = trimmed.data(using: .utf8),
              let req = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let op = req["op"] as? String else {
          throw HelperError("invalid_argument", "Request must be a JSON object with an \"op\" string.")
        }
        var params = (req["params"] as? [String: Any]) ?? [:]
        if op == "action", let kind = req["kind"] as? String { params = ["kind": kind, "params": params] }
        writeJSONLine(["ok": true, "result": try handleOp(op, params: params, state: state)])
      } catch let err as HelperError {
        var errObj: [String: Any] = ["ok": false, "code": err.code, "error": err.message]
        if let hint = err.hint { errObj["hint"] = hint }
        writeJSONLine(errObj)
      } catch {
        writeJSONLine(["ok": false, "code": "accessibility_error", "error": error.localizedDescription])
      }
    }
  }
  exit(0)
}

RunLoop.main.run()
