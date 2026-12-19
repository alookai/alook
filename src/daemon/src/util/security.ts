export const ALOOK_TOKEN_REDACTION_RE = /\b(?:cmk|cmt|crk|vch|aac)_[A-Za-z0-9_-]+\b/g;

export function sanitizePathSegment(value: string, label = "path"): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!sanitized || /^\.+$/.test(sanitized)) {
    throw new Error(`Invalid ${label} segment`);
  }
  return sanitized;
}
