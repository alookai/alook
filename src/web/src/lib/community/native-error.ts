export function isOutdatedNativeError(error: unknown): boolean {
  const message = typeof error === "string"
    ? error
    : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
      ? error.message
      : ""
  return /command\s+\S+\s+not\s+found|not allowed\.\s*command not found|not allowed on window|invalid args|missing field|binary ipc/i.test(message)
}
