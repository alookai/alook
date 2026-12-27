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

func assertAppAllowed(name: String?, bundleId: String? = nil) throws {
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

func assertNoActiveSecurityPrompt() throws {
  if let front = NSWorkspace.shared.frontmostApplication, matchesTokens([front.localizedName, front.bundleIdentifier], securityPromptTokens) {
    throw HelperError("security_prompt_blocked", "Synthetic input blocked while OS security prompt \"\(front.localizedName ?? "SecurityPrompt")\" is frontmost.",
                      hint: "Security and permission dialogs require direct user interaction.")
  }
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return }
  for item in list {
    let owner = item[kCGWindowOwnerName as String] as? String
    let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
    let bundleId = pid.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier }
    if matchesTokens([owner, bundleId], securityPromptTokens) {
      var rect = CGRect.zero
      if let b = item[kCGWindowBounds as String] as? NSDictionary { CGRectMakeWithDictionaryRepresentation(b, &rect) }
      if rect.width > 1 && rect.height > 1 {
        throw HelperError("security_prompt_blocked", "Synthetic input blocked while OS security dialog \"\(owner ?? bundleId ?? "SecurityPrompt")\" is visible.",
                          hint: "Security and permission dialogs require direct user interaction.")
      }
    }
  }
}

func axAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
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
func axBool(_ el: AXUIElement, _ attr: String) -> Bool? { asBool(axAttr(el, attr)) }

private let nodeBatchAttrNames: [String] = [
  kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
  kAXPlaceholderValueAttribute, kAXValueAttribute, kAXEnabledAttribute,
  kAXFocusedAttribute, kAXChildrenAttribute, kAXIdentifierAttribute,
]

private let passthroughContainerRoles: Set<String> = [
  "AXGroup", "AXGenericElement", "AXUnknown", "AXScrollArea",
  "AXSplitGroup", "AXLayoutArea", "AXList", "AXSection",
]
private let interactiveAxActions: Set<String> = [
  kAXPressAction, kAXConfirmAction, kAXIncrementAction, kAXDecrementAction,
]

private func hasInteractiveAction(_ el: AXUIElement) -> Bool {
  !supportedAxActions(el).isDisjoint(with: interactiveAxActions)
}

private func axCopyBatch(_ el: AXUIElement) -> [AnyObject?] {
  var values: CFArray?
  guard AXUIElementCopyMultipleAttributeValues(el, nodeBatchAttrNames as CFArray, [], &values) == .success,
        let arr = values as? [AnyObject] else { return Array(repeating: nil, count: 10) }
  return arr.map { CFGetTypeID($0) == AXValueGetTypeID() && AXValueGetType($0 as! AXValue) == .axError ? nil : $0 }
}

func axBounds(_ el: AXUIElement) -> CGRect? {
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
struct ResolvedWindow { let axWindow: AXUIElement; let cgWindowId: CGWindowID?; let info: [String: Any]; let id: String; let bounds: CGRect? }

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

func appInfoDict(_ app: NSRunningApplication) -> [String: Any] {
  let pid = Int(app.processIdentifier)
  var dict: [String: Any] = [
    "id": app.bundleIdentifier ?? "pid-\(pid)", "name": app.localizedName ?? app.bundleIdentifier ?? "pid-\(pid)",
    "pid": pid, "active": app.isActive, "accessory": app.activationPolicy == .accessory,
  ]
  if let bundleId = app.bundleIdentifier { dict["bundleId"] = bundleId }
  return dict
}

func freshRunningApps() -> [NSRunningApplication] {
  var ordered: [NSRunningApplication] = []
  var seenPids = Set<pid_t>()
  for app in NSWorkspace.shared.runningApplications where !app.isTerminated {
    if seenPids.insert(app.processIdentifier).inserted { ordered.append(app) }
  }
  if let list = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
    for item in list {
      if let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
         !seenPids.contains(pid),
         let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated {
        seenPids.insert(pid)
        ordered.append(app)
      }
    }
  }
  return ordered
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

func selectWindow(_ app: NSRunningApplication, params: [String: Any]) throws -> ResolvedWindow {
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

final class SingleFrameReceiver: NSObject, SCStreamOutput {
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

func makeScreenshotError(format: String, message: String, hint: String? = nil, code: String? = nil) -> [String: Any] {
  var obj: [String: Any] = ["path": "", "format": format, "error": message]
  if let code { obj["code"] = code }
  if let hint { obj["hint"] = hint }
  return obj
}

func checkWindowCaptureOwner(name: String?, bundleId: String?, format: String) -> [String: Any]? {
  do {
    try assertAppAllowed(name: name, bundleId: bundleId)
    return nil
  } catch let err as HelperError {
    return makeScreenshotError(format: format, message: err.message, hint: err.hint, code: err.code)
  } catch {
    return makeScreenshotError(format: format, message: error.localizedDescription)
  }
}

private func captureWindowScreenshot(
  cgWindowId: CGWindowID?, captureId: String, params: [String: Any], boxes: [AnnotatedBox] = [], windowBounds: CGRect? = nil
) -> [String: Any] {
  let format = ((params["screenshotFormat"] as? String)?.lowercased() == "jpeg") ? "jpeg" : "png"
  let shotError: (String, String?) -> [String: Any] = { msg, hint in
    makeScreenshotError(format: format, message: msg, hint: hint)
  }
  guard CGPreflightScreenCaptureAccess() else {
    return shotError("Screen Recording permission not granted.", "Grant Screen Recording permission in System Settings -> Privacy & Security -> Screen & System Audio Recording.")
  }
  guard let wid = cgWindowId else { return shotError("Window does not have a capturable CoreGraphics window ID.", nil) }

  let lock = NSLock()
  var scWindow: SCWindow?
  var contentErr: Error?
  let contentSema = DispatchSemaphore(value: 0)
  SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, err in
    lock.lock(); contentErr = err; scWindow = content?.windows.first { $0.windowID == wid }; lock.unlock()
    contentSema.signal()
  }
  if contentSema.wait(timeout: .now() + 6.0) == .timedOut { return shotError("Timed out enumerating ScreenCaptureKit windows.", nil) }
  lock.lock(); let resolvedWin = scWindow; let resolvedContentErr = contentErr; lock.unlock()
  if let err = resolvedContentErr { return shotError(err.localizedDescription, nil) }
  guard let targetWin = resolvedWin, targetWin.frame.width > 1, targetWin.frame.height > 1 else {
    return shotError("Target window is minimized or unavailable to ScreenCaptureKit.", nil)
  }
  if let ownerApp = targetWin.owningApplication,
     let blocked = checkWindowCaptureOwner(name: ownerApp.applicationName, bundleId: ownerApp.bundleIdentifier, format: format) {
    return blocked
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
  if #available(macOS 14.0, *) { config.ignoreShadowsSingleWindow = true }
  let (captured, capErr) = captureWithScreenCaptureKit(filter: filter, config: config)
  if let capErr { return shotError(capErr, nil) }
  guard var cgImage = captured else { return shotError("Failed to capture window image.", nil) }

  let wantsAnnotate = (params["annotate"] as? Bool) == true
  var didAnnotate: Bool? = nil
  if wantsAnnotate, let wb = windowBounds ?? Optional(targetWin.frame), let drawn = drawSomAnnotations(on: cgImage, boxes: boxes, windowBounds: wb) {
    cgImage = drawn
    didAnnotate = true
  } else if wantsAnnotate {
    didAnnotate = false
  }
  return writeScreenshotImage(cgImage, captureId: captureId, format: format, scale: Double(outW) / Double(targetWin.frame.width), annotated: didAnnotate)
}

final class HelperState {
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

func observeWindow(
  app: NSRunningApplication, win: ResolvedWindow, params: [String: Any], subtreeIndex: Int?, state: HelperState, failOnShotPolicy: Bool = true
) throws -> [String: Any] {
  if isScreenLocked() {
    throw HelperError("window_not_focused", "macOS screen is currently locked; windows cannot be inspected or controlled while locked.",
                      hint: "Unlock the macOS display and retry.")
  }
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
  let wantsShot = (params["noScreenshot"] as? Bool) != true && (params["textOnly"] as? Bool) != true
  let collectBoxes = wantsShot && (params["annotate"] as? Bool) == true
  var lines: [String] = []; var elMap: [Int: AXUIElement] = [:]; var boxes: [AnnotatedBox] = []; var truncated = false; var nextIndex = 0

  func walkChildren(_ children: [AXUIElement]?, depth: Int, traversalDepth: Int, ancestors: [AXUIElement]) {
    guard let children else { return }
    for child in children {
      if nextIndex >= nodeLimit || ProcessInfo.processInfo.systemUptime >= deadline { truncated = true; break }
      walk(child, depth: depth, traversalDepth: traversalDepth, ancestors: ancestors)
    }
  }
  func walk(_ el: AXUIElement, depth: Int, traversalDepth: Int, ancestors: [AXUIElement]) {
    if nextIndex >= nodeLimit || ProcessInfo.processInfo.systemUptime >= deadline { truncated = true; return }
    if traversalDepth > HelperState.maxDepth || ancestors.contains(where: { CFEqual($0, el) }) { return }
    let nextAncestors = ancestors + [el]
    let b = axCopyBatch(el)
    let rawRole = asString(b[0]) ?? "AXUnknown"; let subrole = asString(b[1]) ?? ""
    let shortRole = rawRole.hasPrefix("AX") ? String(rawRole.dropFirst(2)) : rawRole
    let title = asString(b[2]) ?? ""; let desc = asString(b[3]) ?? ""; let placeholder = asString(b[4]) ?? ""
    let cleanLabel = sanitizeText(!title.isEmpty ? title : (!desc.isEmpty ? desc : placeholder))
    let cleanVal = isSecureRole(rawRole, subrole) ? "[REDACTED]" : sanitizeText(asString(b[5]) ?? "")
    let cleanId = sanitizeText(asString(b[9]) ?? ""); let focused = asBool(b[7]) == true
    let children = b[8] as? [AXUIElement]
    if traversalDepth > 0 && passthroughContainerRoles.contains(rawRole)
      && cleanLabel.isEmpty && cleanVal.isEmpty && cleanId.isEmpty && !focused && !hasInteractiveAction(el) {
      walkChildren(children, depth: depth, traversalDepth: traversalDepth + 1, ancestors: nextAncestors)
      return
    }
    let idx = nextIndex; nextIndex += 1; elMap[idx] = el
    if collectBoxes && boxes.count < 80 && depth > 0 && (somInteractiveRoles.contains(rawRole) || hasInteractiveAction(el)) {
      if let r = axBounds(el), r.width > 1, r.height > 1 { boxes.append(AnnotatedBox(index: idx, rect: r)) }
    }
    var parts = ["\(String(repeating: "\t", count: depth))\(idx) \(shortRole)"]
    if !cleanLabel.isEmpty { parts.append(quote(cleanLabel)) }
    if !cleanVal.isEmpty && cleanVal != cleanLabel { parts.append("value=\(quote(cleanVal))") }
    if asBool(b[6]) == false { parts.append("[disabled]") }
    if focused && depth > 0 { parts.append("[focused]") }
    lines.append(parts.joined(separator: " "))
    walkChildren(children, depth: depth + 1, traversalDepth: traversalDepth + 1, ancestors: nextAncestors)
  }

  walk(rootEl, depth: 0, traversalDepth: 0, ancestors: [])
  if subtreeIndex == nil { state.storeElements(windowKey: windowKey, map: elMap) }
  let snapId = state.nextSnapshotId()
  var result: [String: Any] = ["id": snapId, "app": appInfoDict(app), "window": win.info, "treeText": lines.joined(separator: "\n"), "elementCount": nextIndex]
  if truncated { result["truncated"] = true }
  if wantsShot {
    let shot = captureWindowScreenshot(cgWindowId: win.cgWindowId, captureId: snapId, params: params, boxes: boxes, windowBounds: win.bounds)
    if failOnShotPolicy, let code = shot["code"] as? String, (code == "app_blocked" || code == "security_prompt_blocked") {
      throw HelperError(code, (shot["error"] as? String) ?? "Blocked screenshot capture.", hint: shot["hint"] as? String)
    }
    result["screenshot"] = shot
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

func axSetBool(_ el: AXUIElement, _ attr: String, _ val: Bool) -> Bool {
  AXUIElementSetAttributeValue(el, attr as CFString, val ? kCFBooleanTrue : kCFBooleanFalse) == .success
}
func pressAxButton(_ win: AXUIElement, _ attr: String) -> Bool {
  guard let raw = axAttr(win, attr), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return false }
  return AXUIElementPerformAction(raw as! AXUIElement, kAXPressAction as CFString) == .success
}
func activateApp(_ app: NSRunningApplication) {
  _ = axSetBool(AXUIElementCreateApplication(app.processIdentifier), kAXFrontmostAttribute, true)
  if #available(macOS 14.0, *) { app.activate() } else { app.activate(options: [.activateIgnoringOtherApps]) }
}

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
  if axBool(win.axWindow, kAXMinimizedAttribute) == true { _ = axSetBool(win.axWindow, kAXMinimizedAttribute, false) }
  activateApp(app)
  _ = axSetBool(win.axWindow, kAXMainAttribute, true)
  _ = AXUIElementPerformAction(win.axWindow, kAXRaiseAction as CFString)

  let deadline = ProcessInfo.processInfo.systemUptime + 0.45
  while ProcessInfo.processInfo.systemUptime < deadline {
    if isTargetWindowFocused(app, win: win) { try assertNoActiveSecurityPrompt(); return }
    usleep(20_000)
  }
  try assertNoActiveSecurityPrompt()
  guard isTargetWindowFocused(app, win: win) else {
    let lockHint = isScreenLocked()
      ? "macOS screen is currently locked; unlock the display to allow window and UI actions."
      : "Ensure the window is not blocked by another modal dialog."
    throw HelperError("window_not_focused", "Failed to focus target window in \"\(app.localizedName ?? "app")\".", hint: lockHint)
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

private let axActionNameMap: [String: String] = [
  "press": kAXPressAction,
  "showMenu": kAXShowMenuAction,
  "confirm": kAXConfirmAction,
  "increment": kAXIncrementAction,
  "decrement": kAXDecrementAction,
  "pick": kAXPickAction,
  "cancel": kAXCancelAction,
  "scrollToVisible": "AXScrollToVisible",
]

private func supportedAxActions(_ el: AXUIElement) -> Set<String> {
  var names: CFArray?
  guard AXUIElementCopyActionNames(el, &names) == .success, let list = names as? [String] else { return [] }
  return Set(list)
}

private func tryScrollToVisible(_ el: AXUIElement) {
  let actions = supportedAxActions(el)
  if actions.contains("AXScrollToVisible") {
    _ = AXUIElementPerformAction(el, "AXScrollToVisible" as CFString)
  }
}

private func axBriefState(_ el: AXUIElement) -> String {
  let attrs = axCopyBatch(el)
  let role = asString(attrs[0]) ?? ""
  let lbl = asString(attrs[2]) ?? asString(attrs[3]) ?? ""
  let val = asString(attrs[5]) ?? ""
  let subCount = (attrs[8] as? [AXUIElement])?.count ?? 0
  return "\(role):\(lbl):\(val):\(asBool(attrs[6]) == false ? 0 : 1):\(subCount)"
}

private func windowQuickFingerprint(_ win: AXUIElement, actedEl: AXUIElement? = nil) -> String {
  var parts = [axString(win, kAXTitleAttribute) ?? ""]
  if let focusedRaw = axAttr(win, kAXFocusedUIElementAttribute), CFGetTypeID(focusedRaw) == AXUIElementGetTypeID() {
    parts.append("F:" + axBriefState(focusedRaw as! AXUIElement))
  }
  if let el = actedEl { parts.append("E:" + axBriefState(el)) }
  if let children = axAttr(win, kAXChildrenAttribute) as? [AXUIElement] {
    parts.append(String(children.count))
    for child in children.prefix(12) { parts.append(axBriefState(child)) }
  }
  return parts.joined(separator: "|")
}

private func waitForUiSettle(_ win: AXUIElement, actedEl: AXUIElement?, before: String, maxMs: Int, explicitMs: Bool) {
  guard maxMs > 0 else { return }
  let start = ProcessInfo.processInfo.systemUptime
  let deadline = start + Double(maxMs) / 1000.0
  let initialWindow = explicitMs ? deadline : min(deadline, start + 0.075)
  var lastFp = before
  var sawChange = false
  while ProcessInfo.processInfo.systemUptime < deadline {
    usleep(25_000)
    let cur = windowQuickFingerprint(win, actedEl: actedEl)
    if cur != before {
      if sawChange && cur == lastFp { return }
      sawChange = true
      lastFp = cur
    } else if !sawChange && ProcessInfo.processInfo.systemUptime >= initialWindow {
      return
    }
  }
}

private func performAction(kind: String, params: [String: Any], state: HelperState) throws -> [String: Any] {
  if isScreenLocked() {
    throw HelperError("window_not_focused", "macOS screen is currently locked; windows cannot be controlled while locked.",
                      hint: "Unlock the macOS display and retry.")
  }
  guard let appName = params["app"] as? String else { throw HelperError("invalid_argument", "\"app\" is required.") }
  let app = try resolveRunningApp(appName)
  let win = try selectWindow(app, params: params)
  let windowKey = "\(app.processIdentifier):\(win.id)"
  let restoreWindow = (params["restoreWindow"] as? Bool) == true
  let requestedSettleMs = (params["settleMs"] as? NSNumber)?.intValue
  let actedEl = (params["elementIndex"] as? NSNumber).flatMap { state.element(windowKey: windowKey, index: $0.intValue) }
  let needsSettle = kind != "hover" && kind != "drag" && kind != "windowAction" && requestedSettleMs != 0
  let beforeFingerprint = needsSettle ? windowQuickFingerprint(win.axWindow, actedEl: actedEl) : ""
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
    try assertPointerTargetAllowed(at: pt, app: app, win: win, label: "Click coordinate")
    try postMouseClick(at: pt, button: button, clicks: clicks)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"
    evidence = "cgevent:click(\(button)x\(clicks))"
  }
  func fgType(_ text: String, focusEl: AXUIElement? = nil) throws {
    try ensureForeground(app, win: win, restoreWindow: restoreWindow)
    if let el = focusEl, let rect = axBounds(el) {
      let focusPt = CGPoint(x: rect.midX, y: rect.midY)
      try assertPointerTargetAllowed(at: focusPt, app: app, win: win, label: "Element focus coordinate")
      try postMouseClick(at: focusPt, button: "left", clicks: 1)
    }
    try postUnicodeText(text)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"; committed = "unproven"
    evidence = "cgevent:typeText"
  }

  func withRestoredPointer(delayBeforeWarp: Bool, body: () throws -> [String: Any]) throws -> [String: Any] {
    let prevApp = NSWorkspace.shared.frontmostApplication
    let savedCursor = CGEvent(source: nil)?.location
    try ensureForeground(app, win: win, restoreWindow: restoreWindow)
    defer {
      if let prev = savedCursor {
        if delayBeforeWarp { usleep(20_000) }
        CGWarpMouseCursorPosition(prev)
      }
      if restoreWindow { restorePreviousApp(prevApp, target: app) }
    }
    return try body()
  }

  func resolvePoint(_ idxKey: String, _ xKey: String, _ yKey: String, label: String) throws -> CGPoint {
    if let idx = (params[idxKey] as? NSNumber)?.intValue {
      let el = try lookupElement(idx, requireEnabled: false)
      guard let r = axBounds(el) else { throw HelperError("element_not_clickable", "Element \(idx) has no screen bounds for \(label).") }
      return CGPoint(x: r.midX, y: r.midY)
    }
    if let x = (params[xKey] as? NSNumber)?.doubleValue, let y = (params[yKey] as? NSNumber)?.doubleValue { return CGPoint(x: x, y: y) }
    throw HelperError("invalid_argument", "\(label) requires elementIndex or x/y coordinates.")
  }

  switch kind {
  case "click":
    let button = (params["button"] as? String) ?? "left"; let clicks = (params["clicks"] as? NSNumber)?.intValue ?? 1
    let requestedAx = params["axAction"] as? String
    if let idx = (params["elementIndex"] as? NSNumber)?.intValue {
      let el = try lookupElement(idx, requireEnabled: requestedAx != "scrollToVisible")
      if requestedAx != "scrollToVisible" { tryScrollToVisible(el) }
      if let axKey = requestedAx {
        guard let cfAction = axActionNameMap[axKey] else {
          throw HelperError("invalid_argument", "Unsupported axAction \"\(axKey)\".")
        }
        guard AXUIElementPerformAction(el, cfAction as CFString) == .success else {
          throw HelperError("action_not_supported", "Element \(idx) does not support official AX action \"\(cfAction)\".")
        }
        evidence = "ax:\(cfAction)"; verified = true
        break
      }
      if button == "right" && clicks == 1 {
        if AXUIElementPerformAction(el, kAXShowMenuAction as CFString) == .success {
          evidence = "ax:AXShowMenu"; verified = true
          break
        }
      }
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
    tryScrollToVisible(el)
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
      tryScrollToVisible(el)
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
      pt = (axBounds(win.axWindow) ?? win.bounds).map { CGPoint(x: $0.midX, y: $0.midY) }
    }
    guard let scrollPt = pt else {
      throw HelperError("window_not_focused", "Target window has no valid on-screen bounds for scroll.")
    }
    try assertPointerTargetAllowed(at: scrollPt, app: app, win: win, label: "Scroll coordinate")
    try postScroll(at: scrollPt, direction: (params["direction"] as? String) ?? "down", amount: (params["amount"] as? NSNumber)?.intValue ?? 3)
    delivery = "foreground"; route = "cgevent"; effect = "unverifiable"

  case "hover":
    let pt = try resolvePoint("elementIndex", "x", "y", label: "hover")
    return try withRestoredPointer(delayBeforeWarp: false) {
      try assertPointerTargetAllowed(at: pt, app: app, win: win, label: "Hover coordinate")
      CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
      let waitMs = min(max(0, (params["waitMs"] as? NSNumber)?.intValue ?? 100), 3000)
      if waitMs > 0 { usleep(UInt32(waitMs) * 1000) }
      let snap = try observeWindow(app: app, win: win, params: params, subtreeIndex: nil, state: state, failOnShotPolicy: false)
      return ["action": kind, "effect": "unverifiable", "delivery": "foreground", "route": "cgevent", "evidence": "cgevent:hover(\(Int(pt.x)),\(Int(pt.y)))", "snapshot": snap]
    }

  case "drag":
    let fromPt = try resolvePoint("fromElementIndex", "fromX", "fromY", label: "drag")
    let toPt = try resolvePoint("toElementIndex", "toX", "toY", label: "drag")
    let button = (params["button"] as? String) == "right" ? "right" : "left"
    let steps = min(max(2, (params["steps"] as? NSNumber)?.intValue ?? 10), 30)
    let durationMs = min(max(50, (params["durationMs"] as? NSNumber)?.intValue ?? 250), 3000)
    return try withRestoredPointer(delayBeforeWarp: true) {
      try assertPointerTargetAllowed(at: fromPt, app: app, win: win, label: "Drag start coordinate")
      try assertPointerTargetAllowed(at: toPt, app: app, win: win, label: "Drag end coordinate")
      try postDrag(from: fromPt, to: toPt, button: button, steps: steps, durationMs: durationMs)
      let dragSettle = min(max(0, requestedSettleMs ?? 30), 1000)
      if dragSettle > 0 { usleep(UInt32(dragSettle) * 1000) }
      let snap = try observeWindow(app: app, win: win, params: params, subtreeIndex: nil, state: state, failOnShotPolicy: false)
      return ["action": kind, "effect": "unverifiable", "delivery": "foreground", "route": "cgevent", "evidence": "cgevent:drag(\(button),\(steps)steps)", "snapshot": snap]
    }

  case "windowAction":
    return try performWindowAction(app: app, win: win, params: params, state: state)

  default: throw HelperError("action_not_supported", "Unsupported action kind \"\(kind)\".")
  }

  let skipConfirmedAxWrite = requestedSettleMs == nil
    && delivery == "background" && verified == true && (kind == "setValue" || kind == "typeText")
  let defaultSettleMs = delivery == "foreground" ? 320 : 240
  let settleMs = skipConfirmedAxWrite ? 0 : min(max(0, requestedSettleMs ?? defaultSettleMs), 1000)
  waitForUiSettle(win.axWindow, actedEl: actedEl, before: beforeFingerprint, maxMs: settleMs, explicitMs: requestedSettleMs != nil)
  let snapshot = try observeWindow(app: app, win: win, params: params, subtreeIndex: nil, state: state, failOnShotPolicy: false)
  var res: [String: Any] = ["action": kind, "effect": effect, "delivery": delivery, "route": route, "snapshot": snapshot]
  if let evidence { res["evidence"] = evidence }; if let committed { res["committed"] = committed }; if let verified { res["verified"] = verified }
  return res
}

private func parsePermissionPrompt(_ params: [String: Any]) throws -> String? {
  guard let raw = params["prompt"], !(raw is NSNull) else { return nil }
  guard let str = raw as? String, str == "accessibility" || str == "screen_recording" else {
    throw HelperError("invalid_argument", "\"prompt\" must be \"accessibility\" or \"screen_recording\".")
  }
  return str
}

private func handleOp(_ op: String, params: [String: Any], state: HelperState) throws -> Any {
  switch op {
  case "permissions":
    let prompt = try parsePermissionPrompt(params)
    let ax: Bool
    if prompt == "accessibility" {
      let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
      ax = AXIsProcessTrustedWithOptions(opts)
    } else {
      ax = AXIsProcessTrusted()
    }
    let sc = (prompt == "screen_recording")
      ? CGRequestScreenCaptureAccess()
      : CGPreflightScreenCaptureAccess()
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
  case "readClipboard": return try readClipboard(params)
  case "writeClipboard": return try writeClipboard(params)
  case "captureDisplay": return try captureDisplay(params, state: state)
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

func processRequestLine(_ trimmed: String, state: HelperState) -> [String: Any] {
  do {
    guard let data = trimmed.data(using: .utf8),
          let req = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let op = req["op"] as? String else {
      throw HelperError("invalid_argument", "Request must be a JSON object with an \"op\" string.")
    }
    var params = (req["params"] as? [String: Any]) ?? [:]
    if op == "action", let kind = req["kind"] as? String { params = ["kind": kind, "params": params] }
    return ["ok": true, "result": try handleOp(op, params: params, state: state)]
  } catch let err as HelperError {
    var errObj: [String: Any] = ["ok": false, "code": err.code, "error": err.message]
    if let hint = err.hint { errObj["hint"] = hint }
    return errObj
  } catch {
    return ["ok": false, "code": "accessibility_error", "error": error.localizedDescription]
  }
}

private func parseArgValue(_ flag: String) -> String? {
  let args = ProcessInfo.processInfo.arguments
  guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
  return args[idx + 1]
}

signal(SIGPIPE, SIG_IGN)
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.5)

if let socketPath = parseArgValue("--socket"), let tokenFile = parseArgValue("--token-file") {
  let idleMs = parseArgValue("--idle-timeout-ms").flatMap(Int.init) ?? 120_000
  DispatchQueue.global(qos: .userInitiated).async {
    runUdsServer(socketPath: socketPath, tokenFile: tokenFile, idleTimeoutMs: idleMs)
  }
} else {
  DispatchQueue.global(qos: .userInitiated).async {
    let state = HelperState()
    while let line = readLine(strippingNewline: true) {
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { continue }
      autoreleasepool {
        writeJSONLine(processRequestLine(trimmed, state: state))
      }
    }
    exit(0)
  }
}

RunLoop.main.run()
