import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - Error & Defense-in-Depth Safety

struct HelperError: Error {
  let code: String
  let message: String
  let hint: String?
  let details: [String: Any]?
  init(_ code: String, _ message: String, hint: String? = nil, details: [String: Any]? = nil) {
    self.code = code
    self.message = message
    self.hint = hint
    self.details = details
  }
}

private let securityPromptTokens = [
  "securityagent", "universalaccessauthwarn", "coreautha", "coreservicesuiagent",
  "corelocationagent", "usernotificationcenter",
  "com.apple.securityagent", "com.apple.universalaccessauthwarn", "com.apple.coreservicesuiagent",
  "com.apple.corelocationagent", "com.apple.usernotificationcenter",
]
private let blockedAppTokens = [
  "1password", "agilebits.onepassword", "bitwarden", "dashlane", "lastpass", "nordpass",
  "proton pass", "protonpass", "ch.proton.pass", "me.proton.pass", "keepass",
  "keychain access", "com.apple.keychainaccess",
]

private func stripControlAndFormat(_ input: String) -> String {
  String(input.unicodeScalars.filter {
    let cat = $0.properties.generalCategory
    return cat != .control && cat != .format
  })
}

private func matchesTokens(_ values: [String?], _ tokens: [String]) -> Bool {
  for case let raw? in values {
    let norm = stripControlAndFormat(raw).lowercased()
      .components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
    if norm.isEmpty { continue }
    let compact = norm.replacingOccurrences(of: " ", with: "")
    if tokens.contains(where: { norm.contains($0) || compact.contains($0.replacingOccurrences(of: " ", with: "")) }) {
      return true
    }
  }
  return false
}

private func assertAppAllowed(name: String?, bundleId: String? = nil) throws {
  let label = stripControlAndFormat(name ?? bundleId ?? "app").trimmingCharacters(in: .whitespacesAndNewlines)
  if matchesTokens([name, bundleId], securityPromptTokens) {
    throw HelperError("security_prompt_blocked", "Automation is blocked for OS security prompt \"\(label)\".",
                      hint: "Security and permission dialogs require direct user interaction.")
  }
  if matchesTokens([name, bundleId], blockedAppTokens) {
    throw HelperError("app_blocked", "Automation is blocked for sensitive credential manager \"\(label)\".",
                      hint: "Password managers and system keychains are blocked to protect secrets.")
  }
}

// MARK: - AX Helpers

private func axAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
  var value: AnyObject?
  return AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success ? value : nil
}

private func axString(_ el: AXUIElement, _ attr: String) -> String? {
  guard let raw = axAttr(el, attr) else { return nil }
  if let s = raw as? String { return s }
  if let n = raw as? NSNumber { return n.stringValue }
  return nil
}

private func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
  guard let raw = axAttr(el, attr) else { return nil }
  if let b = raw as? Bool { return b }
  if let n = raw as? NSNumber { return n.boolValue }
  return nil
}

private func axBounds(_ el: AXUIElement) -> CGRect? {
  guard let posRaw = axAttr(el, kAXPositionAttribute), let sizeRaw = axAttr(el, kAXSizeAttribute),
        CFGetTypeID(posRaw) == AXValueGetTypeID(), CFGetTypeID(sizeRaw) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero
  var sz = CGSize.zero
  guard AXValueGetValue(posRaw as! AXValue, .cgPoint, &pt),
        AXValueGetValue(sizeRaw as! AXValue, .cgSize, &sz) else { return nil }
  return CGRect(origin: pt, size: sz)
}

private func boundsDict(_ r: CGRect) -> [String: Any] {
  ["x": Int(r.origin.x.rounded()), "y": Int(r.origin.y.rounded()),
   "width": Int(r.size.width.rounded()), "height": Int(r.size.height.rounded())]
}

private func isSecureElement(_ el: AXUIElement) -> Bool {
  let role = axString(el, kAXRoleAttribute) ?? ""
  let subrole = axString(el, kAXSubroleAttribute) ?? ""
  return role == "AXSecureTextField" || role == "AXSecureTextArea" || subrole == "AXSecureTextField"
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

// MARK: - App & Window Discovery

private struct CGWinRecord {
  let windowId: CGWindowID
  let pid: pid_t
  let title: String
  let bounds: CGRect
}

private func queryCGWindows(onScreenOnly: Bool) -> [CGWinRecord] {
  let opts: CGWindowListOption = onScreenOnly ? [.optionOnScreenOnly, .excludeDesktopElements] : [.excludeDesktopElements]
  guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return [] }
  var out: [CGWinRecord] = []
  for item in list {
    guard let wid = (item[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
          let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
          ((item[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0) == 0 else { continue }
    var rect = CGRect.zero
    if let b = item[kCGWindowBounds as String] as? NSDictionary { CGRectMakeWithDictionaryRepresentation(b, &rect) }
    if rect.width <= 1 || rect.height <= 1 { continue }
    out.append(CGWinRecord(windowId: wid, pid: pid, title: (item[kCGWindowName as String] as? String) ?? "", bounds: rect))
  }
  return out
}

private func appInfoDict(_ app: NSRunningApplication) -> [String: Any] {
  let pid = Int(app.processIdentifier)
  var dict: [String: Any] = [
    "id": app.bundleIdentifier ?? "pid-\(pid)",
    "name": app.localizedName ?? app.bundleIdentifier ?? "pid-\(pid)",
    "pid": pid,
    "active": app.isActive,
    "accessory": app.activationPolicy == .accessory,
  ]
  if let bundleId = app.bundleIdentifier { dict["bundleId"] = bundleId }
  return dict
}

private func resolveRunningApp(_ selector: String) throws -> NSRunningApplication {
  try assertAppAllowed(name: selector, bundleId: selector)
  let needle = selector.trimmingCharacters(in: .whitespacesAndNewlines)
  let lower = needle.lowercased()
  let apps = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }

  if lower.hasPrefix("pid:"), let pidNum = Int32(lower.dropFirst(4)),
     let match = apps.first(where: { $0.processIdentifier == pidNum }) {
    try assertAppAllowed(name: match.localizedName, bundleId: match.bundleIdentifier)
    return match
  }
  if let pidNum = Int32(needle), let match = apps.first(where: { $0.processIdentifier == pidNum }) {
    try assertAppAllowed(name: match.localizedName, bundleId: match.bundleIdentifier)
    return match
  }
  let match = apps.first(where: { $0.bundleIdentifier?.lowercased() == lower || $0.localizedName?.lowercased() == lower })
    ?? apps.first(where: { ($0.localizedName?.lowercased().contains(lower) ?? false) || ($0.bundleIdentifier?.lowercased().contains(lower) ?? false) })
  guard let found = match else {
    throw HelperError("app_not_found", "Application \"\(selector)\" is not running.")
  }
  try assertAppAllowed(name: found.localizedName, bundleId: found.bundleIdentifier)
  return found
}

private struct ResolvedWindow {
  let axWindow: AXUIElement
  let cgWindowId: CGWindowID?
  let info: [String: Any]
  let id: String
  let bounds: CGRect?
}

private func enumerateWindows(for app: NSRunningApplication) throws -> [ResolvedWindow] {
  guard AXIsProcessTrusted() else {
    throw HelperError("permission_denied", "Accessibility permission is not granted.",
                      hint: "Grant Accessibility permission in System Settings -> Privacy & Security -> Accessibility.")
  }
  let appEl = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(appEl, 2.0)
  let focusedWin = axAttr(appEl, kAXFocusedWindowAttribute)
  let axWindows = (axAttr(appEl, kAXWindowsAttribute) as? [AXUIElement]) ?? []
  let cgWins = queryCGWindows(onScreenOnly: false).filter { $0.pid == app.processIdentifier }
  var usedCG = Set<CGWindowID>()
  var resolved: [ResolvedWindow] = []

  for (idx, win) in axWindows.enumerated() {
    let title = axString(win, kAXTitleAttribute) ?? ""
    let bounds = axBounds(win)
    let minimized = axBool(win, kAXMinimizedAttribute) ?? false
    let focused = (focusedWin != nil && CFEqual(focusedWin!, win)) || (app.isActive && idx == 0 && !minimized)

    let matchedCG = bounds.flatMap { b in
      cgWins.first(where: {
        !usedCG.contains($0.windowId) && abs($0.bounds.origin.x - b.origin.x) <= 4
          && abs($0.bounds.origin.y - b.origin.y) <= 4 && abs($0.bounds.width - b.width) <= 4
          && abs($0.bounds.height - b.height) <= 4
      })
    } ?? (!title.isEmpty ? cgWins.first(where: { !usedCG.contains($0.windowId) && $0.title == title }) : nil)
      ?? cgWins.first(where: { !usedCG.contains($0.windowId) })
    if let m = matchedCG { usedCG.insert(m.windowId) }

    let widStr = matchedCG.map { String($0.windowId) } ?? "ax-\(app.processIdentifier)-\(idx)"
    let finalBounds = bounds ?? matchedCG?.bounds
    var info: [String: Any] = [
      "id": widStr, "index": idx, "title": title, "appPid": Int(app.processIdentifier),
      "minimized": minimized, "focused": focused,
    ]
    if let b = finalBounds { info["bounds"] = boundsDict(b) }
    resolved.append(ResolvedWindow(axWindow: win, cgWindowId: matchedCG?.windowId, info: info, id: widStr, bounds: finalBounds))
  }
  return resolved
}

private func selectWindow(_ app: NSRunningApplication, params: [String: Any]) throws -> ResolvedWindow {
  let windows = try enumerateWindows(for: app)
  guard !windows.isEmpty else {
    throw HelperError("window_not_found", "No accessible windows found for \"\(app.localizedName ?? "app")\".")
  }
  if let wid = params["windowId"] as? String, !wid.isEmpty {
    guard let match = windows.first(where: { $0.id == wid }) else {
      throw HelperError("window_not_found", "Window id \"\(wid)\" not found.")
    }
    return match
  }
  if let widx = (params["windowIndex"] as? NSNumber)?.intValue {
    guard widx >= 0 && widx < windows.count else {
      throw HelperError("window_not_found", "Window index \(widx) out of range (0..<\(windows.count)).")
    }
    return windows[widx]
  }
  return windows.first(where: { ($0.info["focused"] as? Bool) == true }) ?? windows[0]
}

// MARK: - Screenshot Capture (ScreenCaptureKit, showsCursor = false)

private final class SingleFrameReceiver: NSObject, SCStreamOutput {
  private let sema: DispatchSemaphore
  private let ciContext = CIContext()
  var image: CGImage?
  private var captured = false
  init(_ sema: DispatchSemaphore) { self.sema = sema }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, !captured, let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    captured = true
    let ci = CIImage(cvPixelBuffer: pb)
    image = ciContext.createCGImage(ci, from: ci.extent)
    sema.signal()
  }
}

private func captureWindowScreenshot(cgWindowId: CGWindowID?, captureId: String, params: [String: Any]) -> [String: Any] {
  let format = ((params["screenshotFormat"] as? String)?.lowercased() == "jpeg") ? "jpeg" : "png"
  let shotError: (String) -> [String: Any] = { ["path": "", "format": format, "error": $0] }
  guard CGPreflightScreenCaptureAccess() else { return shotError("Screen Recording permission not granted.") }
  guard let wid = cgWindowId else { return shotError("Window does not have a capturable CoreGraphics window ID.") }

  var scWindow: SCWindow?
  var contentErr: Error?
  let contentSema = DispatchSemaphore(value: 0)
  SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, err in
    contentErr = err
    scWindow = content?.windows.first(where: { $0.windowID == wid })
    contentSema.signal()
  }
  if contentSema.wait(timeout: .now() + 6.0) == .timedOut { return shotError("Timed out enumerating ScreenCaptureKit windows.") }
  if let err = contentErr { return shotError(err.localizedDescription) }
  guard let targetWin = scWindow, targetWin.frame.width > 1, targetWin.frame.height > 1 else {
    return shotError("Target window is minimized or unavailable to ScreenCaptureKit.")
  }

  let requestedScale = max(0.25, min(2.0, (params["screenshotScale"] as? NSNumber)?.doubleValue ?? 1.0))
  let maxEdge = max(64.0, (params["screenshotMaxEdge"] as? NSNumber)?.doubleValue ?? 1280.0)
  let rawW = targetWin.frame.width * requestedScale
  let rawH = targetWin.frame.height * requestedScale
  let ratio = min(1.0, maxEdge / max(rawW, rawH))
  let outW = max(1, Int((rawW * ratio).rounded()))
  let outH = max(1, Int((rawH * ratio).rounded()))
  let effScale = (Double(outW) / Double(targetWin.frame.width) * 1000).rounded() / 1000

  let filter = SCContentFilter(desktopIndependentWindow: targetWin)
  let config = SCStreamConfiguration()
  config.showsCursor = false
  config.scalesToFit = true
  config.width = outW
  config.height = outH

  var capturedImage: CGImage?
  var captureErr: Error?
  if #available(macOS 14.0, *) {
    let sema = DispatchSemaphore(value: 0)
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, err in
      capturedImage = img
      captureErr = err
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
      stream.startCapture { err in captureErr = err; startSema.signal() }
      _ = startSema.wait(timeout: .now() + 4.0)
      if captureErr == nil { _ = sema.wait(timeout: .now() + 4.0) }
      let stopSema = DispatchSemaphore(value: 0)
      stream.stopCapture { _ in stopSema.signal() }
      _ = stopSema.wait(timeout: .now() + 2.0)
      capturedImage = receiver.image
    } catch { captureErr = error }
  }

  if let err = captureErr { return shotError(err.localizedDescription) }
  guard let cgImage = capturedImage else { return shotError("Failed to capture window image.") }

  let ext = format == "jpeg" ? "jpg" : "png"
  let uti = (format == "jpeg" ? UTType.jpeg : UTType.png).identifier as CFString
  let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("computer-driver-\(captureId).\(ext)")
  guard let dest = CGImageDestinationCreateWithURL(fileURL as CFURL, uti, 1, nil) else {
    return shotError("Failed creating screenshot output file.")
  }
  let props: CFDictionary? = format == "jpeg" ? [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary : nil
  CGImageDestinationAddImage(dest, cgImage, props)
  guard CGImageDestinationFinalize(dest) else { return shotError("Failed writing screenshot image data.") }
  return ["captureId": captureId, "path": fileURL.path, "format": format,
          "scale": effScale, "width": cgImage.width, "height": cgImage.height]
}

// MARK: - Accessibility Tree Walk & Per-Window Cache

private final class HelperState {
  static let maxNodes = 1200
  static let maxDepth = 64
  static let maxCachedWindows = 32
  var windowElements: [String: [Int: AXUIElement]] = [:]
  var windowOrder: [String] = []
  var snapshotCounter = 0

  func nextSnapshotId() -> String {
    snapshotCounter += 1
    return "mac-\(snapshotCounter)-\(UUID().uuidString.prefix(8))"
  }

  func storeElements(windowKey: String, map: [Int: AXUIElement]) {
    windowElements[windowKey] = map
    windowOrder.removeAll { $0 == windowKey }
    windowOrder.append(windowKey)
    while windowOrder.count > HelperState.maxCachedWindows {
      windowElements.removeValue(forKey: windowOrder.removeFirst())
    }
  }

  func element(windowKey: String, index: Int) -> AXUIElement? { windowElements[windowKey]?[index] }
}

private func observeWindow(app: NSRunningApplication, win: ResolvedWindow, params: [String: Any], state: HelperState) throws -> [String: Any] {
  let windowKey = "\(app.processIdentifier):\(win.id)"
  var rootEl = win.axWindow
  if let subIdx = (params["elementIndex"] as? NSNumber)?.intValue {
    guard let found = state.element(windowKey: windowKey, index: subIdx) else {
      throw HelperError("element_not_found", "Element index \(subIdx) not found in cached snapshot.", hint: "Re-observe the window first.")
    }
    rootEl = found
  }

  var lines: [String] = []
  var elMap: [Int: AXUIElement] = [:]
  var truncated = false
  var nextIndex = 0

  func walk(_ el: AXUIElement, depth: Int) {
    if nextIndex >= HelperState.maxNodes { truncated = true; return }
    if depth > HelperState.maxDepth { return }
    let idx = nextIndex
    nextIndex += 1
    elMap[idx] = el

    let rawRole = axString(el, kAXRoleAttribute) ?? "AXUnknown"
    let shortRole = rawRole.hasPrefix("AX") ? String(rawRole.dropFirst(2)) : rawRole
    let title = axString(el, kAXTitleAttribute) ?? ""
    let desc = axString(el, kAXDescriptionAttribute) ?? ""
    let labelText = !title.isEmpty ? title : (!desc.isEmpty ? desc : (axString(el, kAXPlaceholderValueAttribute) ?? ""))
    let secure = isSecureElement(el)
    let cleanLabel = sanitizeText(labelText)
    let cleanVal = secure ? "[REDACTED]" : sanitizeText(axString(el, kAXValueAttribute) ?? "")

    var parts = ["\(String(repeating: "\t", count: depth))\(idx) \(shortRole)"]
    if !cleanLabel.isEmpty { parts.append(quote(cleanLabel)) }
    if !cleanVal.isEmpty && cleanVal != cleanLabel { parts.append("value=\(quote(cleanVal))") }
    if axBool(el, kAXEnabledAttribute) == false { parts.append("[disabled]") }
    if axBool(el, kAXFocusedAttribute) == true && depth > 0 { parts.append("[focused]") }
    lines.append(parts.joined(separator: " "))

    if let children = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
      for child in children {
        if nextIndex >= HelperState.maxNodes { truncated = true; break }
        walk(child, depth: depth + 1)
      }
    }
  }

  walk(rootEl, depth: 0)
  if params["elementIndex"] == nil { state.storeElements(windowKey: windowKey, map: elMap) }

  let snapId = state.nextSnapshotId()
  var result: [String: Any] = [
    "id": snapId, "app": appInfoDict(app), "window": win.info,
    "treeText": lines.joined(separator: "\n"), "elementCount": nextIndex,
  ]
  if truncated { result["truncated"] = true }
  if (params["noScreenshot"] as? Bool) != true && (params["textOnly"] as? Bool) != true {
    result["screenshot"] = captureWindowScreenshot(cgWindowId: win.cgWindowId, captureId: snapId, params: params)
  }
  return result
}

// MARK: - Foreground CGEvent Input & Actuation

private let keyCodeMap: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
  "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36,
  "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
  "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51, "esc": 53, "escape": 53,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
  "f9": 101, "f10": 109, "f11": 103, "f12": 111, "home": 115, "pageup": 116, "del": 117,
  "delete": 117, "end": 119, "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126,
]

private func ensureForeground(_ app: NSRunningApplication, win: ResolvedWindow, restoreWindow: Bool) throws {
  let isMinimized = axBool(win.axWindow, kAXMinimizedAttribute) == true
  if app.isActive && !isMinimized { return }
  guard restoreWindow else {
    throw HelperError("background_unavailable", "Target application \"\(app.localizedName ?? "app")\" is not focused for synthetic input.",
                      hint: "Pass --restore-window to bring the target window forward for synthetic pointer/keyboard input.")
  }
  if isMinimized {
    _ = AXUIElementSetAttributeValue(win.axWindow, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    usleep(40_000)
  }
  if #available(macOS 14.0, *) { app.activate() } else { app.activate(options: [.activateIgnoringOtherApps]) }
  _ = AXUIElementPerformAction(win.axWindow, kAXRaiseAction as CFString)
  usleep(60_000)
}

private func postMouseClick(at pt: CGPoint, button: String, clicks: Int) throws {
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
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
  }
  if let prev = saved {
    usleep(20_000)
    CGWarpMouseCursorPosition(prev)
  }
}

private func postScroll(at pt: CGPoint?, direction: String, amount: Int) throws {
  let saved = CGEvent(source: nil)?.location
  if let target = pt {
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: target, mouseButton: .left)?.post(tap: .cghidEventTap)
  }
  let delta = Int32(max(1, amount) * 40)
  let (dy, dx): (Int32, Int32) = direction == "up" ? (delta, 0) : direction == "left" ? (0, delta) : direction == "right" ? (0, -delta) : (-delta, 0)
  guard let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else {
    throw HelperError("accessibility_error", "Failed to construct CGEvent scroll event.")
  }
  ev.post(tap: .cghidEventTap)
  if pt != nil, let prev = saved {
    usleep(20_000)
    CGWarpMouseCursorPosition(prev)
  }
}

private func postUnicodeText(_ text: String) throws {
  let units = Array(text.utf16)
  var offset = 0
  while offset < units.count {
    let slice = Array(units[offset..<min(offset + 20, units.count)])
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
    else { throw HelperError("accessibility_error", "Failed to construct CGEvent keyboard input.") }
    slice.withUnsafeBufferPointer { buf in
      down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
      up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
    }
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    offset += slice.count
  }
}

private func postKeyCombo(_ combo: String) throws {
  let parts = stripControlAndFormat(combo).split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
  guard let keyToken = parts.last, !keyToken.isEmpty else { throw HelperError("invalid_argument", "Invalid key combo \"\(combo)\".") }
  var flags: CGEventFlags = []
  for mod in parts.dropLast() {
    switch mod {
    case "cmd", "command", "meta", "super", "win", "cmdorctrl": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "opt", "option", "alt": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    default: throw HelperError("invalid_argument", "Unknown modifier \"\(mod)\" in \"\(combo)\".")
    }
  }
  guard let vk = keyCodeMap[keyToken] else { throw HelperError("invalid_argument", "Unsupported key \"\(keyToken)\" in \"\(combo)\".") }
  guard let down = CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: false)
  else { throw HelperError("accessibility_error", "Failed to construct CGEvent key event.") }
  down.flags = flags
  up.flags = flags
  down.post(tap: .cghidEventTap)
  up.post(tap: .cghidEventTap)
}

private func performAction(kind: String, params: [String: Any], state: HelperState) throws -> [String: Any] {
  guard let appName = params["app"] as? String else { throw HelperError("invalid_argument", "\"app\" is required.") }
  let app = try resolveRunningApp(appName)
  let win = try selectWindow(app, params: params)
  let windowKey = "\(app.processIdentifier):\(win.id)"
  let restoreWindow = (params["restoreWindow"] as? Bool) == true

  var delivery = "background"
  var route = "ax"
  var effect = "confirmed"
  var evidence: String?
  var committed: String?
  var verified: Bool?

  func lookupElement(_ idx: Int) throws -> AXUIElement {
    guard let el = state.element(windowKey: windowKey, index: idx) else {
      throw HelperError("element_not_found", "Element index \(idx) not found in window cache.", hint: "Re-observe the window first.")
    }
    if axBool(el, kAXEnabledAttribute) == false { throw HelperError("element_not_enabled", "Element \(idx) is disabled.") }
    return el
  }

  switch kind {
  case "click":
    let button = (params["button"] as? String) ?? "left"
    let clicks = (params["clicks"] as? NSNumber)?.intValue ?? 1
    if let idx = (params["elementIndex"] as? NSNumber)?.intValue {
      let el = try lookupElement(idx)
      if button == "left" && clicks == 1 {
        let role = axString(el, kAXRoleAttribute) ?? ""
        let isToggle = role == "AXCheckBox" || role == "AXSwitch" || role == "AXRadioButton"
        let beforeVal = isToggle ? (axString(el, kAXValueAttribute) ?? "") : ""
        if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
          route = "ax_press"
          if isToggle {
            let afterVal = axString(el, kAXValueAttribute) ?? ""
            effect = beforeVal != afterVal ? "confirmed" : "suspected_noop"
            evidence = "value: \(beforeVal) -> \(afterVal)"
            verified = beforeVal != afterVal
          } else { verified = true }
          break
        }
      }
      guard let rect = axBounds(el) else {
        throw HelperError("element_not_clickable", "Element \(idx) does not support AXPress and has no screen bounds.")
      }
      try ensureForeground(app, win: win, restoreWindow: restoreWindow)
      try postMouseClick(at: CGPoint(x: rect.midX, y: rect.midY), button: button, clicks: clicks)
      delivery = "foreground"; route = "cgevent"; effect = "unverifiable"
    } else if let x = (params["x"] as? NSNumber)?.doubleValue, let y = (params["y"] as? NSNumber)?.doubleValue {
      try ensureForeground(app, win: win, restoreWindow: restoreWindow)
      try postMouseClick(at: CGPoint(x: x, y: y), button: button, clicks: clicks)
      delivery = "foreground"; route = "cgevent"; effect = "unverifiable"
    } else {
      throw HelperError("invalid_argument", "click requires elementIndex or x/y coordinates.")
    }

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
    route = "ax_set_value"
    if isSecureElement(el) {
      committed = "unproven"; effect = "unverifiable"
    } else {
      let matched = (axString(el, kAXValueAttribute) ?? "") == value
      committed = matched ? "committed" : "not_committed"
      effect = matched ? "confirmed" : "suspected_noop"
      verified = matched
      evidence = matched ? "ax_value readback matched" : "ax_value readback differed"
    }

  case "typeText":
    guard let text = params["text"] as? String else { throw HelperError("invalid_argument", "typeText requires text.") }
    if let idx = (params["elementIndex"] as? NSNumber)?.intValue {
      let el = try lookupElement(idx)
      var settable: DarwinBoolean = false
      if AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue {
        let current = isSecureElement(el) ? "" : (axString(el, kAXValueAttribute) ?? "")
        var nextValue = current + text
        if let rangeRaw = axAttr(el, kAXSelectedTextRangeAttribute), CFGetTypeID(rangeRaw) == AXValueGetTypeID() {
          var cfRange = CFRange(location: 0, length: 0)
          if AXValueGetValue(rangeRaw as! AXValue, .cfRange, &cfRange), cfRange.location >= 0, cfRange.location <= current.utf16.count {
            let ns = current as NSString
            nextValue = ns.replacingCharacters(in: NSRange(location: cfRange.location, length: max(0, min(cfRange.length, ns.length - cfRange.location))), with: text)
          }
        }
        if AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, nextValue as CFString) == .success {
          route = "ax_type_text"
          if isSecureElement(el) { committed = "unproven"; effect = "unverifiable" } else {
            let matched = (axString(el, kAXValueAttribute) ?? "") == nextValue
            committed = matched ? "committed" : "not_committed"
            effect = matched ? "confirmed" : "suspected_noop"
            verified = matched
          }
          break
        }
      }
      try ensureForeground(app, win: win, restoreWindow: restoreWindow)
      if let rect = axBounds(el) { try postMouseClick(at: CGPoint(x: rect.midX, y: rect.midY), button: "left", clicks: 1) }
      try postUnicodeText(text)
      delivery = "foreground"; route = "cgevent"; effect = "unverifiable"; committed = "unproven"
    } else {
      try ensureForeground(app, win: win, restoreWindow: restoreWindow)
      try postUnicodeText(text)
      delivery = "foreground"; route = "cgevent"; effect = "unverifiable"; committed = "unproven"
    }

  case "pressKey", "hotkey":
    guard let key = params["key"] as? String else { throw HelperError("invalid_argument", "\(kind) requires key.") }
    try ensureForeground(app, win: win, restoreWindow: restoreWindow)
    try postKeyCombo(key)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"

  case "scroll":
    let direction = (params["direction"] as? String) ?? "down"
    let amount = (params["amount"] as? NSNumber)?.intValue ?? 3
    try ensureForeground(app, win: win, restoreWindow: restoreWindow)
    let pt: CGPoint? = {
      if let x = (params["x"] as? NSNumber)?.doubleValue, let y = (params["y"] as? NSNumber)?.doubleValue { return CGPoint(x: x, y: y) }
      if let idx = (params["elementIndex"] as? NSNumber)?.intValue, let r = try? axBounds(lookupElement(idx)) { return CGPoint(x: r.midX, y: r.midY) }
      return win.bounds.map { CGPoint(x: $0.midX, y: $0.midY) }
    }()
    try postScroll(at: pt, direction: direction, amount: amount)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"

  default:
    throw HelperError("action_not_supported", "Unsupported action kind \"\(kind)\".")
  }

  usleep(30_000)
  let snapshot = try observeWindow(app: app, win: win, params: params, state: state)
  var res: [String: Any] = ["action": kind, "effect": effect, "delivery": delivery, "route": route, "snapshot": snapshot]
  if let evidence { res["evidence"] = evidence }
  if let committed { res["committed"] = committed }
  if let verified { res["verified"] = verified }
  return res
}

// MARK: - Launch & NDJSON Server Loop

private func launchApp(_ params: [String: Any]) throws -> [String: Any] {
  guard let appName = params["app"] as? String, !appName.trimmingCharacters(in: .whitespaces).isEmpty else {
    throw HelperError("invalid_argument", "\"app\" is required.")
  }
  try assertAppAllowed(name: appName, bundleId: appName)
  var appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: appName)
    ?? NSWorkspace.shared.runningApplications.first(where: { $0.localizedName?.lowercased() == appName.lowercased() })?.bundleURL
  if appURL == nil {
    let candidate = appName.hasSuffix(".app") ? appName : "\(appName).app"
    for dir in ["/Applications", "/System/Applications", NSHomeDirectory() + "/Applications"] {
      let full = (dir as NSString).appendingPathComponent(candidate)
      if FileManager.default.fileExists(atPath: full) { appURL = URL(fileURLWithPath: full); break }
    }
  }
  guard let targetURL = appURL else { throw HelperError("app_not_found", "Could not locate application \"\(appName)\".") }

  let cfg = NSWorkspace.OpenConfiguration()
  cfg.activates = (params["activate"] as? Bool) ?? false
  var launched: NSRunningApplication?
  var openErr: Error?
  let sema = DispatchSemaphore(value: 0)
  NSWorkspace.shared.openApplication(at: targetURL, configuration: cfg) { app, err in
    launched = app; openErr = err; sema.signal()
  }
  if sema.wait(timeout: .now() + 15.0) == .timedOut { throw HelperError("action_timeout", "Timed out launching \"\(appName)\".") }
  if let err = openErr { throw HelperError("app_not_found", "Failed to launch \"\(appName)\": \(err.localizedDescription)") }
  guard let resultApp = launched else { throw HelperError("app_not_found", "Application \"\(appName)\" did not return a handle.") }
  try assertAppAllowed(name: resultApp.localizedName, bundleId: resultApp.bundleIdentifier)
  return appInfoDict(resultApp)
}

private func handleMethod(_ method: String, params: [String: Any], state: HelperState) throws -> Any {
  switch method {
  case "permissions":
    let ax = AXIsProcessTrusted()
    let sc = CGPreflightScreenCaptureAccess()
    var axItem: [String: Any] = ["id": "accessibility", "granted": ax, "status": ax ? "granted" : "denied"]
    if !ax { axItem["hint"] = "Grant Accessibility permission in System Settings -> Privacy & Security -> Accessibility." }
    var scItem: [String: Any] = ["id": "screenshots", "granted": sc, "status": sc ? "granted" : "denied"]
    if !sc { scItem["hint"] = "Grant Screen Recording permission in System Settings -> Privacy & Security -> Screen & System Audio Recording." }
    return [axItem, scItem]

  case "listApps":
    let visiblePids = Set(queryCGWindows(onScreenOnly: true).map { $0.pid })
    return NSWorkspace.shared.runningApplications
      .filter { !$0.isTerminated && ($0.activationPolicy == .regular || ($0.activationPolicy == .accessory && visiblePids.contains($0.processIdentifier))) }
      .map(appInfoDict)

  case "launchApp": return try launchApp(params)
  case "listWindows":
    guard let appName = params["app"] as? String else { throw HelperError("invalid_argument", "\"app\" is required.") }
    return try enumerateWindows(for: try resolveRunningApp(appName)).map { $0.info }
  case "observe", "getAppState":
    guard let appName = params["app"] as? String else { throw HelperError("invalid_argument", "\"app\" is required.") }
    let app = try resolveRunningApp(appName)
    return try observeWindow(app: app, win: try selectWindow(app, params: params), params: params, state: state)
  case "action":
    guard let kind = params["kind"] as? String else { throw HelperError("invalid_argument", "\"kind\" is required.") }
    return try performAction(kind: kind, params: (params["params"] as? [String: Any]) ?? [:], state: state)
  default:
    throw HelperError("invalid_argument", "Unknown helper method \"\(method)\".")
  }
}

private func writeJSONLine(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
     let str = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write(Data((str + "\n").utf8))
    fflush(stdout)
  }
}

private let state = HelperState()
while let line = readLine(strippingNewline: true) {
  let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
  if trimmed.isEmpty { continue }
  autoreleasepool {
    do {
      guard let data = trimmed.data(using: .utf8),
            let req = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let method = (req["op"] as? String) ?? (req["method"] as? String) else {
        throw HelperError("invalid_argument", "Request must be a JSON object with an \"op\" string.")
      }
      var params = (req["params"] as? [String: Any]) ?? [:]
      if method == "action", let kind = req["kind"] as? String {
        params = ["kind": kind, "params": params]
      }
      let result = try handleMethod(method, params: params, state: state)
      writeJSONLine(["ok": true, "result": result])
    } catch let err as HelperError {
      var errObj: [String: Any] = ["ok": false, "code": err.code, "error": err.message]
      if let hint = err.hint { errObj["hint"] = hint }
      if let details = err.details { errObj["details"] = details }
      writeJSONLine(errObj)
    } catch {
      writeJSONLine(["ok": false, "code": "accessibility_error", "error": error.localizedDescription])
    }
  }
}
