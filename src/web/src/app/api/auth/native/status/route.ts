import { createLogger } from "@alook/shared";
import { queries } from "@alook/shared/db";
import { getPrimaryDb } from "@/lib/db";
import { withEnv } from "@/lib/middleware/env";
import {
  nativeOauthJson,
  nativeOauthStatusRequestSchema,
  parseNativeOauthJson,
  pkceChallenge,
  sha256Hex,
} from "@/lib/native-oauth";

const log = createLogger({ service: "native-oauth/status" });

export const POST = withEnv(async (request, ctx) => {
  const parsed = await parseNativeOauthJson(
    request,
    ctx.env.BETTER_AUTH_URL,
    nativeOauthStatusRequestSchema,
  );
  if (!parsed.ok) return parsed.response;

  let row;
  try {
    const stateHash = "state" in parsed.data
      ? await sha256Hex(parsed.data.state)
      : parsed.data.stateHash;
    const challenge = "verifier" in parsed.data
      ? await pkceChallenge(parsed.data.verifier)
      : parsed.data.codeChallenge;
    row = await queries.nativeOauth.getAttemptStatus(
      getPrimaryDb(ctx.env.DB),
      {
        attemptId: parsed.data.attemptId,
        stateHash,
        pkceChallenge: challenge,
      },
    );
  } catch {
    log.error("native OAuth status unavailable");
    return nativeOauthJson(
      { error: "temporarily_unavailable" },
      { status: 503 },
    );
  }
  if (!row) return nativeOauthJson({ status: "unknown" });

  const now = Date.now();
  const isLive = ["pending", "opened", "ready", "exchanging"].includes(row.status);
  const isHandoffLive = row.status === "ready" || row.status === "exchanging";
  const status = isLive && (
    row.attemptExpiresAt <= now
    || (isHandoffLive && (row.handoffExpiresAt ?? 0) <= now)
  ) ? "expired" : row.status;
  return nativeOauthJson({
    status,
    ...(status === "failed" && row.failureCode
      ? { failure: row.failureCode }
      : {}),
  });
});
