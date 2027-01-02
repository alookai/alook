import rawContractInput0 from "../../public/analytics-events.html?raw"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { AUTH_ENTRY_SOURCES, DESKTOP_DOWNLOAD_DELIVERIES, DESKTOP_DOWNLOAD_PLATFORMS, DESKTOP_DOWNLOAD_SURFACES, FIRST_HUMAN_MESSAGE_CONVERSATION_TYPES, GOOGLE_ADS_SIGNUP_DESTINATION, GOOGLE_ADS_TAG_ID, LANDING_CTA_NAMES, ONBOARDING_ANALYTICS_STAGES, ONBOARDING_HARNESS_IDS, ONBOARDING_SETUP_MODES, PRODUCT_ANALYTICS_EVENTS, WEB_DESKTOP_PROMPT_ACTIONS, WEB_DESKTOP_PROMPT_VARIANTS } from "./product-analytics-contract"
import { authFailureParams } from "./auth-failure"

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map(Object.entries(initial))
  return {
    get length() { return store.size },
    clear: () => store.clear(),
    getItem: key => store.get(key) ?? null,
    key: index => Array.from(store.keys())[index] ?? null,
    removeItem: key => { store.delete(key) },
    setItem: (key, value) => { store.set(key, value) },
  }
}

function documentSender(
  origin = "https://alook.ai",
  hash = "",
  cookie = "",
  embedded = true,
  sessionStorage?: Storage,
) {
  const html = rawContractInput0
  const openTag = "<script>"
  const closeTag = "</script>"
  const scriptStart = html.indexOf(openTag)
  const scriptEnd = scriptStart === -1 ? -1 : html.indexOf(closeTag, scriptStart + openTag.length)
  const script = scriptStart === -1 || scriptEnd === -1 ? undefined : html.slice(scriptStart + openTag.length, scriptEnd)
  if (!script) throw new Error("missing event document script")
  const window = {
    gtag: undefined as ((...args: unknown[]) => void) | undefined,
    dataLayer: [] as ArrayLike<unknown>[],
    frameElement: embedded ? {} : null,
    sessionStorage,
    sendProductEvent: (_input: { event: string; params: Record<string, unknown> }) => {},
    sendSignupConversion: undefined as ((destination: string) => void) | undefined,
  }
  const scripts: { src?: string; async?: boolean }[] = []
  const document = { cookie, createElement: () => ({}), head: { appendChild: (script: { src?: string; async?: boolean }) => scripts.push(script) } }
  runInNewContext(script, { window, document, location: { origin, hash }, URL })
  const bootCommands = window.dataLayer.map(command => Array.from(command))
  window.dataLayer.length = 0
  return { ...window, scripts, bootCommands }
}

describe("actual isolated product-event document", () => {
  it("declares noindex, nofollow robots metadata so /analytics-events stays out of search indexes", () => {
    expect(rawContractInput0).toContain('<meta name="robots" content="noindex, nofollow">')
  })

  it("starts Ads only for the one labeled signup with fixed fields", () => {
    const receiver = documentSender("https://alook.ai", "#signup")
    expect(receiver.scripts).toEqual([])
    receiver.sendSignupConversion?.("AW-123/private@example.com")
    receiver.sendSignupConversion?.(GOOGLE_ADS_SIGNUP_DESTINATION)
    receiver.sendSignupConversion?.(GOOGLE_ADS_SIGNUP_DESTINATION)
    const commands = receiver.dataLayer.map(command => Array.from(command))
    expect(commands[0]).toEqual(["consent", "default", { analytics_storage: "denied", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "denied" }])
    expect(commands.filter(([name]) => name === "event")).toEqual([
      ["event", "conversion", {
        page_location: "https://alook.ai/analytics/signup", page_referrer: "", page_title: "Alook", send_to: GOOGLE_ADS_SIGNUP_DESTINATION,
      }],
    ])
    expect(receiver.scripts).toEqual([{ async: true, src: `https://www.googletagmanager.com/gtag/js?id=${GOOGLE_ADS_TAG_ID}` }])
    expect(documentSender().sendSignupConversion).toBeUndefined()
  })

  it.each([
    { cookie: "other=1; alook_analytics_consent=v1.denied; session=2", embedded: true },
    { cookie: "", embedded: false },
  ])("does not load Ads from a denied or standalone signup document", ({ cookie, embedded }) => {
    const receiver = documentSender("https://alook.ai", "#signup", cookie, embedded)
    receiver.sendSignupConversion?.(GOOGLE_ADS_SIGNUP_DESTINATION)
    expect(receiver.dataLayer).toEqual([])
    expect(receiver.scripts).toEqual([])
  })

  it("accepts fixed connection and reply dimensions without forwarding private inputs", () => {
    const document = documentSender()
    document.sendProductEvent({ event: "runtime_connected", params: { surface: "private-user", connection_type: "private-machine", user_id: "private-owner" } })
    document.sendProductEvent({ event: "first_agent_reply_persisted", params: { conversation_type: "thread", channel_id: "private-channel", page_location: "https://alook.ai/c/private" } })
    document.sendProductEvent({ event: "first_agent_reply_persisted", params: { conversation_type: "private-message" } })
    const commands = document.dataLayer.map(command => Array.from(command))
    expect(commands.map(command => command[1])).toEqual(["runtime_connected", "first_agent_reply_persisted"])
    expect(commands[0][2]).toMatchObject({ surface: "community", connection_type: "local_daemon" })
    expect(commands[1][2]).toMatchObject({ surface: "community", conversation_type: "thread" })
    expect(JSON.stringify(commands)).not.toContain("private-")
    expect(JSON.stringify(commands)).not.toContain("/c/private")
  })
  it("accepts exactly the finite names while keeping fixed private-page metadata", () => {
    const document = documentSender()
    const pricing = { plan_id: "studio", cta_id: "billing_studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet" }
    const checkout = { currency: "USD", value: 20, items: [{ item_id: "studio", item_name: "Studio", price: 20, quantity: 1 }], entry_point: "billing_sheet" }
    for (const event of PRODUCT_ANALYTICS_EVENTS) document.sendProductEvent({ event, params: { private_id: "secret", page_location: "https://private.test/token", method: "private", failure_stage: "private", stage: "harness", conversation_type: "thread", cta_name: "get_started", ...(event === "desktop_download_clicked" ? { surface: "hero", platform: "macos", delivery: "direct_installer" } : {}), ...(event === "web_desktop_prompt_action" ? { action: "shown", variant: "desktop_download", platform: "macos" } : {}), ...(event === "blog_newsletter_subscribed" ? { placement: "end" } : {}), ...(event === "pricing_cta_click" ? pricing : {}), ...(event === "begin_checkout" ? checkout : {}) } })
    document.sendProductEvent({ event: "unknown", params: {} })
    const commands = document.dataLayer.map(command => Array.from(command))
    expect(commands).toHaveLength(PRODUCT_ANALYTICS_EVENTS.length)
    expect(commands.map(command => command[1])).toEqual([...PRODUCT_ANALYTICS_EVENTS])
    for (const command of commands) expect(command[2]).toEqual({ page_location: "https://alook.ai/analytics/product", page_referrer: "", page_title: "Alook", send_to: "G-STBCL8F4ZY", ...(["community_onboarding_stage_completed", "community_onboarding_skipped"].includes(String(command[1])) ? { stage: "harness" } : {}), ...(command[1] === "runtime_connected" ? { surface: "community", connection_type: "local_daemon" } : {}), ...(command[1] === "first_agent_reply_persisted" ? { surface: "community", conversation_type: "thread" } : {}), ...(command[1] === "first_human_message" ? { conversation_type: "thread" } : {}), ...(command[1] === "desktop_download_clicked" ? { surface: "hero", platform: "macos", delivery: "direct_installer" } : {}), ...(command[1] === "web_desktop_prompt_action" ? { action: "shown", variant: "desktop_download", platform: "macos" } : {}), ...(command[1] === "landing_cta_clicked" ? { cta_name: "get_started" } : {}), ...(command[1] === "blog_newsletter_subscribed" ? { placement: "end" } : {}), ...(command[1] === "pricing_cta_click" ? pricing : {}), ...(command[1] === "begin_checkout" ? checkout : {}) })
    expect(JSON.stringify(commands)).not.toContain("secret")
  })
})

it("retains the existing allowed authentication dimensions in the actual event document", () => {
  const document = documentSender()
  document.sendProductEvent({ event: "login_page_view", params: { entry_source: "invite", private_id: "secret" } })
  document.sendProductEvent({ event: "sign_up", params: { method: "email", entry_source: "web_landing" } })
  document.sendProductEvent({ event: "sign_in_success", params: { method: "google", entry_source: "desktop" } })
  document.sendProductEvent({ event: "sign_in_failed", params: { method: "github", failure_stage: "social_start", entry_source: "web_direct" } })
  document.sendProductEvent({ event: "sign_up", params: { method: "email", entry_source: "private@example.test" } })
  document.sendProductEvent({ event: "landing_cta_clicked", params: { cta_name: "get_started" } })
  expect(Array.from(document.dataLayer[0])[2]).toMatchObject({ entry_source: "invite" })
  expect(Array.from(document.dataLayer[1])[2]).toMatchObject({ method: "email", entry_source: "web_landing" })
  expect(Array.from(document.dataLayer[2])[2]).toMatchObject({ method: "google", entry_source: "desktop" })
  expect(Array.from(document.dataLayer[3])[2]).toMatchObject({ method: "github", failure_stage: "social_start", entry_source: "web_direct" })
  expect(Array.from(document.dataLayer[4])[2]).not.toHaveProperty("entry_source")
  expect(Array.from(document.dataLayer[5])[2]).toMatchObject({ cta_name: "get_started" })
  expect(JSON.stringify(document.dataLayer)).not.toContain("secret")
  expect(JSON.stringify(document.dataLayer)).not.toContain("private@example.test")
})

it("allowlists only desktop and web client_type values in the actual event document", () => {
  const document = documentSender()
  document.sendProductEvent({ event: "login_page_view", params: { client_type: "desktop" } })
  document.sendProductEvent({ event: "sign_up", params: { method: "email", client_type: "web" } })
  document.sendProductEvent({ event: "runtime_connected", params: { client_type: "desktop" } })
  document.sendProductEvent({ event: "first_human_message", params: { conversation_type: "dm", client_type: "private@example.test" } })
  document.sendProductEvent({ event: "sign_in_success", params: { method: "google", client_type: "mobile" } })
  expect(Array.from(document.dataLayer[0])[2]).toMatchObject({ client_type: "desktop" })
  expect(Array.from(document.dataLayer[1])[2]).toMatchObject({ method: "email", client_type: "web" })
  expect(Array.from(document.dataLayer[2])[2]).toMatchObject({ surface: "community", connection_type: "local_daemon", client_type: "desktop" })
  expect(Array.from(document.dataLayer[3])[2]).not.toHaveProperty("client_type")
  expect(Array.from(document.dataLayer[4])[2]).not.toHaveProperty("client_type")
  expect(JSON.stringify(document.dataLayer)).not.toContain("private@example.test")
  expect(JSON.stringify(document.dataLayer)).not.toContain("mobile")
})

it("strictly allowlists desktop_download_clicked, web_desktop_prompt_action, and first_human_message in the actual document", () => {
  const document = documentSender()
  for (const surface of DESKTOP_DOWNLOAD_SURFACES) {
    for (const platform of DESKTOP_DOWNLOAD_PLATFORMS.slice(0, 1)) {
      for (const delivery of DESKTOP_DOWNLOAD_DELIVERIES.slice(0, 1)) {
        document.sendProductEvent({ event: "desktop_download_clicked", params: { surface, platform, delivery, url: "https://private.test/token" } })
      }
    }
  }
  document.sendProductEvent({ event: "desktop_download_clicked", params: { surface: "bad", platform: "macos", delivery: "direct_installer" } })
  for (const action of WEB_DESKTOP_PROMPT_ACTIONS) {
    document.sendProductEvent({ event: "web_desktop_prompt_action", params: { action, variant: WEB_DESKTOP_PROMPT_VARIANTS[0], platform: "windows", account_id: "secret" } })
  }
  document.sendProductEvent({ event: "web_desktop_prompt_action", params: { action: "shown", variant: "bad" } })
  for (const conversation_type of FIRST_HUMAN_MESSAGE_CONVERSATION_TYPES) {
    document.sendProductEvent({ event: "first_human_message", params: { conversation_type, entry_source: AUTH_ENTRY_SOURCES[0], message_text: "secret" } })
  }
  document.sendProductEvent({ event: "first_human_message", params: { conversation_type: "private_room" } })

  const commands = document.dataLayer.map(command => Array.from(command))
  expect(commands).toHaveLength(
    DESKTOP_DOWNLOAD_SURFACES.length + WEB_DESKTOP_PROMPT_ACTIONS.length + FIRST_HUMAN_MESSAGE_CONVERSATION_TYPES.length,
  )
  expect(JSON.stringify(commands)).not.toMatch(/secret|private\.test|private_room|bad/)
})

it.each([
  { code: "PROVIDER_NOT_FOUND", status: 404 },
  { code: "INVALID_ORIGIN", status: 403 },
  { code: "INVALID_OTP", status: 400 },
  { code: "OTP_EXPIRED", status: 400 },
  { code: "access_denied" },
  { code: "state_mismatch" },
  { code: "no_code" },
  { code: "invalid_code" },
  { code: "account_not_linked" },
  { code: "signup_disabled" },
  { code: "unable_to_get_user_info" },
  { code: "email_not_found" },
  { status: 429 },
  { status: 503 },
  new TypeError("Failed to fetch"),
  new Error("private@example.test token=secret"),
])("keeps the normalized failure reason through the actual outgoing GA command: %j", error => {
  const document = documentSender()
  const params = authFailureParams(error)
  const failureStage = "status" in (error as object) || error instanceof Error ? "social_start" : "provider_callback"
  document.sendProductEvent({ event: "sign_in_failed", params: { method: "google", failure_stage: failureStage, ...params } })
  expect(Array.from(document.dataLayer[0])[2]).toMatchObject({ failure_stage: failureStage, ...params })
  expect(JSON.stringify(document.dataLayer)).not.toContain("private@example.test")
  expect(JSON.stringify(document.dataLayer)).not.toContain("token=secret")
})

it("does not trust arbitrary reason text even with an approved error code", () => {
  const document = documentSender()
  document.sendProductEvent({ event: "sign_in_failed", params: { error_code: "INVALID_OTP", error_reason: "private@example.test", http_status: "400?token=secret" } })
  expect(Array.from(document.dataLayer[0])[2]).toMatchObject({ error_code: "INVALID_OTP", error_reason: "Invalid OTP" })
  expect(JSON.stringify(document.dataLayer)).not.toContain("private@example.test")
  expect(JSON.stringify(document.dataLayer)).not.toContain("secret")
})


it.each(["http://localhost:3000", "https://preview.alook.ai", "https://alook.ai.evil.test", "http://alook.ai", "https://alook.ai:444"])("does not initialize or send the actual product document on %s", origin => {
  const document = documentSender(origin)
  document.sendProductEvent({ event: "login_page_view", params: {} })
  expect(document.gtag).toBeUndefined()
  expect(document.scripts).toEqual([])
  expect(document.dataLayer).toEqual([])
})

it("initializes only the canonical production Google SDK", () => {
  const document = documentSender()
  expect(document.gtag).toBeTypeOf("function")
  document.gtag?.("event", "queue-helper-contract")
  expect(Array.from(document.dataLayer[0])).toEqual(["event", "queue-helper-contract"])
  expect(document.scripts).toEqual([{ async: true, src: "https://www.googletagmanager.com/gtag/js?id=G-STBCL8F4ZY" }])
})

it.each(ONBOARDING_ANALYTICS_STAGES)("preserves only the approved %s stage in the actual document", stage => {
  const document = documentSender()
  for (const event of ["community_onboarding_stage_completed", "community_onboarding_skipped"]) {
    document.sendProductEvent({ event, params: { stage, private_id: "secret" } })
  }
  expect(document.dataLayer.map(command => Array.from(command)[2])).toEqual(Array(2).fill({ stage, page_location: "https://alook.ai/analytics/product", page_referrer: "", page_title: "Alook", send_to: "G-STBCL8F4ZY" }))
})

it.each([undefined, "complete", "identity", "bot", "dm", "server", "private@example.test"])("drops missing or unsupported stage %s before the actual GA command", stage => {
  const document = documentSender()
  for (const event of ["community_onboarding_stage_completed", "community_onboarding_skipped"]) document.sendProductEvent({ event, params: { stage } as Record<string, unknown> })
  expect(document.dataLayer).toEqual([])
})

it("forwards only allowlisted onboarding setup_mode and harness dimensions without private fields", () => {
  const document = documentSender()
  for (const setup_mode of ONBOARDING_SETUP_MODES) {
    document.sendProductEvent({ event: "community_onboarding_completed", params: { setup_mode, harness: ONBOARDING_HARNESS_IDS[0], private_id: "secret" } })
  }
  document.sendProductEvent({ event: "onboarding_first_message", params: { setup_mode: "agent", harness: "claude", serverId: "dm-secret" } })
  document.sendProductEvent({ event: "onboarding_first_message", params: { setup_mode: "private-mode", harness: "private-harness" } })
  expect(document.dataLayer.map(command => Array.from(command))).toEqual([
    ["event", "community_onboarding_completed", { setup_mode: "agent", harness: "claude", page_location: "https://alook.ai/analytics/product", page_referrer: "", page_title: "Alook", send_to: "G-STBCL8F4ZY" }],
    ["event", "community_onboarding_completed", { setup_mode: "manual", harness: "claude", page_location: "https://alook.ai/analytics/product", page_referrer: "", page_title: "Alook", send_to: "G-STBCL8F4ZY" }],
    ["event", "onboarding_first_message", { setup_mode: "agent", harness: "claude", page_location: "https://alook.ai/analytics/product", page_referrer: "", page_title: "Alook", send_to: "G-STBCL8F4ZY" }],
    ["event", "onboarding_first_message", { page_location: "https://alook.ai/analytics/product", page_referrer: "", page_title: "Alook", send_to: "G-STBCL8F4ZY" }],
  ])
  expect(JSON.stringify(document.dataLayer)).not.toContain("secret")
  expect(JSON.stringify(document.dataLayer)).not.toContain("private-")
})

it("rejects arbitrary CTA text in the actual document", () => {
  const document = documentSender()
  document.sendProductEvent({ event: "landing_cta_clicked", params: { cta_name: "private@example.test" } })
  expect(document.dataLayer).toEqual([])
})

it.each([
  ["/", "https://alook.ai/"],
  ["/security", "https://alook.ai/security"],
  ["/changelog", "https://alook.ai/changelog"],
  ["/tools", "https://alook.ai/tools"],
  ["/tools/agents-md-generator", "https://alook.ai/tools/agents-md-generator"],
  ["/tools/ai-agent-cost-calculator", "https://alook.ai/tools/ai-agent-cost-calculator"],
  ["/tools/claude-code-session-viewer", "https://alook.ai/tools/claude-code-session-viewer"],
  ["/tools/mcp-config-converter", "https://alook.ai/tools/mcp-config-converter"],
  ["/tools/skill-md-generator", "https://alook.ai/tools/skill-md-generator"],
  ["/discord-alternative", "https://alook.ai/discord-alternative"],
  ["/multiplayer-ai", "https://alook.ai/multiplayer-ai"],
  ["/chatgpt-group-chat", "https://alook.ai/chatgpt-group-chat"],
  ["/claude-group-chat", "https://alook.ai/claude-group-chat"],
  ["/ai-team-chat", "https://alook.ai/ai-team-chat"],
  ["/slack-alternative", "https://alook.ai/slack-alternative"],
  ["/zh-cn", "https://alook.ai/zh-cn"],
  ["/zh-tw/solutions", "https://alook.ai/zh-tw/solutions"],
  ["/ja/multiplayer-ai", "https://alook.ai/ja/multiplayer-ai"],
  ["/ko/pricing", "https://alook.ai/ko/pricing"],
  ["/blog/introducing-alook", "https://alook.ai/blog/introducing-alook"],
  ["/blog/post?token=private", "https://alook.ai/analytics/product"],
  ["/zh-cn/c/private", "https://alook.ai/analytics/product"],
  ["/ja/sign-in", "https://alook.ai/analytics/product"],
  ["/zh-cn/blog", "https://alook.ai/analytics/product"],
  ["/c/private", "https://alook.ai/analytics/product"],
])("uses only a public source path for a handed-off landing CTA %s", (source_path, page_location) => {
  const document = documentSender()
  document.sendProductEvent({ event: "landing_cta_clicked", params: { cta_name: "get_started", source_path } })
  expect(Array.from(document.dataLayer[0])[2]).toEqual({ cta_name: "get_started", page_location, page_referrer: "", page_title: "Alook", send_to: "G-STBCL8F4ZY" })
})

it.each(LANDING_CTA_NAMES)("accepts the existing finite CTA %s", cta_name => {
  const document = documentSender()
  document.sendProductEvent({ event: "landing_cta_clicked", params: { cta_name } })
  expect(Array.from(document.dataLayer[0])[2]).toMatchObject({ cta_name })
})

it.each(["end"] as const)("accepts finite newsletter placement %s and public source_path", placement => {
  const document = documentSender()
  document.sendProductEvent({ event: "blog_newsletter_subscribed", params: { placement, source_path: "/blog/introducing-alook", email: "private@example.test" } })
  expect(Array.from(document.dataLayer[0])[2]).toEqual({
    placement,
    page_location: "https://alook.ai/blog/introducing-alook",
    page_referrer: "",
    page_title: "Alook",
    send_to: "G-STBCL8F4ZY",
  })
  expect(JSON.stringify(document.dataLayer)).not.toContain("private@example.test")
})

it("rejects arbitrary newsletter placement in the actual document", () => {
  const document = documentSender()
  document.sendProductEvent({ event: "blog_newsletter_subscribed", params: { placement: "private@example.test" } })
  expect(document.dataLayer).toEqual([])
})

it("canonicalizes billing fields in the real receiver without identifiers or mutable labels", () => {
  const document = documentSender()
  document.sendProductEvent({ event: "begin_checkout", params: { currency: "usd", value: 20, items: [{ item_id: "studio", item_name: "private@example.test", price: 20, quantity: 1, token: "private-token" }], entry_point: "billing_sheet", user_id: "private-owner", page_location: "https://alook.ai/c/private" } })
  const command = Array.from(document.dataLayer[0])
  expect(command).toEqual(["event", "begin_checkout", { currency: "USD", value: 20, items: [{ item_id: "studio", item_name: "Studio", price: 20, quantity: 1 }], entry_point: "billing_sheet", page_location: "https://alook.ai/analytics/product", page_referrer: "", page_title: "Alook", send_to: "G-STBCL8F4ZY" }])
})

it.each([
  { value: -1 }, { value: Number.NaN }, { value: "20" }, { currency: "private-token" },
  { entry_point: "private-channel" }, { items: [{ item_id: "private-plan", price: 20, quantity: 1 }] },
  { items: [{ item_id: "studio", price: 19, quantity: 1 }] }, { items: [{ item_id: "studio", price: 20, quantity: 2 }] },
])("drops invalid checkout data in the actual receiver: %j", invalid => {
  const document = documentSender()
  document.sendProductEvent({ event: "begin_checkout", params: { currency: "USD", value: 20, items: [{ item_id: "studio", price: 20, quantity: 1 }], entry_point: "billing_sheet", ...invalid } })
  expect(document.dataLayer).toEqual([])
})

it.each([
  { plan_id: "private-plan" }, { cta_id: "pricing_studio" }, { cta_action: "private-action" },
  { auth_state: "private-owner" }, { current_plan: "private-plan" }, { entry_point: "private-channel" },
])("drops invalid pricing dimensions in the actual receiver: %j", invalid => {
  const document = documentSender()
  document.sendProductEvent({ event: "pricing_cta_click", params: { plan_id: "studio", cta_id: "billing_studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet", ...invalid } })
  expect(document.dataLayer).toEqual([])
})

describe("missed landing page_view attribution replay", () => {
  it("replays a single sanitized landing page_view before product events when _ga_STBCL8F4ZY is absent and clears storage", () => {
    const storage = createMemoryStorage({
      "alook:landing-attribution": JSON.stringify({
        pageLocation: "https://alook.ai/discord-alternative?gclid=Gcl_1&utm_source=google&utm_medium=cpc&token=secret#frag",
        pageReferrer: "https://www.google.com/search?q=private",
        expiresAt: Date.now() + 60_000,
      }),
    })
    const receiver = documentSender("https://alook.ai", "", "", true, storage)
    expect(storage.getItem("alook:landing-attribution")).toBeNull()
    expect(receiver.bootCommands[2]).toEqual([
      "config",
      "G-STBCL8F4ZY",
      {
        send_page_view: false,
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
        page_location: "https://alook.ai/discord-alternative?gclid=Gcl_1&utm_source=google&utm_medium=cpc",
        page_referrer: "https://www.google.com/search",
        page_title: "Alook",
      },
    ])
    expect(receiver.bootCommands[3]).toEqual([
      "event",
      "page_view",
      {
        page_location: "https://alook.ai/discord-alternative?gclid=Gcl_1&utm_source=google&utm_medium=cpc",
        page_referrer: "https://www.google.com/search",
        page_title: "Alook",
        send_to: "G-STBCL8F4ZY",
      },
    ])
    expect(JSON.stringify(receiver.bootCommands)).not.toMatch(/secret|frag|private/)

    receiver.sendProductEvent({ event: "landing_cta_clicked", params: { cta_name: "get_started", source_path: "/discord-alternative" } })
    receiver.sendProductEvent({ event: "login_page_view", params: {} })
    receiver.sendProductEvent({ event: "sign_up", params: { method: "google" } })
    expect(receiver.dataLayer.map(command => Array.from(command)[1])).toEqual(["landing_cta_clicked", "login_page_view", "sign_up"])

    const second = documentSender("https://alook.ai", "", "", true, storage)
    expect(second.bootCommands.filter(command => command[0] === "event")).toEqual([])

    const localizedStorage = createMemoryStorage({
      "alook:landing-attribution": JSON.stringify({
        pageLocation: "https://alook.ai/ja/multiplayer-ai?gclid=Gcl_ja&utm_source=google&secret=drop",
        pageReferrer: "https://alook.ai/zh-cn/solutions?token=drop",
        expiresAt: Date.now() + 60_000,
      }),
    })
    const localizedReceiver = documentSender("https://alook.ai", "", "", true, localizedStorage)
    expect(localizedReceiver.bootCommands[3]).toEqual([
      "event",
      "page_view",
      {
        page_location: "https://alook.ai/ja/multiplayer-ai?gclid=Gcl_ja&utm_source=google",
        page_referrer: "https://alook.ai/zh-cn/solutions",
        page_title: "Alook",
        send_to: "G-STBCL8F4ZY",
      },
    ])
  })

  it("skips landing page_view replay and clears storage when _ga_STBCL8F4ZY session cookie is already present", () => {
    const storage = createMemoryStorage({
      "alook:landing-attribution": JSON.stringify({
        pageLocation: "https://alook.ai/?utm_source=google",
        pageReferrer: "https://www.google.com/",
        expiresAt: Date.now() + 60_000,
      }),
    })
    const receiver = documentSender("https://alook.ai", "", "_ga=GA1.1.1.2; _ga_STBCL8F4ZY=GS2.1.s1734000000$o1$g0", true, storage)
    expect(storage.getItem("alook:landing-attribution")).toBeNull()
    expect(receiver.bootCommands[2]).toEqual([
      "config",
      "G-STBCL8F4ZY",
      {
        send_page_view: false,
        allow_google_signals: false,
        allow_ad_personalization_signals: false,
        page_location: "https://alook.ai/analytics/product",
        page_referrer: "",
        page_title: "Alook",
      },
    ])
    expect(receiver.bootCommands.filter(command => command[0] === "event")).toEqual([])
  })

  it("does not initialize GA4 or replay when alook_analytics_consent=v1.denied is set", () => {
    const storage = createMemoryStorage({
      "alook:landing-attribution": JSON.stringify({
        pageLocation: "https://alook.ai/?utm_source=google",
        pageReferrer: "https://www.google.com/",
        expiresAt: Date.now() + 60_000,
      }),
    })
    const receiver = documentSender("https://alook.ai", "", "alook_analytics_consent=v1.denied", true, storage)
    expect(storage.getItem("alook:landing-attribution")).toBeNull()
    expect(receiver.bootCommands).toEqual([])
    expect(receiver.scripts).toEqual([])
  })

  it.each([
    ["expired", JSON.stringify({ pageLocation: "https://alook.ai/", pageReferrer: "", expiresAt: Date.now() - 1 })],
    ["private path", JSON.stringify({ pageLocation: "https://alook.ai/c/private", pageReferrer: "", expiresAt: Date.now() + 60_000 })],
    ["sign-in path", JSON.stringify({ pageLocation: "https://alook.ai/sign-in", pageReferrer: "", expiresAt: Date.now() + 60_000 })],
    [
      "localized private path",
      JSON.stringify({
        pageLocation: "https://alook.ai/zh-cn/c/me",
        pageReferrer: "",
        expiresAt: Date.now() + 60_000,
      }),
    ],
    [
      "localized sign-in path",
      JSON.stringify({
        pageLocation: "https://alook.ai/ja/sign-in",
        pageReferrer: "",
        expiresAt: Date.now() + 60_000,
      }),
    ],
    ["templates path", JSON.stringify({ pageLocation: "https://alook.ai/templates", pageReferrer: "", expiresAt: Date.now() + 60_000 })],
    ["foreign origin", JSON.stringify({ pageLocation: "https://evil.example/?utm_source=google", pageReferrer: "", expiresAt: Date.now() + 60_000 })],
    ["malformed JSON", "{not-json"],
  ])("drops invalid %s landing attribution without replaying page_view", (_label, payload) => {
    const storage = createMemoryStorage({ "alook:landing-attribution": payload })
    const receiver = documentSender("https://alook.ai", "", "", true, storage)
    expect(storage.getItem("alook:landing-attribution")).toBeNull()
    expect(receiver.bootCommands.filter(command => command[0] === "event")).toEqual([])
    expect(receiver.bootCommands[2]?.[2]).toMatchObject({
      page_location: "https://alook.ai/analytics/product",
      page_referrer: "",
    })
  })

  it("strips private internal referrers during replay and never replays standalone", () => {
    const storage = createMemoryStorage({
      "alook:landing-attribution": JSON.stringify({
        pageLocation: "https://alook.ai/compare/alook-vs-myclaw?utm_source=github",
        pageReferrer: "https://alook.ai/c/private?token=secret",
        expiresAt: Date.now() + 60_000,
      }),
    })
    const receiver = documentSender("https://alook.ai", "", "", true, storage)
    expect(receiver.bootCommands[3]).toEqual([
      "event",
      "page_view",
      {
        page_location: "https://alook.ai/compare/alook-vs-myclaw?utm_source=github",
        page_referrer: "",
        page_title: "Alook",
        send_to: "G-STBCL8F4ZY",
      },
    ])

    const standaloneStorage = createMemoryStorage({
      "alook:landing-attribution": JSON.stringify({
        pageLocation: "https://alook.ai/?utm_source=google",
        pageReferrer: "https://www.google.com/",
        expiresAt: Date.now() + 60_000,
      }),
    })
    const standalone = documentSender("https://alook.ai", "", "", false, standaloneStorage)
    expect(standalone.bootCommands.filter(command => command[0] === "event")).toEqual([])
  })
})
