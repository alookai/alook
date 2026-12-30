import { asRecord } from "./utils.js";

const RUNTIME_AUTH_ERROR_RE = new RegExp(
  [
    "\\bnot logged in\\b",
    "\\bplease run \\/login\\b",
    "\\bauthentication[_ ]?(?:failed|required|error)\\b",
    "\\bfailed to authenticate\\b",
    "\\bnot authenticated\\b",
    "\\bunauthenticated\\b",
    "\\bunauthorized\\b",
    "\\binvalid[_ ]?api[_ ]?key\\b",
    "\\binvalid credentials\\b",
    "\\btoken expired\\b",
    "\\bsign[ -]?in required\\b",
    "\\bgrok login\\b",
    "\\bdevin auth login\\b",
    "\\bcursor-agent login\\b",
    "\\bhttp[ \\t]?401\\b",
  ].join("|"),
  "i",
);

const RUNTIME_API_KEY_ENV_RE = /\b(?:xai|grok|anthropic|openai)_api_key\b/i;
const RUNTIME_API_KEY_STATE_RE = /\b(?:missing|invalid|required|not set)\b/i;

const RUNTIME_RATE_LIMIT_RE = new RegExp(
  [
    "\\brate[_ -]?limit(?:ed|_error)?\\b",
    "\\btoo many requests\\b",
    "\\bquota exceeded\\b",
    "\\busage limit\\b",
    "\\b429\\b",
  ].join("|"),
  "i",
);

function extractErrorCodeAndText(error: unknown, rawMessage?: string): { code?: number; text: string } {
  const parts: string[] = [];
  let code: number | undefined;
  if (typeof rawMessage === "string" && rawMessage.trim()) parts.push(rawMessage);
  if (error instanceof Error && error.message.trim()) parts.push(error.message);
  const rec = asRecord(error);
  if (rec) {
    if (typeof rec.code === "number" && Number.isSafeInteger(rec.code)) code = rec.code;
    else if (typeof rec.status === "number" && Number.isSafeInteger(rec.status)) code = rec.status;
    else if (typeof rec.statusCode === "number" && Number.isSafeInteger(rec.statusCode)) code = rec.statusCode;
    if (typeof rec.message === "string" && rec.message.trim()) parts.push(rec.message);
    if (typeof rec.name === "string" && rec.name.trim()) parts.push(rec.name);
    const data = asRecord(rec.data);
    if (typeof data?.message === "string" && data.message.trim()) parts.push(data.message);
    if (typeof rec.data === "string" && rec.data.trim()) parts.push(rec.data);
  }
  return { ...(code !== undefined ? { code } : {}), text: parts.join("\n") };
}

export function isRuntimeAuthError(
  error: unknown,
  rawMessage?: string,
  options?: { readonly authRpcCodes?: readonly number[] },
): boolean {
  const { code, text } = extractErrorCodeAndText(error, rawMessage);
  if (code === 401) return true;
  if (code !== undefined && options?.authRpcCodes?.includes(code)) return true;
  if (RUNTIME_AUTH_ERROR_RE.test(text)) return true;
  return RUNTIME_API_KEY_ENV_RE.test(text) && RUNTIME_API_KEY_STATE_RE.test(text);
}

export function isRuntimeRateLimitError(error: unknown, rawMessage?: string): boolean {
  const { code, text } = extractErrorCodeAndText(error, rawMessage);
  if (code === 429) return true;
  return RUNTIME_RATE_LIMIT_RE.test(text);
}
