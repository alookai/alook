import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"

export function sendCommunityKeepalive(
  path: string,
  body: unknown,
  init?: Omit<RequestInit, "body" | "headers"> & { headers?: Record<string, string> },
): Promise<Response> {
  return fetch(path, {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
    ...init,
    headers: {
      "Content-Type": "application/json",
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
      ...init?.headers,
    },
    body: JSON.stringify(body),
  })
}
