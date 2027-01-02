import { describe, expect, it } from "vitest";
import {
  ANALYTICS_CONSENT_COOKIE,
  FIRST_TOUCH_COOKIE,
  HOST_FIRST_TOUCH_COOKIE,
  analyticsConsentCookieValue,
  extractRawCookieValue,
  firstTouchCookieName,
  formatFirstTouchClearSetCookie,
  formatFirstTouchSetCookie,
  hasCookieName,
  isPublicAnalyticsPath,
  normalizePublicLandingPage,
  parseAnalyticsConsentCookie,
  parseFirstTouchCookie,
  parseFirstTouchRecord,
  readAnalyticsConsentCookie,
  readFirstTouchCookie,
  type FirstTouchRecord,
} from "./attribution-validation";

const NOW_ISO = "2026-12-29T08:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const validRecord: FirstTouchRecord = {
  firstLandingPage: "/blog/openclaw",
  firstReferrerHost: "chatgpt.com",
  utmSource: "chatgpt",
  utmMedium: "referral",
  utmCampaign: "launch",
  utmContent: "hero",
  utmTerm: "ai",
  firstTouchAt: NOW_ISO,
};

describe("attribution-validation first-touch cookie helpers", () => {
  it("formats, extracts, and parses __Host-alook_ft on HTTPS and alook_ft on HTTP without Domain", () => {
    expect(firstTouchCookieName(true)).toBe(HOST_FIRST_TOUCH_COOKIE);
    expect(firstTouchCookieName(false)).toBe(FIRST_TOUCH_COOKIE);

    const httpsCookie = formatFirstTouchSetCookie(validRecord, true, NOW_MS);
    expect(httpsCookie).toMatch(
      /^__Host-alook_ft=[^;]+; Path=\/; Max-Age=7776000; SameSite=Lax; Secure$/,
    );
    expect(httpsCookie).not.toContain("Domain=");
    const httpCookie = formatFirstTouchSetCookie(validRecord, false, NOW_MS);
    expect(httpCookie).toMatch(
      /^alook_ft=[^;]+; Path=\/; Max-Age=7776000; SameSite=Lax$/,
    );
    expect(httpCookie).not.toContain("Domain=");

    const thirtyDaysLater = NOW_MS + 30 * 24 * 60 * 60 * 1000;
    expect(formatFirstTouchSetCookie(validRecord, true, thirtyDaysLater)).toMatch(
      /^__Host-alook_ft=[^;]+; Path=\/; Max-Age=5184000; SameSite=Lax; Secure$/,
    );
    const expiredMs = NOW_MS + 91 * 24 * 60 * 60 * 1000;
    expect(formatFirstTouchSetCookie(validRecord, true, expiredMs)).toBeNull();
    const futureRecord = {
      ...validRecord,
      firstTouchAt: new Date(NOW_MS + 10 * 60 * 1000).toISOString(),
    };
    expect(formatFirstTouchSetCookie(futureRecord, true, NOW_MS)).toBeNull();

    const httpsPair = httpsCookie!.split(";", 1)[0]!;
    const httpPair = httpCookie!.split(";", 1)[0]!;
    const raw = extractRawCookieValue(`foo=1; ${httpsPair}; bar=2`, HOST_FIRST_TOUCH_COOKIE);
    expect(raw).toBeTruthy();
    expect(parseFirstTouchCookie(raw, NOW_MS)).toEqual(validRecord);
    expect(readFirstTouchCookie(`foo=1; ${httpsPair}; bar=2`, true, NOW_MS)).toEqual(validRecord);
    expect(readFirstTouchCookie(`foo=1; ${httpPair}; bar=2`, true, NOW_MS)).toBeNull();
    expect(readFirstTouchCookie(`foo=1; ${httpPair}; bar=2`, false, NOW_MS)).toEqual(validRecord);
    expect(readFirstTouchCookie(`foo=1; ${httpsPair}; bar=2`, false, NOW_MS)).toBeNull();
    expect(extractRawCookieValue("foo=1; bar=2", HOST_FIRST_TOUCH_COOKIE)).toBeNull();
    expect(formatFirstTouchClearSetCookie(true)).toBe(
      "__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure",
    );
    expect(formatFirstTouchClearSetCookie(false)).toBe(
      "alook_ft=; Path=/; Max-Age=0; SameSite=Lax",
    );
  });

  it("rejects control characters and invalid/private paths in PUBLIC_ANALYTICS_PATH_RE helpers", () => {
    for (const badPath of [
      "/blog/foo\r\nbar",
      "/tools/x\u0000y",
      "/blog/x\u007fy",
      "/c/me",
      "/c/invite/secret-token",
      "/blog/post?token=1",
      "/blog/post#frag",
      "/blog/../secret",
      `/${"a".repeat(260)}`,
    ]) {
      expect(isPublicAnalyticsPath(badPath)).toBe(false);
      expect(normalizePublicLandingPage(badPath)).toBeNull();
    }
    expect(normalizePublicLandingPage("/c/invite")).toBe("/c/invite");
    expect(normalizePublicLandingPage("/pricing/")).toBe("/pricing");

    for (const localizedPath of [
      "/zh-cn",
      "/zh-tw",
      "/ja",
      "/ko",
      "/zh-cn/solutions",
      "/zh-tw/pricing",
      "/ja/multiplayer-ai",
      "/ko/download",
      "/zh-cn/security",
      "/ja/contact",
      "/ko/discord-alternative",
      "/zh-cn/chatgpt-group-chat",
      "/zh-tw/claude-group-chat",
      "/ja/ai-team-chat",
      "/ko/slack-alternative",
    ]) {
      expect(isPublicAnalyticsPath(localizedPath), localizedPath).toBe(true);
      expect(normalizePublicLandingPage(`${localizedPath}/`), localizedPath).toBe(localizedPath);
    }

    for (const rejectedLocalized of [
      "/zh-cn/c",
      "/zh-cn/c/me",
      "/zh-cn/c/invite",
      "/zh-cn/c/invite/secret-token",
      "/ja/sign-in",
      "/ko/sign-in/mobile",
      "/zh-tw/d/secret",
      "/zh-cn/_locales/zh-CN/pricing",
      "/zh-cn/blog",
      "/zh-cn/compare",
      "/zh-cn/tools",
      "/zh-CN/pricing",
      "/en/pricing",
    ]) {
      expect(isPublicAnalyticsPath(rejectedLocalized), rejectedLocalized).toBe(false);
      expect(normalizePublicLandingPage(rejectedLocalized), rejectedLocalized).toBeNull();
    }
  });

  it("rejects oversized, control-char, malformed, non-object, expired, and future-skewed payloads", () => {
    const oversizedBadPercent = `%${"a".repeat(2050)}`;
    expect(parseFirstTouchCookie(oversizedBadPercent, NOW_MS)).toBeNull();
    expect(parseFirstTouchCookie("abc\r\ndef", NOW_MS)).toBeNull();
    expect(parseFirstTouchCookie("%E0%A4%A", NOW_MS)).toBeNull();
    expect(parseFirstTouchCookie("", NOW_MS)).toBeNull();
    expect(parseFirstTouchCookie(null, NOW_MS)).toBeNull();

    expect(parseFirstTouchRecord("not-json", NOW_MS)).toBeNull();
    expect(parseFirstTouchRecord("null", NOW_MS)).toBeNull();
    expect(parseFirstTouchRecord("[]", NOW_MS)).toBeNull();
    expect(parseFirstTouchRecord(`{"firstLandingPage":"/${"a".repeat(2100)}"}`, NOW_MS)).toBeNull();
    expect(
      parseFirstTouchRecord(JSON.stringify({ ...validRecord, firstLandingPage: "/c/me" }), NOW_MS),
    ).toBeNull();
    expect(
      parseFirstTouchRecord(JSON.stringify({ ...validRecord, firstTouchAt: "May 1 2026" }), NOW_MS),
    ).toBeNull();
    expect(
      parseFirstTouchRecord(
        JSON.stringify({
          ...validRecord,
          firstTouchAt: new Date(NOW_MS - 91 * 24 * 60 * 60 * 1000).toISOString(),
        }),
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      parseFirstTouchRecord(
        JSON.stringify({
          ...validRecord,
          firstTouchAt: new Date(NOW_MS + 10 * 60 * 1000).toISOString(),
        }),
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("strips invalid referrer/UTM fields and unknown keys, and refuses oversized format output", () => {
    const raw = JSON.stringify({
      firstLandingPage: "/pricing/",
      firstReferrerHost: "www.alook.ai",
      utmSource: "bad\r\nvalue",
      utmMedium: "ok-medium",
      utmCampaign: "<script>",
      utmContent: 123,
      utmTerm: "good_term",
      firstTouchAt: NOW_ISO,
      extraSecret: "should-not-survive",
    });
    expect(parseFirstTouchRecord(raw, NOW_MS)).toEqual({
      firstLandingPage: "/pricing",
      firstReferrerHost: null,
      utmSource: null,
      utmMedium: "ok-medium",
      utmCampaign: null,
      utmContent: null,
      utmTerm: "good_term",
      firstTouchAt: NOW_ISO,
    });

    expect(
      formatFirstTouchSetCookie({ ...validRecord, firstLandingPage: "/c/private" }, true, NOW_MS),
    ).toBeNull();
    const multibyteUtm = "\u4e2d".repeat(100);
    expect(
      formatFirstTouchSetCookie(
        {
          ...validRecord,
          utmSource: multibyteUtm,
          utmMedium: multibyteUtm,
          utmCampaign: multibyteUtm,
        },
        true,
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("resists __proto__ pollution and fails closed on duplicate cookie tossing", () => {
    const protoPayload =
      `{"__proto__":{"utmSource":"evil"},"firstLandingPage":"/pricing","firstTouchAt":"${NOW_ISO}"}`;
    const parsed = parseFirstTouchRecord(protoPayload, NOW_MS);
    expect(parsed).toEqual({
      firstLandingPage: "/pricing",
      firstReferrerHost: null,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      firstTouchAt: NOW_ISO,
    });
    expect(({} as Record<string, unknown>).utmSource).toBeUndefined();

    const httpsPair = formatFirstTouchSetCookie(validRecord, true, NOW_MS)!.split(";", 1)[0]!;
    const httpPair = formatFirstTouchSetCookie(validRecord, false, NOW_MS)!.split(";", 1)[0]!;
    expect(extractRawCookieValue("alook_ft=first; alook_ft=second", FIRST_TOUCH_COOKIE)).toBeNull();
    expect(extractRawCookieValue(`alook_ft=; ${httpPair}`, FIRST_TOUCH_COOKIE)).toBeNull();
    expect(readFirstTouchCookie(`${httpsPair}; ${httpsPair}`, true, NOW_MS)).toBeNull();
    expect(readFirstTouchCookie(`${httpPair}; ${httpPair}`, false, NOW_MS)).toBeNull();
    expect(hasCookieName(`${httpsPair}; ${httpsPair}`, HOST_FIRST_TOUCH_COOKIE)).toBe(true);
    expect(hasCookieName("ALOOK_FT=upper", FIRST_TOUCH_COOKIE)).toBe(false);
    expect(extractRawCookieValue("ALOOK_FT=upper", FIRST_TOUCH_COOKIE)).toBeNull();
    expect(extractRawCookieValue("  alook_ft =  val  ; other=1", FIRST_TOUCH_COOKIE)).toBe("val");
    expect(extractRawCookieValue("alook_ft=a=b=c; other=1", FIRST_TOUCH_COOKIE)).toBe("a=b=c");
  });

  it("reads analytics consent cookies fail-closed across duplicate, malformed, denied, and granted values", () => {
    expect(analyticsConsentCookieValue("granted")).toBe("v1.granted");
    expect(analyticsConsentCookieValue("denied")).toBe("v1.denied");
    expect(parseAnalyticsConsentCookie("v1.granted")).toBe("granted");
    expect(parseAnalyticsConsentCookie("v1.denied")).toBe("denied");
    expect(parseAnalyticsConsentCookie("v0.granted")).toBeNull();
    expect(parseAnalyticsConsentCookie(null)).toBeNull();

    const c = ANALYTICS_CONSENT_COOKIE;
    expect(readAnalyticsConsentCookie("")).toBeNull();
    expect(readAnalyticsConsentCookie(`other=1; ${c}=v1.granted`)).toBe("granted");
    expect(readAnalyticsConsentCookie(`${c}=v1.granted; ${c}=v1.granted`)).toBe("granted");
    expect(readAnalyticsConsentCookie(`${c}=v1.denied`)).toBe("denied");
    expect(readAnalyticsConsentCookie(`${c}=v1.denied; ${c}=v1.granted`)).toBe("denied");
    expect(readAnalyticsConsentCookie(`${c}=v1.granted; ${c}=v1.denied`)).toBe("denied");
    expect(readAnalyticsConsentCookie(`${c}=v1.denied; ${c}=%E0%A4%A`)).toBe("denied");
    expect(readAnalyticsConsentCookie(`${c}=%E0%A4%A; ${c}=v1.denied`)).toBe("denied");
    expect(readAnalyticsConsentCookie(`${c}=v1.denied; ${c}=v1.invalid`)).toBe("denied");
    expect(readAnalyticsConsentCookie(`${c}=%E0%A4%A`)).toBeNull();
    expect(readAnalyticsConsentCookie(`${c}=v1.granted; ${c}=%E0%A4%A`)).toBeNull();
    expect(readAnalyticsConsentCookie(`${c}=v1.granted; ${c}=v1.invalid`)).toBeNull();
  });
});
