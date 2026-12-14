/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { COMMUNITY_BOT_ACTOR_HEADER, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { queries, schema } from "@alook/shared/db"
import { getPrimaryDb } from "../src/services/db"

const runtimeEnv = env as unknown as {
  DB: D1Database
  BETTER_AUTH_SECRET: string
}
const worker = (exports as unknown as {
  default: {
    fetch(request: Request): Promise<Response>
  }
}).default

async function signSessionCookie(token: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token))
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${b64}`)}`
}

describe("alook-api /api/work/* workerd runtime", () => {
  it("executes all 12 /api/work/* routes end-to-end against migrated D1 and WS_DO_WORKER with fail-closed auth", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const nowIso = new Date().toISOString()

    const owner = await queries.user.createUser(primaryDb, {
      name: "WorkRuntimeOwner",
      email: `${crypto.randomUUID()}@runtime.test`,
    })
    const otherUser = await queries.user.createUser(primaryDb, {
      name: "WorkRuntimeOther",
      email: `${crypto.randomUUID()}@runtime.test`,
    })

    const ownerToken = `rt_work_owner_${crypto.randomUUID()}`
    const otherToken = `rt_work_other_${crypto.randomUUID()}`
    await primaryDb.insert(schema.session).values([
      {
        id: `rt_sess_${crypto.randomUUID()}`,
        userId: owner.id,
        token: ownerToken,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: `rt_sess_${crypto.randomUUID()}`,
        userId: otherUser.id,
        token: otherToken,
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ])

    const machineId = `mach_${crypto.randomUUID()}`
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, status, available_runtimes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        machineId,
        owner.id,
        "Work Runtime Host",
        "work-runtime.local",
        "online",
        JSON.stringify([{ id: "claude", status: "healthy" }]),
        nowIso,
        nowIso,
      )
      .run()

    const ownerHeaders = { Cookie: await signSessionCookie(ownerToken, runtimeEnv.BETTER_AUTH_SECRET) }
    const otherHeaders = { Cookie: await signSessionCookie(otherToken, runtimeEnv.BETTER_AUTH_SECRET) }

    // 1. Fail-closed auth: cmk_ + cookie -> 403 before body parse, bot header -> 403, unauth -> 401
    const cmkDenied = await worker.fetch(
      new Request("https://alook.ai/api/work/projects", {
        method: "POST",
        headers: {
          ...ownerHeaders,
          Authorization: "Bearer cmk_machine_secret",
          "Content-Type": "application/json",
        },
        body: "{broken-json",
      }),
    )
    expect(cmkDenied.status).toBe(403)
    expect(cmkDenied.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()

    const botDenied = await worker.fetch(
      new Request("https://alook.ai/api/work/usage", {
        headers: { ...ownerHeaders, [COMMUNITY_BOT_ACTOR_HEADER]: "bot-1" },
      }),
    )
    expect(botDenied.status).toBe(403)

    const unauthDenied = await worker.fetch(new Request("https://alook.ai/api/work/projects"))
    expect(unauthDenied.status).toBe(401)

    // 2. Projects: POST, GET, PATCH, check-cwd, list-dirs, owner isolation
    const createProjRes = await worker.fetch(
      new Request("https://alook.ai/api/work/projects", {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          machineId,
          name: "alook-repo",
          cwd: "/workspace/alook",
          gitBranch: "main",
          defaultRuntime: "claude",
        }),
      }),
    )
    expect(createProjRes.status).toBe(201)
    const { project } = (await createProjRes.json()) as { project: { id: string; name: string } }
    expect(project.name).toBe("alook-repo")

    const listProjRes = await worker.fetch(
      new Request("https://alook.ai/api/work/projects", { headers: ownerHeaders }),
    )
    expect(listProjRes.status).toBe(200)
    const listProjJson = (await listProjRes.json()) as { projects: Array<{ id: string }> }
    expect(listProjJson.projects.map((p) => p.id)).toContain(project.id)

    const patchProjRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/projects/${project.id}`, {
        method: "PATCH",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "alook-renamed" }),
      }),
    )
    expect(patchProjRes.status).toBe(200)
    expect(((await patchProjRes.json()) as { project: { name: string } }).project.name).toBe(
      "alook-renamed",
    )

    const otherPatchProj = await worker.fetch(
      new Request(`https://alook.ai/api/work/projects/${project.id}`, {
        method: "PATCH",
        headers: { ...otherHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "hijack" }),
      }),
    )
    expect(otherPatchProj.status).toBe(404)

    const checkCwdRes = await worker.fetch(
      new Request("https://alook.ai/api/work/projects/check-cwd", {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ machineId, cwd: "/workspace/alook" }),
      }),
    )
    expect(checkCwdRes.status).toBe(200)

    const listDirsRes = await worker.fetch(
      new Request("https://alook.ai/api/work/projects/list-dirs", {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ machineId, prefix: "~/src" }),
      }),
    )
    expect(listDirsRes.status).toBe(200)

    // 3. Threads: POST, GET, send (atomic turn claim + auto-title + nonce replay + busy 409 + runtime lock 400)
    const createThreadRes = await worker.fetch(
      new Request("https://alook.ai/api/work/threads", {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: project.id, runtime: "claude" }),
      }),
    )
    expect(createThreadRes.status).toBe(201)
    const { thread } = (await createThreadRes.json()) as { thread: { channelId: string } }
    const threadId = thread.channelId

    const listThreadsRes = await worker.fetch(
      new Request("https://alook.ai/api/work/threads", { headers: ownerHeaders }),
    )
    expect(listThreadsRes.status).toBe(200)
    const listThreadsJson = (await listThreadsRes.json()) as {
      threads: Array<{ channelId: string }>
    }
    expect(listThreadsJson.threads.map((t) => t.channelId)).toContain(threadId)

    const sendRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/send`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run tests please", clientNonce: "rt-nonce-1" }),
      }),
    )
    expect(sendRes.status).toBe(201)
    const sendJson = (await sendRes.json()) as {
      turnId: string
      thread: { status: string; title: string }
    }
    expect(sendJson.thread.status).toBe("running")
    expect(sendJson.thread.title).toBe("Run tests please")

    const replaySendRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/send`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run tests please", clientNonce: "rt-nonce-1" }),
      }),
    )
    expect(replaySendRes.status).toBe(200)
    expect(((await replaySendRes.json()) as { deduped: boolean }).deduped).toBe(true)

    const busySendRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/send`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Second turn while busy", clientNonce: "rt-nonce-2" }),
      }),
    )
    expect(busySendRes.status).toBe(409)

    const lockRuntimePatch = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}`, {
        method: "PATCH",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ runtime: "codex-app" }),
      }),
    )
    expect(lockRuntimePatch.status).toBe(400)

    // 4. Live, Queue + Dequeue, Steer, Respond, Stop
    const liveRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/live`, { headers: ownerHeaders }),
    )
    expect(liveRes.status).toBe(200)
    expect(((await liveRes.json()) as { live: unknown; thread: { status: string } }).thread.status).toBe(
      "running",
    )

    const queueRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/send`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Queued follow-up", mode: "queue" }),
      }),
    )
    expect(queueRes.status).toBe(201)
    const { queuedPrompt } = (await queueRes.json()) as { queuedPrompt: { id: string } }

    const dequeueRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/queue/${queuedPrompt.id}`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(dequeueRes.status).toBe(200)

    const steerRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/send`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Focus on unit tests", mode: "steer" }),
      }),
    )
    expect(steerRes.status).toBe(201)

    const respondRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/respond`, {
        method: "POST",
        headers: { ...ownerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: "req-rt-1",
          turnId: sendJson.turnId,
          optionId: "allow",
          approved: true,
        }),
      }),
    )
    expect(respondRes.status).toBe(200)
    await expect(respondRes.json()).resolves.toEqual({ ok: true, localDispatched: false })

    const stopRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}/stop`, {
        method: "POST",
        headers: ownerHeaders,
      }),
    )
    expect(stopRes.status).toBe(200)
    expect(((await stopRes.json()) as { stopped: boolean }).stopped).toBe(true)

    // 5. Usage endpoint + Delete thread & project
    const usageRes = await worker.fetch(
      new Request("https://alook.ai/api/work/usage?days=7", { headers: ownerHeaders }),
    )
    expect(usageRes.status).toBe(200)
    expect(((await usageRes.json()) as { windowDays: number }).windowDays).toBe(7)

    const delThreadRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/threads/${threadId}`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(delThreadRes.status).toBe(204)

    const delProjRes = await worker.fetch(
      new Request(`https://alook.ai/api/work/projects/${project.id}`, {
        method: "DELETE",
        headers: ownerHeaders,
      }),
    )
    expect(delProjRes.status).toBe(204)
  })
})
