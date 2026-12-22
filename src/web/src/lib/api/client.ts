import { SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER } from "@/lib/session-account"
import { BusinessSchemaMismatch, discoverDocumentUpdate, requestBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { reportClientError } from "@/lib/client-errors"
import { sanitizeClientErrorEndpoint } from "@alook/shared/client-errors"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import { communityReadTarget } from "@/lib/community/read-response-target"
import { createStore } from "@tanstack/store";
import { ApiError, CommunityApiError, CommunityResourceError, type CommunityApiErrorPayload, UnauthorizedError, isAbortError } from "@/lib/errors";

export type CommunityReadResponseDecoder = (
  path: string,
  method: string | undefined,
  response: Response,
  value: unknown,
  requestedContract?: number,
) => unknown;

let registeredCommunityReadDecoder: CommunityReadResponseDecoder | null = null;

export function registerCommunityReadDecoder(decoder: CommunityReadResponseDecoder | null): void {
  registeredCommunityReadDecoder = decoder;
}

const COMMUNITY_READ_ERROR_CODES = new Set<string>([
  "invalid_input",
  "invalid_reply_target",
  "unauthenticated",
  "not_found",
  "not_allowed",
  "blocked",
  "idempotency_conflict",
  "rate_limited",
  "temporarily_unavailable",
]);

function parseCommunityReadError(body: unknown, contractVersion: number): CommunityApiErrorPayload {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("Invalid community error response");
  }
  const top = body as Record<string, unknown>;
  if (top.contractVersion !== contractVersion || typeof top.error !== "object" || top.error === null || Array.isArray(top.error)) {
    throw new Error("Invalid community error response");
  }
  const err = top.error as Record<string, unknown>;
  if (typeof err.code !== "string" || !COMMUNITY_READ_ERROR_CODES.has(err.code)) {
    throw new Error("Invalid community error code");
  }
  if (typeof err.message !== "string" || typeof err.retryable !== "boolean") {
    throw new Error("Invalid community error payload");
  }
  if (err.details !== undefined && (!Array.isArray(err.details) || !err.details.every((item) => typeof item === "string"))) {
    throw new Error("Invalid community error details");
  }
  return {
    code: err.code as CommunityApiErrorPayload["code"],
    message: err.message,
    retryable: err.retryable,
    ...(err.details !== undefined ? { details: err.details as string[] } : {}),
  };
}

const API_BASE = "";
export const ACCOUNT_DELETED_SIGN_IN_PATH = "/sign-in?account_deleted=1";
const SW_UPDATE_ON_PARSE_ERROR_COOLDOWN_MS = 30_000;
const SERVER_BEHIND_RETRY_BASE_DELAYS_MS = [150, 400, 900] as const;
const SERVER_BEHIND_RETRY_MAX_JITTER_MS = 50;
const POSITIVE_CONTRACT_INTEGER_RE = /^[1-9]\d*$/;
let lastSwUpdateOnParseErrorAt = Number.NEGATIVE_INFINITY;

function triggerServiceWorkerUpdateBestEffort(): void {
  try {
    const now = Date.now();
    if (now >= lastSwUpdateOnParseErrorAt && now - lastSwUpdateOnParseErrorAt < SW_UPDATE_ON_PARSE_ERROR_COOLDOWN_MS) {
      return;
    }
    lastSwUpdateOnParseErrorAt = now;
    void discoverDocumentUpdate().catch(() => {});
  } catch {
    // Best-effort recovery only.
  }
}

const MOCK_NETWORK_ENABLED = process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_MOCK_NETWORK === "true";
const MOCK_NETWORK_DELAY_MS = parseInt(process.env.NEXT_PUBLIC_MOCK_NETWORK_DELAY_MS || "300", 10) || 300;
let mockNetworkLogged = false;
const accountDeletionAuthTransitions = createStore(new Map<string, symbol>());
type AccountDeletionAuthTransition = { key: string; id: symbol };

export function beginAccountDeletionAuthTransition(accountId: string): AccountDeletionAuthTransition {
  if (!accountId) throw new DOMException("Missing deletion account", "AbortError");
  const lease = { key: accountId, id: Symbol() };
  accountDeletionAuthTransitions.setState((state) => new Map(state).set(lease.key, lease.id));
  return lease;
}
export function cancelAccountDeletionAuthTransition(lease: AccountDeletionAuthTransition) {
  accountDeletionAuthTransitions.setState((state) => {
    if (state.get(lease.key) !== lease.id) return state;
    const next = new Map(state); next.delete(lease.key); return next;
  });
}
export function hasAccountDeletionAuthTransition(accountId?: string | null) {
  return Boolean(accountId && accountDeletionAuthTransitions.get().has(accountId));
}

function humanizeValidationDetail(detail: string): string {
  const [rawField, ...rest] = detail.split(":");
  const rawMessage = rest.join(":").trim();
  if (!rawMessage) return detail;

  const field = rawField.trim();
  const label = field
    .trim()
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
  let message = rawMessage.replace(/^required$/i, "is required");

  const normalizedMessage = message.toLowerCase().replace(/[_-]+/g, " ");
  const normalizedField = field.toLowerCase().replace(/[_-]+/g, " ");
  if (normalizedField && normalizedMessage.startsWith(`${normalizedField} `)) {
    message = message.slice(field.length).trimStart();
  }

  return label ? `${label} ${message}` : message;
}

function getReadableErrorMessage(error: string | undefined, details: string[] | undefined) {
  if (error === "validation error" && details?.length) {
    return humanizeValidationDetail(details[0]);
  }
  return error;
}

/**
 * Leave the authenticated app with a full document navigation.
 *
 * API helpers do not have access to the Next router, and a 401 must discard
 * all in-memory authenticated state rather than preserve the current React
 * tree. Use an explicit same-origin absolute URL so this intentional hard
 * navigation is not mistaken for an internal client-side route transition.
 */
export function redirectToSignIn(accountId?: string | null) {
  if (typeof window === "undefined") return;
  if (hasAccountDeletionAuthTransition(accountId)) return;
  window.location.assign(new URL("/sign-in", window.location.origin));
}

export type ApiRequestOptions = RequestInit & { assertActive?: () => void; onUnauthorized?: () => Promise<boolean>; authenticationAccount?: string };

async function readEligibleResponseText(response: Response, qualify: () => void): Promise<string> {
  qualify();
  try {
    const text = await response.text();
    qualify();
    return text;
  } catch (error) {
    qualify();
    throw error;
  }
}

export function assertCommunityContractHeader(response: Response, path?: string): void {
  if (response.headers.get(COMMUNITY_CONTRACT_HEADER) === String(COMMUNITY_CONTRACT_VERSION)) return;
  const endpoint = sanitizeClientErrorEndpoint(path || response.url) || undefined;
  const version = Number(response.headers.get(COMMUNITY_CONTRACT_HEADER));
  if (Number.isSafeInteger(version) && version > COMMUNITY_CONTRACT_VERSION) throw requestBusinessSchemaUpdate(version);
  if (Number.isSafeInteger(version) && version > 0 && version < COMMUNITY_CONTRACT_VERSION) {
    triggerServiceWorkerUpdateBestEffort();
    const err = new Error(`Community server contract v${version} is behind client v${COMMUNITY_CONTRACT_VERSION}`);
    reportClientError(err, {
      kind: "sw_update_failed",
      boundary: "community_contract_header",
      code: "server_behind_client",
      state: {
        expectedSchemaVersion: version,
        httpStatus: response.status,
        ...(endpoint ? { endpoint } : {}),
      },
    });
    throw new CommunityResourceError(err, response.status, endpoint);
  }
  throw new CommunityResourceError(new Error("Community response protocol confirmation missing"), response.status, endpoint);
}

async function apiFetchResponse(path: string, options?: ApiRequestOptions): Promise<Response> {
  return fetchQualifiedResponse(path, options);
}

function isLaggingCommunityContract(response: Response): boolean {
  const raw = response.headers.get(COMMUNITY_CONTRACT_HEADER);
  if (!raw || !POSITIVE_CONTRACT_INTEGER_RE.test(raw)) return false;
  const version = Number(raw);
  return Number.isSafeInteger(version) && version > 0 && version < COMMUNITY_CONTRACT_VERSION;
}

function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Cancelled request", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Cancelled request", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchQualifiedResponse(path: string, options?: ApiRequestOptions): Promise<Response> {
  const endpoint = sanitizeClientErrorEndpoint(path) || undefined;
  const { assertActive, onUnauthorized, authenticationAccount, ...request } = options ?? {};
  const assertEligible = () => {
    assertActive?.();
    if (request.signal?.aborted) throw new DOMException("Cancelled request", "AbortError");
  };
  assertEligible();
  if (MOCK_NETWORK_ENABLED) {
    if (!mockNetworkLogged) {
      console.info(`[Mock Network] Enabled — ${MOCK_NETWORK_DELAY_MS}ms delay on all API requests`);
      mockNetworkLogged = true;
    }
    await new Promise((r) => setTimeout(r, MOCK_NETWORK_DELAY_MS));
  }

  const isCommunityPath = path.startsWith("/api/community/");
  const normalizedMethod = (request.method ?? "GET").toUpperCase();
  const isSafeCommunityRead = isCommunityPath && (normalizedMethod === "GET" || normalizedMethod === "HEAD");
  const headers = new Headers(request.headers);
  if (isCommunityPath) {
    headers.set(COMMUNITY_CONTRACT_HEADER, String(COMMUNITY_CONTRACT_VERSION));
    if (authenticationAccount) headers.set(SESSION_ACCOUNT_HEADER, authenticationAccount);
  }
  if (!headers.has("Content-Type") && !(typeof FormData !== "undefined" && request.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }

  let res: Response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      assertEligible();
      res = await fetch(API_BASE + path, {
        ...request,
        ...(isCommunityPath ? { cache: "no-store" as const } : {}),
        credentials: "include",
        headers,
      });
    } catch (err) {
      assertEligible();
      if (err instanceof TypeError) {
        throw new ApiError("Unable to connect — check your network", 0, undefined, endpoint);
      }
      throw err;
    }

    assertEligible();

    if (res.status === 409 && res.headers.get(SESSION_ACCOUNT_MISMATCH_HEADER) === "1") {
      throw new DOMException("Request account no longer matches session", "AbortError");
    }

    if (res.status === 401) {
      if (hasAccountDeletionAuthTransition(authenticationAccount)) throw new ApiError("Unauthorized", 401, undefined, endpoint);
      if (onUnauthorized && !await onUnauthorized()) throw new DOMException("Retired authentication transition", "AbortError");
      redirectToSignIn(authenticationAccount);
      throw new UnauthorizedError(endpoint);
    }

    if (res.status === 429) {
      break;
    }

    const attemptContentType = res.headers.get("Content-Type") ?? "";
    if (
      isSafeCommunityRead
      && (attemptContentType.includes("json") || res.status === 204)
      && isLaggingCommunityContract(res)
      && attempt < SERVER_BEHIND_RETRY_BASE_DELAYS_MS.length
    ) {
      void res.body?.cancel?.().catch(() => {});
      const baseDelay = SERVER_BEHIND_RETRY_BASE_DELAYS_MS[attempt]!;
      const jitter = Math.floor(Math.random() * (SERVER_BEHIND_RETRY_MAX_JITTER_MS + 1));
      assertEligible();
      await sleepAbortable(baseDelay + jitter, request.signal);
      assertEligible();
      continue;
    }

    break;
  }

  const contentType = res.headers.get("Content-Type") ?? "";
  if (isCommunityPath && res.status !== 429 && (contentType.includes("json") || res.status === 204)) {
    assertCommunityContractHeader(res, path);
  }

  if (!res.ok) {
    let serverError: string | undefined;
    let details: string[] | undefined;
    let communityError: CommunityApiErrorPayload | undefined;
    const currentCommunityError = isCommunityPath && contentType.includes("json");
    let text: string | undefined;
    try {
      text = await readEligibleResponseText(res, assertEligible);
    } catch (error) {
      assertEligible();
      if (isAbortError(error)) throw error;
    }
    if (text !== undefined) try {
      const body: unknown = JSON.parse(text);
      assertEligible();
      if (currentCommunityError) {
        if (typeof body === "object" && body !== null && "contractVersion" in body
          && Number.isSafeInteger(body.contractVersion) && Number(body.contractVersion) > COMMUNITY_CONTRACT_VERSION) {
          throw new BusinessSchemaMismatch(Number(body.contractVersion));
        }
        const parsedError = parseCommunityReadError(body, COMMUNITY_CONTRACT_VERSION);
        communityError = parsedError;
        serverError = parsedError.message;
        details = parsedError.details;
      } else if (typeof body === "object" && body !== null) {
        if ("error" in body && typeof body.error === "string") serverError = body.error;
        if ("details" in body && Array.isArray(body.details) && body.details.every(detail => typeof detail === "string")) details = body.details;
      }
    } catch (error) {
      assertEligible();
      if (isAbortError(error)) throw error;
      if (currentCommunityError && res.status !== 429) {
        if (error instanceof BusinessSchemaMismatch) throw requestBusinessSchemaUpdate(error.expectedVersion);
        triggerServiceWorkerUpdateBestEffort();
        throw new CommunityResourceError(error, res.status, endpoint);
      }
    }

    assertEligible();

    const responseError = (message: string) => communityError
      ? new CommunityApiError(communityError, res.status, message, endpoint)
      : new ApiError(message, res.status, details, endpoint);
    if (res.status === 429) {
      throw responseError("Please wait a moment before trying again");
    }

    if (res.status >= 500) {
      throw responseError(
        getReadableErrorMessage(serverError, details) ||
        "Something went wrong — please try again",
      );
    }

    throw responseError(
      getReadableErrorMessage(serverError, details) || "Something went wrong",
    );
  }

  return res;
}

export async function apiFetch<T>(path: string, options?: ApiRequestOptions): Promise<T> {
  const qualify = () => {
    options?.assertActive?.();
    if (options?.signal?.aborted) throw new DOMException("Cancelled request", "AbortError");
  };
  const target = communityReadTarget(path, options?.method);
  let requestOptions = options;
  let localBridgeMachineId: string | undefined;
  let localBridgeModule: typeof import("@/lib/community/notifications/desktop-local-bridge") | undefined;
  if (target?.resource === "posted") {
    qualify();
    localBridgeModule = await import("@/lib/community/notifications/desktop-local-bridge");
    qualify();
    const localHeader = localBridgeModule.getLocalBridgeHeader();
    const firstEntry = Object.entries(localHeader)[0];
    if (firstEntry) {
      const [headerName, machineId] = firstEntry;
      localBridgeMachineId = machineId;
      const mergedHeaders = new Headers(options?.headers);
      if (!mergedHeaders.has(headerName)) {
        mergedHeaders.set(headerName, machineId);
      }
      requestOptions = { ...options, headers: mergedHeaders };
    }
  }
  const res = await apiFetchResponse(path, requestOptions);
  if (res.status === 204) {
    qualify();
    return undefined as T;
  }
  const text = await readEligibleResponseText(res, qualify);
  try {
    const body: unknown = JSON.parse(text);
    qualify();
    let decoded: unknown = body;
    if (target) {
      if (registeredCommunityReadDecoder) {
        decoded = registeredCommunityReadDecoder(path, options?.method, res, body, COMMUNITY_CONTRACT_VERSION);
      } else {
        const { decodeCommunityReadResponse } = await import("@/lib/community/read-response");
        qualify();
        decoded = decodeCommunityReadResponse(path, options?.method, res, body, COMMUNITY_CONTRACT_VERSION);
      }
    }
    if (
      res.status === 201
      && localBridgeMachineId
      && localBridgeModule
      && decoded
      && typeof decoded === "object"
      && "localWakes" in decoded
      && Array.isArray((decoded as { localWakes?: unknown }).localWakes)
      && (decoded as { localWakes: unknown[] }).localWakes.length > 0
    ) {
      void localBridgeModule.pushLocalWakesBestEffort(
        localBridgeMachineId,
        (decoded as { localWakes: unknown[] }).localWakes,
      );
    }
    return decoded as T;
  } catch (error) {
    qualify();
    if (isAbortError(error)) throw error;
    if (path.startsWith("/api/community/")) {
      if (error instanceof BusinessSchemaMismatch) throw requestBusinessSchemaUpdate(error.expectedVersion);
      triggerServiceWorkerUpdateBestEffort();
      throw new CommunityResourceError(error, res.status, sanitizeClientErrorEndpoint(path) || undefined);
    }
    throw error;
  }
}

export function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

// Lazy import — this module is imported by every `src/lib/api/*` consumer
// (including non-community, server-agnostic callers under `src/lib/api.ts`'s
// re-exports), many of which run in plain-node test environments with no
// `document`. `sonner` injects a `<style>` tag at import time, which throws
// outside a real DOM. A top-level `import { toast } from "sonner"` would
// break every one of those call sites just for this optional feature.
export function toastApiError(err: unknown, fallback: string, assertActive?: () => void): void {
  if (isAbortError(err)) return;
  void import("sonner")
    .then(({ toast }) => {
      assertActive?.();
      toast.error(getErrorMessage(err, fallback));
    })
    .catch(() => {});
}
