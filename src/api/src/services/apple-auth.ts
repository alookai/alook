export const API_APPLE_ISSUER = "https://appleid.apple.com"

export type ApiStoredAppleUser = {
  email: string
  emailVerified: boolean | null
  name: string
}

export type ApiAppleProfileForMapping = {
  sub: string
  email?: string
  email_verified?: boolean | string
}

export async function mapAppleProfileToUser(
  profile: ApiAppleProfileForMapping,
  findExisting: (sub: string) => Promise<ApiStoredAppleUser | null>,
): Promise<{ email?: string; emailVerified?: boolean; name?: string }> {
  const sub = profile.sub.trim()
  if (!sub) return { email: undefined }

  const email = profile.email?.trim()
  const emailVerified = profile.email_verified === true || profile.email_verified === "true"
  if (email && emailVerified) return { email, emailVerified: true }

  const existing = await findExisting(sub)
  if (!existing || existing.emailVerified !== true) return { email: undefined }
  return {
    email: existing.email,
    emailVerified: true,
    name: existing.name,
  }
}
