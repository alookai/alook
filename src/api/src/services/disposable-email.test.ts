import { describe, expect, it } from "vitest"
import { COMMUNITY_BOT_EMAIL_DOMAIN } from "@alook/shared"
import {
  ALLOWLISTED_DOMAINS,
  ALLOWLISTED_TLDS,
  canonicalizeEmailForRateLimit,
  extractNormalizedEmailDomain,
  getDisposableDomainSet,
  isAllowlistedEmailDomain,
  isDisposableEmail,
  isReservedBotEmailDomain,
  matchesDomainSet,
  normalizeEmailDomain,
} from "./disposable-email"

describe("Layer 1 disposable-email normalization and static blocklist", () => {
  it("loads the pinned curated blocklist with normalized lowercase multi-label ASCII entries", () => {
    const blocklist = getDisposableDomainSet()
    expect(blocklist.size).toBe(11_752)
    expect(blocklist.has("mailinator.com")).toBe(true)
    expect(blocklist.has("yopmail.com")).toBe(true)
    expect(blocklist.has("guerrillamail.com")).toBe(true)
    expect(blocklist.has("10minutemail.com")).toBe(true)
    expect(blocklist.has("temp-mail.org")).toBe(true)
    expect(blocklist.has("euploading.com")).toBe(true)

    for (const domain of blocklist) {
      expect(domain).toBe(domain.toLowerCase())
      expect(domain.includes(".")).toBe(true)
      expect(domain.startsWith(".")).toBe(false)
      expect(domain.endsWith(".")).toBe(false)
      expect(/^[\x20-\x7e]+$/.test(domain)).toBe(true)
    }
  })

  it("blocks exact disposable domains, nested subdomains, trailing dots, mixed case, and fullwidth IDN forms", () => {
    const blocked = [
      "user@mailinator.com",
      "USER@MAILINATOR.COM",
      "  user@Mailinator.COM  ",
      "user@mailinator.com.",
      "user@mailinator.com...",
      "user@a.b.mailinator.com",
      "user@a.b.mailinator.com.",
      "user+tag@sub.guerrillamail.com",
      "user@ｍａｉｌｉｎａｔｏｒ.com",
      "user@mailinator。com",
      "user@euploading.com",
    ]
    for (const email of blocked) {
      expect(isDisposableEmail(email), email).toBe(true)
    }
  })

  it("normalizes Unicode IDN domains to punycode and rejects URL-injection or malformed domains", () => {
    expect(normalizeEmailDomain("münchen.de")).toBe("xn--mnchen-3ya.de")
    expect(normalizeEmailDomain("xn--mnchen-3ya.de.")).toBe("xn--mnchen-3ya.de")
    expect(normalizeEmailDomain("mailinator.com:80")).toBeNull()
    expect(normalizeEmailDomain("mailinator.com/path")).toBeNull()
    expect(normalizeEmailDomain("mailinator.com?x=1")).toBeNull()
    expect(normalizeEmailDomain("mailinator.com#frag")).toBeNull()
    expect(normalizeEmailDomain("[::1]")).toBeNull()
    expect(normalizeEmailDomain(".mailinator.com")).toBeNull()
    expect(normalizeEmailDomain("a..mailinator.com")).toBeNull()
    expect(normalizeEmailDomain("com")).toBeNull()
    expect(normalizeEmailDomain("localhost")).toBeNull()

    expect(extractNormalizedEmailDomain("")).toBeNull()
    expect(extractNormalizedEmailDomain("not-an-email")).toBeNull()
    expect(extractNormalizedEmailDomain("a@b@mailinator.com")).toBeNull()
    expect(extractNormalizedEmailDomain("u s@mailinator.com")).toBeNull()
    expect(extractNormalizedEmailDomain(`${"a".repeat(250)}@mailinator.com`)).toBeNull()
  })

  it("never misclassifies malformed addresses as disposable and never matches bare TLDs", () => {
    expect(isDisposableEmail("not-an-email")).toBe(false)
    expect(isDisposableEmail("user@com")).toBe(false)
    expect(isDisposableEmail("user@")).toBe(false)
    expect(isDisposableEmail("@mailinator.com")).toBe(false)
    expect(matchesDomainSet("company.com", new Set(["com"]))).toBe(false)
  })

  it("preserves RFC 2606/6761 test/dev domains, internal domains, Apple private relay, and explicit allowEmails", () => {
    const allowed = [
      "alice@alook.test",
      "alice@example.test",
      "loadtest@staging.alook.invalid",
      "dev@alook.invalid",
      "user@example.com",
      "user@corp.example.com",
      "user@example.net",
      "user@example.org",
      "user@test.local",
      "user@alook.local",
      "user@query-check.example",
      "owner@alook.ai",
      "relay@privaterelay.appleid.com",
      "person@gmail.com",
      "person@qq.com",
      "person@outlook.com",
      "person@icloud.com",
      "person@proton.me",
    ]
    for (const email of allowed) {
      expect(isDisposableEmail(email), email).toBe(false)
    }

    for (const tld of ALLOWLISTED_TLDS) {
      expect(isAllowlistedEmailDomain(`sub.${tld}`)).toBe(true)
    }
    for (const domain of ALLOWLISTED_DOMAINS) {
      expect(isAllowlistedEmailDomain(domain)).toBe(true)
      expect(isAllowlistedEmailDomain(`sub.${domain}`)).toBe(true)
    }

    expect(
      isDisposableEmail("reviewer@mailinator.com", {
        allowEmails: new Set(["reviewer@mailinator.com"]),
      }),
    ).toBe(false)
    expect(
      isDisposableEmail("other@mailinator.com", {
        allowEmails: new Set(["reviewer@mailinator.com"]),
      }),
    ).toBe(true)
  })

  it("detects reserved bot domains including subdomains, trailing dots, and case variations", () => {
    expect(isReservedBotEmailDomain(`bot@${COMMUNITY_BOT_EMAIL_DOMAIN}`)).toBe(true)
    expect(isReservedBotEmailDomain(`BOT@SUB.${COMMUNITY_BOT_EMAIL_DOMAIN}.`)).toBe(true)
    expect(isReservedBotEmailDomain("human@alook.local")).toBe(false)
    expect(isReservedBotEmailDomain("human@notbots.alook.local")).toBe(false)
  })

  it("blocks euploading.com and subdomains while explicitly protecting privacy-relay domains", () => {
    expect(isDisposableEmail("qa123@euploading.com")).toBe(true)
    expect(isDisposableEmail("qa123@sub.euploading.com")).toBe(true)
    for (const protectedRelay of [
      "user@privaterelay.appleid.com",
      "user@duck.com",
      "user@simplelogin.co",
      "user@simplelogin.com",
      "user@anonaddy.com",
      "user@addy.io",
      "user@fastmail.com",
      "user@tuta.com",
      "user@tutanota.com",
    ]) {
      expect(isDisposableEmail(protectedRelay), protectedRelay).toBe(false)
    }
  })

  it("canonicalizes Gmail/Googlemail dots+tags and Outlook/Proton/Fastmail/iCloud plus-tags for rate limiting only", () => {
    expect(canonicalizeEmailForRateLimit("  A.B+1@Gmail.com  ")).toBe("ab@gmail.com")
    expect(canonicalizeEmailForRateLimit("a.b+promo@googlemail.com.")).toBe("ab@gmail.com")
    expect(canonicalizeEmailForRateLimit("Alice.Bob+1@Outlook.com")).toBe("alice.bob@outlook.com")
    expect(canonicalizeEmailForRateLimit("Alice.Bob+1@Proton.me")).toBe("alice.bob@proton.me")
    expect(canonicalizeEmailForRateLimit("Alice.Bob+1@Fastmail.com")).toBe("alice.bob@fastmail.com")
    expect(canonicalizeEmailForRateLimit("Alice.Bob+1@iCloud.com")).toBe("alice.bob@icloud.com")
    expect(canonicalizeEmailForRateLimit("Alice.Bob+1@Custom-Org.io")).toBe("alice.bob+1@custom-org.io")
  })
})
