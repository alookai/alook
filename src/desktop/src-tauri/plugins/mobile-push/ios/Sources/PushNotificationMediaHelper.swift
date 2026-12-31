import Foundation

public struct AlookPushCommunicationIntentSpec: Equatable, Sendable {
  public let speakableGroupName: String?
  public let bindsSenderAvatar: Bool
  public let bindsGroupAvatar: Bool

  public init(
    speakableGroupName: String?,
    bindsSenderAvatar: Bool,
    bindsGroupAvatar: Bool
  ) {
    self.speakableGroupName = speakableGroupName
    self.bindsSenderAvatar = bindsSenderAvatar
    self.bindsGroupAvatar = bindsGroupAvatar
  }
}

public func alookPushTrustedMediaURL(_ raw: String?) -> URL? {
  guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
        !raw.isEmpty,
        raw.utf8.count <= 2048,
        raw.unicodeScalars.allSatisfy({
          !CharacterSet.whitespacesAndNewlines.contains($0)
            && !CharacterSet.controlCharacters.contains($0)
        }),
        let url = URL(string: raw),
        url.scheme?.lowercased() == "https",
        url.user == nil,
        url.password == nil,
        let host = url.host?.lowercased(),
        host == "alook.ai" || host.hasSuffix(".alook.ai"),
        url.port == nil || url.port == 443
  else { return nil }
  let path = url.path
  guard !path.contains("..") else { return nil }
  let isUserAvatar = path.hasPrefix("/api/community/users/")
    && path.hasSuffix("/avatar")
    && url.pathComponents.count == 6
    && !url.pathComponents[4].isEmpty
  let isMediaEdge = path.hasPrefix("/media/v1/") && path.count > "/media/v1/".count
  guard isUserAvatar || isMediaEdge else { return nil }
  return url
}

public func alookResolveCommunicationIntentSpec(
  targetKind: String?,
  contentTitle: String,
  senderName: String
) -> AlookPushCommunicationIntentSpec {
  if targetKind == "dm" {
    return AlookPushCommunicationIntentSpec(
      speakableGroupName: nil,
      bindsSenderAvatar: true,
      bindsGroupAvatar: false
    )
  }
  let trimmedTitle = contentTitle.trimmingCharacters(in: .whitespacesAndNewlines)
  let trimmedSender = senderName.trimmingCharacters(in: .whitespacesAndNewlines)
  let groupName = (!trimmedTitle.isEmpty && trimmedTitle != trimmedSender)
    ? trimmedTitle
    : (targetKind == "server" && !trimmedTitle.isEmpty ? trimmedTitle : nil)
  return AlookPushCommunicationIntentSpec(
    speakableGroupName: groupName,
    bindsSenderAvatar: true,
    bindsGroupAvatar: groupName != nil
  )
}
