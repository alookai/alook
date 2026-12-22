import type { z } from "zod"
import type { CommunityReadErrorSchema } from "@alook/shared"

export type CommunityApiErrorPayload = z.infer<typeof CommunityReadErrorSchema>["error"]

export function isAbortError(error: unknown): error is { name: "AbortError" } {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

export class ApiError extends Error {
  status: number;
  details?: string[];
  readonly endpoint?: string;

  constructor(message: string, status: number, details?: string[], endpoint?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
    this.endpoint = endpoint;
  }

  get isNetworkError(): boolean {
    return this.status === 0;
  }

  get isRateLimit(): boolean {
    return this.status === 429;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

export class CommunityApiError extends ApiError {
  readonly code: CommunityApiErrorPayload["code"]
  readonly retryable: CommunityApiErrorPayload["retryable"]

  constructor(error: CommunityApiErrorPayload, status: number, message = error.message, endpoint?: string) {
    super(message, status, error.details, endpoint)
    this.code = error.code
    this.retryable = error.retryable
  }
}

export class UnauthorizedError extends ApiError {
  constructor(endpoint?: string) { super("Unauthorized", 401, undefined, endpoint) }
}

export class CommunityResourceError extends Error {
  constructor(cause: unknown, public readonly status?: number, public readonly endpoint?: string) {
    super("Couldn't load this content. Try again.", { cause })
    this.name = "CommunityResourceError"
  }
}
