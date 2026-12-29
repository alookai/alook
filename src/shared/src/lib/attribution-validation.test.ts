import { describe, expect, it } from "vitest";
import {
  FIRST_TOUCH_COOKIE,
  extractRawCookieValue,
  formatFirstTouchClearSetCookie,
  formatFirstTouchSetCookie,
  isPublicAnalyticsPath,
  normalizePublicLandingPage,
  parseFirstTouchCookie,
  parseFirstTouchRecord,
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
  it("formats, extracts, and parses a valid first-touch cookie with Secure toggled by scheme", () => {
    const httpsCookie = formatFirstTouchSetCookie(validRecord, true, NOW_MS);
    expect(httpsCookie).toMatch(
      /^alook_ft=[^;]+; Path=\/; Max-Age=7776000; SameSite=Lax; Secure$/,
    );
    const httpCookie = formatFirstTouchSetCookie(validRecord, false, NOW_MS);
    expect(httpCookie).toMatch(
      /^alook_ft=[^;]+; Path=\/; Max-Age=7776000; SameSite=Lax$/,
    );

    const thirtyDaysLater = NOW_MS + 30 * 24 * 60 * 60 * 1000;
    expect(formatFirstTouchSetCookie(validRecord, true, thirtyDaysLater)).toMatch(
      /^alook_ft=[^;]+; Path=\/; Max-Age=5184000; SameSite=Lax; Secure$/,
    );
    const expiredMs = NOW_MS + 91 * 24 * 60 * 60 * 1000;
    expect(formatFirstTouchSetCookie(validRecord, true, expiredMs)).toBeNull();
    const futureRecord = {
      ...validRecord,
      firstTouchAt: new Date(NOW_MS + 10 * 60 * 1000).toISOString(),
    };
    expect(formatFirstTouchSetCookie(futureRecord, true, NOW_MS)).toBeNull();

    const cookiePair = httpsCookie!.split(";", 1)[0]!;
    const raw = extractRawCookieValue(`foo=1; ${cookiePair}; bar=2`, FIRST_TOUCH_COOKIE);
    expect(raw).toBeTruthy();
    expect(parseFirstTouchCookie(raw, NOW_MS)).toEqual(validRecord);
    expect(extractRawCookieValue("foo=1; bar=2", FIRST_TOUCH_COOKIE)).toBeNull();
    expect(formatFirstTouchClearSetCookie(true)).toBe(
      "alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure",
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

  it("resists __proto__ pollution and handles extractRawCookieValue edge cases", () => {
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

    expect(extractRawCookieValue("alook_ft=first; alook_ft=second", FIRST_TOUCH_COOKIE)).toBe("first");
    const validRaw = formatFirstTouchSetCookie(validRecord, true, NOW_MS)!.split(";", 1)[0]!.slice(9);
    const emptyFirst = extractRawCookieValue(`alook_ft=; alook_ft=${validRaw}`, FIRST_TOUCH_COOKIE);
    expect(emptyFirst).toBe("");
    expect(parseFirstTouchCookie(emptyFirst, NOW_MS)).toBeNull();
    expect(extractRawCookieValue("ALOOK_FT=upper", FIRST_TOUCH_COOKIE)).toBeNull();
    expect(extractRawCookieValue("  alook_ft =  val  ; other=1", FIRST_TOUCH_COOKIE)).toBe("val");
    expect(extractRawCookieValue("alook_ft=a=b=c; other=1", FIRST_TOUCH_COOKIE)).toBe("a=b=c");
  });
});
