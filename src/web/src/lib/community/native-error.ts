export function isOutdatedNativeError(error: unknown): boolean {
  const message = typeof error === "string"
    ? error
    : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
      ? error.message
      : ""
  return /command\s+\S+\s+not\s+found|command\s+\S+\s+not\s+allowed\s+by\s+acl|command\s+not\s+allowed\s+on\s+any\s+window|not allowed\.\s*command not found|not allowed on window|invalid args|missing field|binary ipc|window\.__TAURI__(?:\.core\.invoke)?\s+not\s+available|tauriInvoke called outside of Tauri context/i.test(message)
}
