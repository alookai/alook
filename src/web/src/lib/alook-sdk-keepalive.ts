import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"

export type SignupAttributionBeacon = {
  entrySource: "web_landing" | "invite" | "desktop" | "mobile" | "web_direct"
  clientType: "web" | "desktop" | "mobile"
  signupMethod: "email" | "google" | "github" | "apple" | "unknown"
  firstLandingPage?: string
  firstReferrerHost?: string | null
  utmSource?: string | null
  utmMedium?: string | null
  utmCampaign?: string | null
  utmContent?: string | null
  utmTerm?: string | null
  firstTouchAt?: string
}

export type FirstHumanMessageBeacon = {
  conversationType: "dm" | "channel" | "thread"
}

type KeepaliveInit = Omit<RequestInit, "body" | "credentials" | "headers" | "keepalive" | "method"> & {
  headers?: Record<string, string>
}

function sendKeepaliveBeacon(path: string, body: unknown, init?: KeepaliveInit): Promise<Response | null> {
  if (typeof window === "undefined" || typeof fetch !== "function") return Promise.resolve(null)
  try {
    return fetch(path, {
      ...init,
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: {
        ...init?.headers,
        "Content-Type": "application/json",
        [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
      },
      body: JSON.stringify(body),
    }).catch(() => null)
  } catch {
    return Promise.resolve(null)
  }
}

export function postSignupAttribution(
  body: SignupAttributionBeacon,
  init?: KeepaliveInit,
): Promise<Response | null> {
  return sendKeepaliveBeacon("/api/community/analytics/attribution", body, init)
}

export function postFirstHumanMessage(
  body: FirstHumanMessageBeacon,
  init?: KeepaliveInit,
): Promise<Response | null> {
  return sendKeepaliveBeacon("/api/community/analytics/first-human-message", body, init)
}
