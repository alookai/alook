import Darwin
import Foundation

private func constantTimeEqual(_ a: String, _ b: String) -> Bool {
  let ba = Array(a.utf8)
  let bb = Array(b.utf8)
  if ba.count != bb.count { return false }
  var diff: UInt8 = 0
  for i in 0..<ba.count { diff |= ba[i] ^ bb[i] }
  return diff == 0
}

private func readAndUnlinkTokenFile(_ path: String) throws -> String {
  let fd = Darwin.open(path, O_RDONLY | O_NOFOLLOW)
  guard fd >= 0 else {
    throw HelperError("helper_unavailable", "Helper auth token file could not be opened safely.")
  }
  defer { close(fd) }
  var st = stat()
  guard fstat(fd, &st) == 0 else {
    throw HelperError("helper_unavailable", "Helper auth token file could not be inspected.")
  }
  let isReg = (st.st_mode & S_IFMT) == S_IFREG
  let uidOk = st.st_uid == getuid()
  let permsOk = (st.st_mode & 0o777) == 0o600
  let sizeOk = st.st_size > 0 && st.st_size <= 4096
  guard isReg && uidOk && permsOk && sizeOk else {
    throw HelperError("permission_denied", "Helper auth token file failed ownership, size, or 0600 permission check.")
  }
  var bytes = [UInt8](repeating: 0, count: Int(st.st_size))
  var total = 0
  while total < bytes.count {
    let n = bytes.withUnsafeMutableBytes { raw -> Int in
      guard let base = raw.baseAddress else { return 0 }
      return Darwin.read(fd, base.advanced(by: total), raw.count - total)
    }
    if n < 0 {
      if errno == EINTR { continue }
      throw HelperError("helper_unavailable", "Failed reading helper auth token file.")
    }
    if n == 0 { break }
    total += n
  }
  guard let raw = String(bytes: bytes[0..<total], encoding: .utf8) else {
    throw HelperError("permission_denied", "Helper auth token file is not valid UTF-8.")
  }
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard trimmed.count >= 16 else {
    throw HelperError("permission_denied", "Helper auth token is missing or too short.")
  }
  _ = unlink(path)
  return trimmed
}

private func verifySocketParentDir(_ socketPath: String) throws {
  let parent = (socketPath as NSString).deletingLastPathComponent
  var st = stat()
  guard lstat(parent, &st) == 0 else {
    throw HelperError("helper_unavailable", "Helper socket parent directory could not be inspected.")
  }
  let isDir = (st.st_mode & S_IFMT) == S_IFDIR
  let uidOk = st.st_uid == getuid()
  let permsOk = (st.st_mode & 0o077) == 0
  guard isDir && uidOk && permsOk else {
    throw HelperError("permission_denied", "Helper socket parent directory failed ownership or 0700 permission check.")
  }
}

private func writeAll(_ fd: Int32, _ data: Data) -> Bool {
  return data.withUnsafeBytes { rawBuf -> Bool in
    guard let base = rawBuf.baseAddress else { return true }
    var sent = 0
    while sent < data.count {
      let n = Darwin.write(fd, base.advanced(by: sent), data.count - sent)
      if n <= 0 {
        if errno == EINTR { continue }
        return false
      }
      sent += n
    }
    return true
  }
}

private func writeUdsJSON(_ fd: Int32, _ obj: [String: Any]) -> Bool {
  guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
        var line = String(data: data, encoding: .utf8) else { return false }
  line.append("\n")
  return writeAll(fd, Data(line.utf8))
}

private func readUdsLine(_ fd: Int32, buffer: inout Data, maxBytes: Int, timeoutMs: Int32) -> (line: String?, closed: Bool, timedOut: Bool) {
  let deadline = ProcessInfo.processInfo.systemUptime + Double(timeoutMs) / 1000.0
  while true {
    if let nlIdx = buffer.firstIndex(of: 0x0A) {
      let slice = buffer.subdata(in: 0..<nlIdx)
      buffer.removeSubrange(0...nlIdx)
      let str = String(data: slice, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return (str, false, false)
    }
    let remainingMs = Int32(max(0, (deadline - ProcessInfo.processInfo.systemUptime) * 1000.0))
    if remainingMs <= 0 { return (nil, false, true) }
    var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    let rc = poll(&pfd, 1, min(remainingMs, 500))
    if rc < 0 {
      if errno == EINTR { continue }
      return (nil, true, false)
    }
    if rc == 0 { continue }
    var chunk = [UInt8](repeating: 0, count: 8192)
    let n = Darwin.read(fd, &chunk, chunk.count)
    if n <= 0 {
      if n < 0 && errno == EINTR { continue }
      return (nil, true, false)
    }
    if buffer.count + n > maxBytes { return (nil, true, false) }
    buffer.append(contentsOf: chunk[0..<n])
  }
}

private func authenticateUdsPeer(
  _ fd: Int32,
  token: String,
  timeoutMs: Int32,
  maxBytes: Int = 4096
) -> (authed: Bool, peerOk: Bool, closed: Bool, buf: Data) {
  var nosig: Int32 = 1
  _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))
  var euid: uid_t = 0
  var egid: gid_t = 0
  guard getpeereid(fd, &euid, &egid) == 0, euid == geteuid() else {
    return (false, false, false, Data())
  }
  var buf = Data()
  let authRead = readUdsLine(fd, buffer: &buf, maxBytes: maxBytes, timeoutMs: timeoutMs)
  var authed = false
  if let authLine = authRead.line, !authLine.isEmpty,
     let data = authLine.data(using: .utf8),
     let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
     let candidate = obj["auth"] as? String,
     constantTimeEqual(candidate, token) {
    authed = true
  }
  return (authed, true, authRead.closed, buf)
}

func runUdsServer(socketPath: String, tokenFile: String, idleTimeoutMs: Int) {
  let token: String
  do {
    try verifySocketParentDir(socketPath)
    token = try readAndUnlinkTokenFile(tokenFile)
  } catch {
    fputs("Failed UDS startup validation: \(error)\n", stderr)
    exit(1)
  }

  _ = unlink(socketPath)
  let serverFd = socket(AF_UNIX, SOCK_STREAM, 0)
  guard serverFd >= 0 else { exit(1) }

  var addr = sockaddr_un()
  addr.sun_family = sa_family_t(AF_UNIX)
  let pathBytes = Array(socketPath.utf8)
  let maxPathLen = MemoryLayout.size(ofValue: addr.sun_path)
  guard pathBytes.count < maxPathLen else {
    close(serverFd)
    fputs("UDS socket path exceeds sun_path limit.\n", stderr)
    exit(1)
  }
  withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
    ptr.withMemoryRebound(to: CChar.self, capacity: maxPathLen) { cPtr in
      for i in 0..<pathBytes.count { cPtr[i] = CChar(bitPattern: pathBytes[i]) }
      cPtr[pathBytes.count] = 0
    }
  }

  let prevUmask = umask(0o077)
  let bindRes = withUnsafePointer(to: &addr) { ptr in
    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
      Darwin.bind(serverFd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
  }
  _ = umask(prevUmask)
  guard bindRes == 0 else {
    close(serverFd)
    fputs("Failed binding UDS socket at \(socketPath).\n", stderr)
    exit(1)
  }
  _ = chmod(socketPath, 0o600)
  guard listen(serverFd, 4) == 0 else {
    close(serverFd)
    _ = unlink(socketPath)
    exit(1)
  }

  defer {
    close(serverFd)
    _ = unlink(socketPath)
  }

  let state = HelperState()
  let idleSec = Double(max(5_000, idleTimeoutMs)) / 1000.0
  var lastActivity = ProcessInfo.processInfo.systemUptime
  var shouldShutdown = false

  while !shouldShutdown {
    if ProcessInfo.processInfo.systemUptime - lastActivity >= idleSec { break }
    var pfd = pollfd(fd: serverFd, events: Int16(POLLIN), revents: 0)
    let rc = poll(&pfd, 1, 500)
    if rc <= 0 { continue }

    let clientFd = accept(serverFd, nil, nil)
    if clientFd < 0 { continue }

    let primary = authenticateUdsPeer(clientFd, token: token, timeoutMs: 5_000)
    guard primary.peerOk else { close(clientFd); continue }
    guard primary.authed else {
      if !primary.closed {
        _ = writeUdsJSON(clientFd, ["ok": false, "code": "permission_denied", "error": "Invalid helper auth token."])
      }
      close(clientFd)
      continue
    }

    var buf = primary.buf
    lastActivity = ProcessInfo.processInfo.systemUptime
    guard writeUdsJSON(clientFd, ["ok": true, "pid": Int(getpid())]) else {
      close(clientFd)
      shouldShutdown = true
      break
    }

    while !shouldShutdown {
      let remMs = Int32(max(1000, (idleSec - (ProcessInfo.processInfo.systemUptime - lastActivity)) * 1000.0))
      if buf.firstIndex(of: 0x0A) == nil {
        var pfds = [
          pollfd(fd: clientFd, events: Int16(POLLIN), revents: 0),
          pollfd(fd: serverFd, events: Int16(POLLIN), revents: 0),
        ]
        let prc = poll(&pfds, 2, min(remMs, 500))
        if prc < 0 {
          if errno == EINTR { continue }
          shouldShutdown = true
          break
        }
        if prc == 0 {
          if ProcessInfo.processInfo.systemUptime - lastActivity >= idleSec { shouldShutdown = true; break }
          continue
        }
        if (pfds[1].revents & Int16(POLLIN)) != 0 {
          let extraFd = accept(serverFd, nil, nil)
          if extraFd >= 0 {
            let extra = authenticateUdsPeer(extraFd, token: token, timeoutMs: 250, maxBytes: 1024)
            if extra.peerOk && !extra.closed {
              _ = writeUdsJSON(extraFd, extra.authed
                ? ["ok": false, "code": "helper_unavailable", "error": "Helper already has an active client session."]
                : ["ok": false, "code": "permission_denied", "error": "Invalid helper auth token."])
            }
            close(extraFd)
          }
        }
        if (pfds[0].revents & Int16(POLLIN | POLLHUP | POLLERR)) == 0 { continue }
      }

      let res = readUdsLine(clientFd, buffer: &buf, maxBytes: 4 * 1024 * 1024, timeoutMs: remMs)
      if res.timedOut || res.closed {
        shouldShutdown = true
        break
      }
      guard let line = res.line, !line.isEmpty else { continue }
      lastActivity = ProcessInfo.processInfo.systemUptime

      var response: [String: Any] = [:]
      autoreleasepool {
        if let data = line.data(using: .utf8),
           let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           (req["op"] as? String) == "shutdown" {
          response = ["ok": true]
          shouldShutdown = true
        } else {
          response = processRequestLine(line, state: state)
        }
      }
      if !writeUdsJSON(clientFd, response) {
        shouldShutdown = true
        break
      }
    }
    close(clientFd)
  }
  close(serverFd)
  _ = unlink(socketPath)
  exit(0)
}
