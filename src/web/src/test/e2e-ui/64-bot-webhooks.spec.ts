import { createHmac } from "node:crypto"
import {
  EMAIL_CONNECTOR_CAPABILITY,
  EMAIL_OAUTH_CAPABILITY,
  IM_CONNECTOR_CAPABILITY,
} from "@alook/shared"
import { expect, test } from "./_fixtures/case-fixture"
import { gotoAfterUserWsAuth } from "./_fixtures/actions"
import { tid } from "./_fixtures/testids"
import { connectMachine } from "./_fixtures/community-machine"
import { prepareCase } from "./_fixtures/bot-profile-audit"

function signGitHubBody(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`
}

function signSlackBody(secret: string, timestamp: string, body: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`
}

test("My Bots Triggers sheet separates IM and Webhooks tabs, delivers signed GitHub event to bot WS, and supports test, pause, reset link, delete, and mobile viewport", async ({ caseActors, caseResources }) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice"])
  const { asUser } = actors
  const { headersFor, pairMachine, createBot } = await prepareCase(actors, caseResources)

  const suffix = Date.now().toString(36)
  const { credential, machineId } = await pairMachine()
  const machine = connectMachine(credential, caseResources, { machineId, headers: headersFor("alice") })
  await machine.opened

  const receivedAgentEvents: Array<{ type: string; agentId?: string; launchId?: string; prompt?: string }> = []
  machine.socket.on("message", (raw) => {
    const frame = JSON.parse(String(raw)) as { type: string; agentId?: string; launchId?: string; prompt?: string }
    if (frame.type === "agent:event") {
      receivedAgentEvents.push(frame)
    }
  })

  const botName = `Trigger Bot ${suffix}`
  const botId = await createBot(machineId, botName)
  // Drain the automatic bot-creation greeting wake so downstream assertions isolate webhook events.
  await expect.poll(() => receivedAgentEvents.filter((ev) => ev.agentId === botId).length).toBe(1)
  expect(receivedAgentEvents[0]?.prompt).toContain("just created you on Alook")
  expect(receivedAgentEvents[0]?.prompt).toContain('$ALOOK_CLI message send --target "/.dm/')
  receivedAgentEvents.length = 0

  const alice = await asUser("alice")
  await alice.page.setViewportSize({ width: 1280, height: 800 })
  await gotoAfterUserWsAuth(alice.page, "/c/me/bots")

  const botCard = alice.page.locator('[data-shell="cassette"]').filter({ hasText: botName }).first()
  await expect(botCard).toBeVisible()
  await botCard.getByRole("button", { name: "Bot actions" }).click()
  await alice.page.getByTestId(tid.botWebhooksMenu(botId)).click()

  const sheet = alice.page.getByTestId(tid.botWebhooksSheet)
  await expect(sheet).toBeVisible()
  await expect(sheet.getByText("Connect a messaging platform")).toBeVisible()

  await sheet.getByTestId(tid.botTriggersTab("webhook")).click()
  await expect(sheet.getByText("Connect an app")).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("github"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("stripe"))).toBeVisible()
  await sheet.getByRole("button", { name: /More apps/i }).click()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("openai"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("generic"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("slack"))).not.toBeVisible()

  await sheet.getByTestId(tid.botWebhookProviderSelect("generic")).click()
  await expect(sheet.getByText("New Custom app trigger")).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookRequireSecret)).toBeVisible()
  await sheet.getByTestId(tid.botWebhookChangeProvider).click()

  await sheet.getByTestId(tid.botWebhookProviderSelect("github")).click()
  await expect(sheet.getByText("New GitHub trigger")).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookRequireSecret)).not.toBeVisible()
  await sheet.getByTestId(tid.botWebhookEventFilterToggle).click()
  await sheet.getByTestId(tid.botWebhookNameInput).fill(`alook CI ${suffix}`)
  await sheet.getByTestId(tid.botWebhookEventFilterInput).fill("workflow_run.completed")
  const createResponsePromise = alice.page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/community/bots/${botId}/webhooks`,
  )
  await sheet.getByTestId(tid.botWebhookSubmit).click()
  const createResponse = await createResponsePromise
  expect(createResponse.status()).toBe(201)
  const createdBody = (await createResponse.json()) as { webhook: { id: string; eventFilter: string[] | null } }
  expect(createdBody.webhook.eventFilter).toEqual(["workflow_run.completed"])
  const webhookId = createdBody.webhook.id

  const credsPanel = sheet.getByTestId(tid.botWebhookCredentialsPanel)
  await expect(credsPanel).toBeVisible()
  const webhookUrl = await credsPanel.getByTestId(tid.botWebhookUrlValue).inputValue()
  const signingSecret = await credsPanel.getByTestId(tid.botWebhookSecretValue).inputValue()
  expect(webhookUrl).toContain("/api/webhooks/bot/")
  expect(signingSecret.length).toBeGreaterThan(10)

  const inProgressPayload = JSON.stringify({
    action: "in_progress",
    repository: { full_name: "alookai/alook" },
    sender: { login: "gusye" },
    workflow_run: {
      id: 42001,
      name: "CI",
      status: "in_progress",
      conclusion: null,
      head_branch: "feat/bot-webhooks",
      head_sha: "abcdef1234567890",
      html_url: "https://github.com/alookai/alook/actions/runs/42001",
      pull_requests: [{ number: 1495 }],
    },
  })
  const filteredResponse = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "workflow_run",
      "X-GitHub-Delivery": `gh-delivery-in-progress-${suffix}`,
      "X-Hub-Signature-256": signGitHubBody(signingSecret, inProgressPayload),
    },
    body: inProgressPayload,
  })
  expect(filteredResponse.status).toBe(200)
  expect(await filteredResponse.json()).toEqual({ ok: true, ignored: "event_filtered" })

  const payload = JSON.stringify({
    action: "completed",
    repository: { full_name: "alookai/alook" },
    sender: { login: "gusye" },
    workflow_run: {
      id: 42001,
      name: "CI",
      status: "completed",
      conclusion: "failure",
      head_branch: "feat/bot-webhooks",
      head_sha: "abcdef1234567890",
      html_url: "https://github.com/alookai/alook/actions/runs/42001",
      pull_requests: [{ number: 1495 }],
    },
  })
  const deliveryHeader = `gh-delivery-${suffix}`
  const ingestResponse = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "workflow_run",
      "X-GitHub-Delivery": deliveryHeader,
      "X-Hub-Signature-256": signGitHubBody(signingSecret, payload),
    },
    body: payload,
  })
  expect(ingestResponse.status).toBe(202)
  const ingestJson = (await ingestResponse.json()) as { ok: boolean; queued?: boolean; deliveryId?: string }
  expect(ingestJson).toMatchObject({ ok: true, queued: true })
  expect(typeof ingestJson.deliveryId).toBe("string")

  await expect.poll(() => receivedAgentEvents.filter((ev) => ev.agentId === botId).length).toBe(1)
  expect(receivedAgentEvents[0]?.prompt).toContain("[External Webhook Notification]")
  expect(receivedAgentEvents[0]?.prompt).toContain("alookai/alook")

  await expect
    .poll(async () => {
      const duplicateResponse = await fetch(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "workflow_run",
          "X-GitHub-Delivery": deliveryHeader,
          "X-Hub-Signature-256": signGitHubBody(signingSecret, payload),
        },
        body: payload,
      })
      const body = (await duplicateResponse.json()) as { ok?: boolean; duplicate?: boolean; queued?: boolean }
      return { status: duplicateResponse.status, ok: body.ok, duplicate: body.duplicate }
    })
    .toEqual({ status: 200, ok: true, duplicate: true })
  expect(receivedAgentEvents.filter((ev) => ev.agentId === botId)).toHaveLength(1)

  await credsPanel.getByRole("button", { name: "Done" }).click()
  await alice.page.getByRole("button", { name: "I've saved them" }).click()
  await expect(credsPanel).not.toBeVisible()

  const webhookRow = sheet.getByTestId(tid.botWebhookCard(webhookId))
  await expect(webhookRow).toBeVisible()
  await expect(webhookRow.getByTestId(tid.botWebhookEventFilters(webhookId))).toContainText("workflow_run.completed")

  await sheet.getByTestId(tid.botWebhookEdit(webhookId)).click()
  await sheet.getByTestId(tid.botWebhookEventFilterToggle).click()
  await expect(sheet.getByTestId(tid.botWebhookEventFilterInput)).toHaveValue("workflow_run.completed")
  await sheet.getByRole("button", { name: "Cancel" }).click()

  await sheet.getByTestId(tid.botWebhookDeliveriesToggle(webhookId)).click()
  await expect(sheet.getByText(/alookai\/alook: CI failure/)).toBeVisible()

  await sheet.getByTestId(tid.botWebhookTest(webhookId)).click()
  await expect.poll(() => receivedAgentEvents.filter((ev) => ev.agentId === botId).length).toBe(2)

  await sheet.getByTestId(tid.botWebhookToggle(webhookId)).click()
  await expect(webhookRow.getByText("Paused")).toBeVisible()
  const pausedResponse = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "workflow_run",
      "X-GitHub-Delivery": `gh-delivery-paused-${suffix}`,
      "X-Hub-Signature-256": signGitHubBody(signingSecret, payload),
    },
    body: payload,
  })
  expect(pausedResponse.status).toBe(200)
  expect(await pausedResponse.json()).toMatchObject({ ok: true, ignored: "disabled" })

  await sheet.getByTestId(tid.botWebhookRotate(webhookId)).click()
  await alice.page.getByRole("button", { name: "Reset link" }).click()
  await expect(credsPanel).toBeVisible()
  const rotatedUrl = await credsPanel.getByTestId(tid.botWebhookUrlValue).inputValue()
  expect(rotatedUrl).not.toBe(webhookUrl)

  const staleResponse = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  expect(staleResponse.status).toBe(404)

  await credsPanel.getByRole("button", { name: "Done" }).click()
  await alice.page.getByRole("button", { name: "I've saved them" }).click()

  await alice.page.setViewportSize({ width: 390, height: 844 })
  const overflow = await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)

  await sheet.getByTestId(tid.botWebhookDelete(webhookId)).click()
  await alice.page.getByRole("button", { name: "Delete trigger" }).click()
  await expect(sheet.getByText("Connect an app")).toBeVisible()

  await alice.page.setViewportSize({ width: 1280, height: 800 })
  await sheet.getByRole("button", { name: "Close" }).click()
  await expect(sheet).not.toBeVisible()
  await botCard.getByRole("button", { name: "Bot actions" }).click()
  await alice.page.getByRole("menuitem", { name: "View activity" }).click()
  await expect(
    alice.page.getByRole("button", {
      name: `Triggered by GitHub · alook CI ${suffix} — alookai/alook: CI failure (#1495)`,
    }),
  ).toBeVisible()
  await expect(
    alice.page.getByRole("button", {
      name: `Triggered by GitHub · alook CI ${suffix} — Test notification for alook CI ${suffix}`,
    }),
  ).toBeVisible()
})

test("IM Triggers support Slack allowlist -> one-click Allow -> NDJSON wake -> Activity Log and WeChat live QR WS flow", async ({ caseActors, caseResources }) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice"])
  const { asUser } = actors
  const { headersFor, pairMachine, createBot } = await prepareCase(actors, caseResources)

  const suffix = Date.now().toString(36)
  const { credential, machineId } = await pairMachine()
  const machine = connectMachine(credential, caseResources, {
    machineId,
    headers: headersFor("alice"),
    capabilities: [IM_CONNECTOR_CAPABILITY],
  })
  await machine.opened

  const receivedAgentEvents: Array<{ type: string; agentId?: string; launchId?: string; prompt?: string }> = []
  let activeQrTrigger: { botId: string; triggerId: string; sessionId: string } | null = null
  machine.socket.on("message", (raw) => {
    const frame = JSON.parse(String(raw)) as {
      type: string
      agentId?: string
      launchId?: string
      prompt?: string
      requestId?: string
      botId?: string
      triggerId?: string
      provider?: string
    }
    if (frame.type === "agent:event") {
      receivedAgentEvents.push(frame)
    }
    if (frame.type === "im:qr_start" && frame.botId && frame.triggerId && frame.requestId) {
      const sessionId = `qr_e2e_${suffix}`
      activeQrTrigger = { botId: frame.botId, triggerId: frame.triggerId, sessionId }
      machine.socket.send(
        JSON.stringify({
          type: "im_status",
          requestId: frame.requestId,
          botId: frame.botId,
          triggerId: frame.triggerId,
          provider: "wechat",
          status: "pending",
          sessionId,
          qrUrl: `https://liteapp.weixin.qq.com/qr/${sessionId}`,
          expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        }),
      )
    }
  })

  const botName = `IM Bot ${suffix}`
  const botId = await createBot(machineId, botName)
  // Drain the automatic bot-creation greeting wake so downstream assertions isolate IM events.
  await expect.poll(() => receivedAgentEvents.filter((ev) => ev.agentId === botId).length).toBe(1)
  receivedAgentEvents.length = 0

  const alice = await asUser("alice")
  await alice.page.setViewportSize({ width: 1280, height: 800 })
  await gotoAfterUserWsAuth(alice.page, "/c/me/bots")

  const botCard = alice.page.locator('[data-shell="cassette"]').filter({ hasText: botName }).first()
  await expect(botCard).toBeVisible()
  await botCard.getByRole("button", { name: "Bot actions" }).click()
  await alice.page.getByTestId(tid.botWebhooksMenu(botId)).click()

  const sheet = alice.page.getByTestId(tid.botWebhooksSheet)
  await expect(sheet).toBeVisible()
  await expect(sheet.getByText("Connect a messaging platform")).toBeVisible()

  // 1) Connect bidirectional Slack IM trigger.
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("telegram"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("feishu"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("lark"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("slack"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookProviderSelect("wechat"))).toBeVisible()

  await sheet.getByTestId(tid.botWebhookProviderSelect("slack")).click()
  await sheet.getByRole("button", { name: /Access & name/i }).click()
  await sheet.getByTestId(tid.botWebhookNameInput).fill(`Team Slack ${suffix}`)
  const slackSigningSecret = `slack_secret_${suffix}_123456`
  await sheet.getByTestId(tid.botWebhookExternalSecretInput).fill(slackSigningSecret)
  await sheet.getByTestId(tid.botImBotTokenInput).fill(`xoxb-test-${suffix}`)

  const createSlackPromise = alice.page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/community/bots/${botId}/webhooks`,
  )
  await sheet.getByTestId(tid.botWebhookSubmit).click()
  const createSlackRes = await createSlackPromise
  expect(createSlackRes.status()).toBe(201)
  const createdSlack = (await createSlackRes.json()) as {
    webhook: { id: string; pairingCode: string | null; connectionStatus: string }
  }
  const slackTriggerId = createdSlack.webhook.id
  expect(createdSlack.webhook.connectionStatus).toBe("pairing_required")
  expect(createdSlack.webhook.pairingCode).toMatch(/^\d{6}$/)
  const slackPairingCode = createdSlack.webhook.pairingCode!

  const credsPanel = sheet.getByTestId(tid.botWebhookCredentialsPanel)
  await expect(credsPanel).toBeVisible()
  const slackUrl = await credsPanel.getByTestId(tid.botWebhookUrlValue).inputValue()
  expect(slackUrl).toContain("/api/webhooks/bot/")
  await expect(credsPanel.getByTestId(tid.botImPairingPanel)).toBeVisible()
  await expect(credsPanel.getByTestId(tid.botImPairingCode)).toContainText(
    `${slackPairingCode.slice(0, 3)} ${slackPairingCode.slice(3)}`,
  )
  await expect(credsPanel.getByTestId(tid.botWebhookTest(slackTriggerId))).not.toBeVisible()

  // 2) Signed Slack URL verification handshake.
  const challengeTs = String(Math.floor(Date.now() / 1000))
  const challengeBody = JSON.stringify({ type: "url_verification", challenge: `chal_${suffix}` })
  const challengeRes = await fetch(slackUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-slack-request-timestamp": challengeTs,
      "x-slack-signature": signSlackBody(slackSigningSecret, challengeTs, challengeBody),
    },
    body: challengeBody,
  })
  expect(challengeRes.status).toBe(200)
  expect(await challengeRes.json()).toEqual({ challenge: `chal_${suffix}` })

  // 3a) Owner sends the 6-digit pairing code in Slack -> auto-paired without waking Bot AI.
  const pairTs = String(Math.floor(Date.now() / 1000))
  const pairBody = JSON.stringify({
    type: "event_callback",
    event_id: `Ev_pair_${suffix}`,
    event_time: Number(pairTs),
    event: {
      type: "message",
      channel_type: "im",
      channel: "D_IM_01",
      user: "U_OWNER_IM",
      text: slackPairingCode,
      ts: `${pairTs}.000050`,
    },
  })
  const pairRes = await fetch(slackUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-slack-request-timestamp": pairTs,
      "x-slack-signature": signSlackBody(slackSigningSecret, pairTs, pairBody),
    },
    body: pairBody,
  })
  expect(pairRes.status).toBe(200)
  expect(await pairRes.json()).toEqual({ ok: true, paired: true, senderId: "U_OWNER_IM" })
  expect(receivedAgentEvents.filter((ev) => ev.agentId === botId)).toHaveLength(0)
  await expect(credsPanel.getByText("Account verified")).toBeVisible({ timeout: 10_000 })

  // 3b) Another unknown Slack sender (teammate) is blocked by allowlist and can be added via History Allow.
  const blockedTs = String(Math.floor(Date.now() / 1000))
  const blockedBody = JSON.stringify({
    type: "event_callback",
    event_id: `Ev_block_${suffix}`,
    event_time: Number(blockedTs),
    event: {
      type: "message",
      channel_type: "im",
      channel: "D_IM_01",
      user: "U_ALICE_IM",
      text: "Hello from stranger",
      ts: `${blockedTs}.000100`,
    },
  })
  const blockedRes = await fetch(slackUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-slack-request-timestamp": blockedTs,
      "x-slack-signature": signSlackBody(slackSigningSecret, blockedTs, blockedBody),
    },
    body: blockedBody,
  })
  expect(blockedRes.status).toBe(200)
  expect(await blockedRes.json()).toEqual({ ok: true, blocked: "sender_not_allowed" })
  expect(receivedAgentEvents.filter((ev) => ev.agentId === botId)).toHaveLength(0)

  // Dismiss reveal panel, expand Slack History, and one-click Allow U_ALICE_IM.
  await credsPanel.getByRole("button", { name: "Done" }).click()
  await alice.page.getByRole("button", { name: "I've saved it" }).click()
  await expect(credsPanel).not.toBeVisible()

  const slackCard = sheet.getByTestId(tid.botWebhookCard(slackTriggerId))
  await expect(slackCard).toBeVisible()
  await expect(sheet.getByTestId(tid.botWebhookTest(slackTriggerId))).not.toBeVisible()
  await sheet.getByTestId(tid.botWebhookDeliveriesToggle(slackTriggerId)).click()
  await expect(sheet.getByText(/Hello from stranger/)).toBeVisible()
  const allowButton = sheet.getByRole("button", { name: "Allow" }).first()
  await expect(allowButton).toBeVisible()
  const allowResPromise = alice.page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/community/bots/${botId}/webhooks/${slackTriggerId}/allow-sender`,
  )
  await allowButton.click()
  expect((await allowResPromise).status()).toBe(200)

  // 4) Next Slack DM from U_ALICE_IM wakes bot with compact single-line JSON.
  const okTs = String(Math.floor(Date.now() / 1000))
  const okBody = JSON.stringify({
    type: "event_callback",
    event_id: `Ev_ok_${suffix}`,
    event_time: Number(okTs),
    event: {
      type: "message",
      channel_type: "im",
      channel: "D_IM_01",
      user: "U_ALICE_IM",
      text: "Ship IM triggers?",
      ts: `${okTs}.000200`,
    },
  })
  const okRes = await fetch(slackUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-slack-request-timestamp": okTs,
      "x-slack-signature": signSlackBody(slackSigningSecret, okTs, okBody),
    },
    body: okBody,
  })
  expect(okRes.status).toBe(202)
  expect(await okRes.json()).toMatchObject({ ok: true, queued: true })

  await expect.poll(() => receivedAgentEvents.filter((ev) => ev.agentId === botId).length).toBe(1)
  const wakePrompt = receivedAgentEvents[0]?.prompt ?? ""
  expect(wakePrompt).not.toContain("\n")
  const imLine = JSON.parse(wakePrompt) as {
    kind: string
    platform: string
    ref: string
    sender: { id: string }
    text: string
  }
  expect(imLine.kind).toBe("im")
  expect(imLine.platform).toBe("slack")
  expect(imLine.ref).toMatch(/^ext_sl_/)
  expect(imLine.sender.id).toBe("U_ALICE_IM")
  expect(imLine.text).toBe("Ship IM triggers?")

  // 5) Create WeChat IM trigger -> live QR WS roundtrip -> SVG QR -> confirmed via WS push.
  await sheet.getByTestId(tid.botWebhooksCreateOpen).click()
  await sheet.getByTestId(tid.botWebhookProviderSelect("wechat")).click()
  await sheet.getByRole("button", { name: /Access & name/i }).click()
  await sheet.getByTestId(tid.botWebhookNameInput).fill(`Personal WeChat ${suffix}`)
  await sheet.getByTestId(tid.botWebhookSubmit).click()

  await expect(sheet.getByTestId(tid.botImQrPanel)).toBeVisible()
  await expect(sheet.getByTestId(tid.botImQrSvg)).toBeVisible()
  await expect.poll(() => activeQrTrigger).not.toBeNull()

  machine.socket.send(
    JSON.stringify({
      type: "im_status",
      botId: activeQrTrigger!.botId,
      triggerId: activeQrTrigger!.triggerId,
      provider: "wechat",
      status: "confirmed",
      sessionId: activeQrTrigger!.sessionId,
      botAccountLabel: `wx_${suffix}@im.bot`,
    }),
  )
  await expect(sheet.getByText(`wx_${suffix}@im.bot`)).toBeVisible()
  await sheet.getByRole("button", { name: "Done" }).click()

  // Mobile 390px overflow check on IM tab with Slack + WeChat connected.
  await alice.page.setViewportSize({ width: 390, height: 844 })
  const overflow = await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)

  // 6) Verify Slack IM wake row in Bot Activity Log.
  await alice.page.setViewportSize({ width: 1280, height: 800 })
  await sheet.getByRole("button", { name: "Close" }).click()
  await expect(sheet).not.toBeVisible()
  await botCard.getByRole("button", { name: "Bot actions" }).click()
  await alice.page.getByRole("menuitem", { name: "View activity" }).click()
  await expect(
    alice.page.getByRole("button", {
      name: /Slack · DM · U_ALICE_IM — Ship IM triggers\?/,
    }),
  ).toBeVisible()
})

test("Gmail triggers gate OAuth/replyMode when disabled and keep Reconnect on WS session_expired", async ({
  caseActors,
  caseResources,
}) => {
  test.setTimeout(180_000)

  const actors = await caseActors(["alice"])
  const { asUser } = actors
  const { headersFor, pairMachine, createBot } = await prepareCase(actors, caseResources)

  const suffix = Date.now().toString(36)
  const { credential, machineId } = await pairMachine()
  const machine = connectMachine(credential, caseResources, {
    machineId,
    headers: headersFor("alice"),
    capabilities: [IM_CONNECTOR_CAPABILITY, EMAIL_CONNECTOR_CAPABILITY, EMAIL_OAUTH_CAPABILITY],
  })
  await machine.opened

  machine.socket.on("message", (raw) => {
    const frame = JSON.parse(String(raw)) as {
      type: string
      requestId?: string
      botId?: string
      triggerId?: string
      accountEmail?: string
    }
    if (frame.type === "email:connect" && frame.requestId && frame.botId && frame.triggerId && frame.accountEmail) {
      machine.socket.send(
        JSON.stringify({
          type: "email:connect_result",
          requestId: frame.requestId,
          botId: frame.botId,
          triggerId: frame.triggerId,
          provider: "gmail",
          ok: true,
          accountEmail: frame.accountEmail,
          status: "connected",
        }),
      )
    }
  })

  const botName = `Gmail Bot ${suffix}`
  const botId = await createBot(machineId, botName)

  const alice = await asUser("alice")
  await alice.page.setViewportSize({ width: 1280, height: 800 })
  await gotoAfterUserWsAuth(alice.page, "/c/me/bots")

  const botCard = alice.page.locator('[data-shell="cassette"]').filter({ hasText: botName }).first()
  await expect(botCard).toBeVisible()
  await botCard.getByRole("button", { name: "Bot actions" }).click()
  await alice.page.getByTestId(tid.botWebhooksMenu(botId)).click()

  const sheet = alice.page.getByTestId(tid.botWebhooksSheet)
  await expect(sheet).toBeVisible()

  // Scenario A: prod default gmailOAuthEnabled=false -> zero OAuth buttons, original App Password + outboundPolicy
  await sheet.getByTestId(tid.botTriggersTab("email")).click()
  await sheet.getByTestId(tid.botWebhookProviderSelect("gmail")).click()
  await expect(sheet.getByRole("button", { name: /Continue with Google/i })).toHaveCount(0)
  await expect(sheet.getByTestId(tid.botEmailReplyMode("draft_only"))).toHaveCount(0)
  await expect(sheet.getByTestId(tid.botEmailOutboundPolicy("approval_required"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botEmailOutboundPolicy("auto_send"))).toBeVisible()

  await sheet.getByTestId(tid.botEmailAddressInput).fill("owner@gmail.com")
  await sheet.getByTestId(tid.botEmailAppPasswordInput).fill("abcd efgh ijkl mnop")
  await sheet.getByTestId(tid.botEmailOutboundPolicy("auto_send")).click()

  const createResPromise = alice.page.waitForResponse(
    (res) => res.request().method() === "POST"
      && new URL(res.url()).pathname === `/api/community/bots/${botId}/webhooks`,
  )
  const connectResPromise = alice.page.waitForResponse(
    (res) => res.request().method() === "POST"
      && new URL(res.url()).pathname.endsWith("/email/connect"),
  )
  await sheet.getByTestId(tid.botWebhookSubmit).click()
  const createRes = await createResPromise
  expect(createRes.status()).toBe(201)
  const created = (await createRes.json()) as { webhook: { id: string; outboundPolicy: string } }
  expect(created.webhook.outboundPolicy).toBe("auto_send")
  const gmailTriggerId = created.webhook.id
  expect((await connectResPromise).status()).toBe(200)

  // Edit under gmailOAuthEnabled=false: still App Password + outboundPolicy, switch auto_send -> approval_required
  await expect(sheet.getByTestId(tid.botWebhookCard(gmailTriggerId))).toBeVisible()
  await sheet.getByTestId(tid.botWebhookCard(gmailTriggerId)).getByRole("button", { name: "Edit" }).click()
  await expect(sheet.getByRole("button", { name: /Switch to Google sign-in/i })).toHaveCount(0)
  await expect(sheet.getByTestId(tid.botEmailReplyMode("draft_only"))).toHaveCount(0)
  await expect(sheet.getByTestId(tid.botEmailOutboundPolicy("auto_send"))).toHaveAttribute("data-selected", "true")
  await sheet.getByTestId(tid.botEmailOutboundPolicy("approval_required")).click()
  const patchResPromise = alice.page.waitForResponse(
    (res) => res.request().method() === "PATCH"
      && new URL(res.url()).pathname === `/api/community/bots/${botId}/webhooks/${gmailTriggerId}`,
  )
  await sheet.getByTestId(tid.botWebhookSubmit).click()
  expect((await patchResPromise).status()).toBe(200)

  // Scenario B: gmailOAuthEnabled=true -> OAuth + 3-mode replyMode + live WS session_expired keeps Reconnect visible
  await sheet.getByRole("button", { name: "Close" }).click()
  await expect(sheet).not.toBeVisible()

  let blockWebhookRefetch = false
  await alice.page.route(`**/api/community/bots/${botId}/webhooks**`, async (route) => {
    if (route.request().method() !== "GET") return route.continue()
    if (blockWebhookRefetch) return route.abort("failed")
    const upstream = await route.fetch()
    const json = (await upstream.json()) as {
      webhooks: Array<Record<string, unknown>>
      gmailOAuthEnabled?: boolean
    }
    return route.fulfill({
      response: upstream,
      json: {
        ...json,
        gmailOAuthEnabled: true,
        webhooks: json.webhooks.map((w) => (w.id === gmailTriggerId ? { ...w, authType: "oauth" } : w)),
      },
    })
  })

  await botCard.getByRole("button", { name: "Bot actions" }).click()
  await alice.page.getByTestId(tid.botWebhooksMenu(botId)).click()
  await expect(sheet).toBeVisible()
  await sheet.getByTestId(tid.botTriggersTab("email")).click()
  await sheet.getByTestId(tid.botWebhookCard(gmailTriggerId)).getByRole("button", { name: "Edit" }).click()
  await expect(sheet.getByTestId(tid.botEmailReplyMode("ask_first"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botEmailReplyMode("draft_only"))).toBeVisible()
  await expect(sheet.getByTestId(tid.botEmailReplyMode("read_only"))).toBeVisible()

  // Abort post-WS refetch so Reconnect button proves handleBotImStatus itself preserved gmailOAuthEnabled: true
  blockWebhookRefetch = true
  machine.socket.send(
    JSON.stringify({
      type: "im_status",
      botId,
      triggerId: gmailTriggerId,
      provider: "gmail",
      status: "session_expired",
      botAccountLabel: "owner@gmail.com",
      error: "Gmail sign-in expired. Please reconnect with Google.",
    }),
  )
  await expect(sheet.getByText("Sign-in expired")).toBeVisible()
  await expect(sheet.getByRole("button", { name: /Reconnect with Google/i })).toBeVisible()

  // Mobile 390px viewport overflow check on OAuth expired edit form
  await alice.page.setViewportSize({ width: 390, height: 844 })
  const overflow = await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)
})
