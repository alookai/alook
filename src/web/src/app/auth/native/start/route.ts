import { createLogger } from "@alook/shared";
import { queries } from "@alook/shared/db";
import { getAuth } from "@/lib/auth";
import { getPrimaryDb } from "@/lib/db";
import { withEnv } from "@/lib/middleware/env";
import {
  isNativeOauthAttemptId,
  isNativeOauthRequestTarget,
  nativeOauthCallbackUrls,
  nativeOauthRedirect,
} from "@/lib/native-oauth";
import { nativeOauthErrorPage } from "../error-page";

const log = createLogger({ service: "native-oauth/start" });

export const GET = withEnv(async (request, ctx) => {
  const requestUrl = new URL(request.url);
  const attemptId = requestUrl.searchParams.get("attempt");
  if (
    !isNativeOauthRequestTarget(request, ctx.env.BETTER_AUTH_URL) ||
    !isNativeOauthAttemptId(attemptId)
  ) {
    return nativeOauthErrorPage(400);
  }

  try {
    const db = getPrimaryDb(ctx.env.DB);
    const attempt = await queries.nativeOauth.claimStart(db, attemptId);
    if (!attempt) return nativeOauthErrorPage(410);

    try {
      const result = await getAuth(ctx.env).api.signInSocial({
        body: {
          provider: attempt.provider,
          disableRedirect: true,
          ...nativeOauthCallbackUrls(ctx.env.BETTER_AUTH_URL, attempt.id),
        },
        headers: request.headers,
        returnHeaders: true,
      });
      if (!result.response.url) throw new Error("missing provider URL");
      return nativeOauthRedirect(result.response.url, result.headers);
    } catch {
      await queries.nativeOauth.failOpenedAttempt(db, attempt.id, "start_failed");
      log.warn("native OAuth provider start failed");
      return nativeOauthErrorPage(502);
    }
  } catch {
    log.error("native OAuth start unavailable");
    return nativeOauthErrorPage(503);
  }
});
