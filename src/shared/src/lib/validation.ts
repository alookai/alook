
const MAX_EMAIL_LENGTH = 254

export function isValidEmail(e: string): boolean {
  if (e.length === 0 || e.length > MAX_EMAIL_LENGTH) return false
  if (/\s/.test(e)) return false
  const at = e.indexOf("@")
  if (at <= 0 || at !== e.lastIndexOf("@")) return false
  const domain = e.slice(at + 1)
  const dot = domain.indexOf(".", 1)
  return dot > 0 && dot < domain.length - 1
}
