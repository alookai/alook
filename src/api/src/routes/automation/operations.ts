import { DEFAULT_MEMBERS_PAGE_SIZE, formatCanonicalRef, formatHandle, parseNameAndTag, projectMachineBackends, projectModelOptions } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireAutomationAuth, requireAutomationSetupAuth } from "../../middleware/auth"
import { inviteAutomationFriend } from "../../services/automation-invite"
import { sendAutomationMessage } from "../../services/automation-message"
import { runAutomationSetup } from "../../services/automation-setup"
import { createBotForUser } from "../../services/bot-creation"
import { getDb, getPrimaryDb } from "../../services/db"
import { discoverRuntimeModels, discoveryFailure } from "../../services/discover-models"
import { parseMemberCursor } from "../../services/member-dto"
import { createServerForUser } from "../../services/server-domain"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, tryGetExecutionCtx } from "../route-helpers"

export const automationOperationRoutes = new Hono<AppEnv>()
  .get("/machines", requireAutomationAuth("machine.read"), async (c) => {
    const auth = c.get("automationAuth")!
    const denied = await auth.beforeCreate()
    if (denied) return denied
    const machines = await queries.automation.listMachines(getDb(c.env.DB), auth.userId)
    return c.json(
      {
        machines: machines.map(({ id, name, status, availableRuntimes }) => ({
          id,
          name,
          status,
          backends: projectMachineBackends(
            queries.communityBot.normalizeMachineRuntimes(availableRuntimes),
            { includeCatalogMetadata: false },
          ),
        })),
      },
      200,
    )
  })
  .post("/machines/:id/discover-models", requireAutomationAuth("machine.read"), async (c) => {
    const auth = c.get("automationAuth")!
    const id = c.req.param("id")
    const response = await discoverRuntimeModels(
      c.req.raw,
      {
        env: c.env,
        userId: auth.userId,
        machineId: id,
        beforeCreate: auth.beforeCreate,
      },
      true,
      (message, status) => discoveryFailure(message, status, id),
    )
    if (response instanceof Response) return response
    return c.json(
      {
        ...projectModelOptions(
          id,
          {
            id: response.backendId,
            ...(response.result.catalog ? { reasoning: response.result.catalog } : {}),
          },
          null,
          { includeCatalogMetadata: false },
        ),
        source: response.source,
        observedAt: response.observedAt,
        requestId: response.requestId,
      },
      200,
    )
  })
  .get("/friends", requireAutomationAuth("friend.read"), async (c) => {
    const auth = c.get("automationAuth")!
    const denied = await auth.beforeCreate()
    if (denied) return denied
    const friends = await queries.automation.listFriends(getDb(c.env.DB), auth.userId)
    return c.json(
      {
        friends: friends.map((friend) => ({
          name: friend.name,
          handle: formatHandle(friend.name, friend.discriminator),
          is_my_bot: friend.isBot && friend.ownerUserId === auth.userId,
        })),
      },
      200,
    )
  })
  .get("/servers", requireAutomationAuth("server.read"), async (c) => {
    const auth = c.get("automationAuth")!
    const denied = await auth.beforeCreate()
    if (denied) return denied
    const servers = await queries.communityChannel.listChannelRefDirectoryForUser(
      getDb(c.env.DB),
      auth.userId,
      { railOrder: false },
    )
    return c.json(
      {
        servers: servers.map((server) => {
          const handle = formatHandle(server.name, server.discriminator)
          return {
            name: server.name,
            handle,
            channels: server.channels.map((channel) => ({
              name: channel.name,
              type: channel.type,
              ref: formatCanonicalRef({
                type: channel.type,
                serverHandle: handle,
                name: channel.name,
              }),
            })),
          }
        }),
      },
      200,
    )
  })
  .post("/servers", requireAutomationAuth("server.create"), async (c) => {
    const auth = c.get("automationAuth")!
    const db = getPrimaryDb(c.env.DB)
    const response = await createServerForUser(c.req.raw, {
      ...makeFanoutDeps(c, db),
      userId: auth.userId,
      beforeCreate: auth.beforeCreate,
    })
    if (!response.ok) return response
    const { server } = (await response.json()) as {
      server: { id: string; name: string; discriminator: string }
    }
    return Response.json(
      {
        server: {
          handle: formatHandle(server.name, server.discriminator),
          url: `${new URL(c.req.url).origin}/c/channels/${encodeURIComponent(server.id)}`,
        },
      },
      { status: response.status },
    )
  })
  .get("/servers/:id/members", requireAutomationAuth("server.read"), async (c) => {
    const auth = c.get("automationAuth")!
    const serverRef = c.req.param("id")
    if (!parseNameAndTag(serverRef)) {
      return c.json({ error: "Use a full server handle" }, 400)
    }
    const cursorParam = c.req.query("cursor") ?? null
    const cursor = parseMemberCursor(cursorParam)
    if (cursorParam && !cursor) {
      return c.json({ error: "Invalid member cursor" }, 400)
    }
    const denied = await auth.beforeCreate()
    if (denied) return denied
    const db = getDb(c.env.DB)
    const [server] = await queries.communityServer.resolveServerByNameForMember(
      db,
      auth.userId,
      serverRef,
    )
    if (!server) return c.json({ error: "Server not found" }, 404)
    const page = await queries.communityMember.listMembersPaginated(db, server.id, {
      cursor,
      limit: DEFAULT_MEMBERS_PAGE_SIZE,
    })
    return c.json(
      {
        server: formatHandle(server.name, server.discriminator),
        url: `${new URL(c.req.url).origin}/c/channels/${encodeURIComponent(server.id)}`,
        members: page.members.map((member) => ({
          handle: formatHandle(member.userName ?? "", member.discriminator ?? "0000"),
          role: member.role ?? "member",
        })),
        hasMore: page.hasMore,
        cursor: page.cursor ? `${page.cursor.joinedAt}|${page.cursor.id}` : undefined,
      },
      200,
    )
  })
  .post("/servers/:id/invites", requireAutomationAuth("server.invite"), async (c) => {
    const auth = c.get("automationAuth")!
    return inviteAutomationFriend(c.req.raw, {
      env: c.env,
      executionCtx: tryGetExecutionCtx(c),
      userId: auth.userId,
      serverRef: c.req.param("id"),
      beforeCreate: auth.beforeCreate,
    })
  })
  .post("/bots", requireAutomationAuth("bot.create"), async (c) => {
    const auth = c.get("automationAuth")!
    const response = await createBotForUser(c.req.raw, {
      env: c.env,
      executionCtx: tryGetExecutionCtx(c),
      userId: auth.userId,
      beforeCreate: auth.beforeCreate,
    })
    if (!response.ok) return response
    const { bot } = (await response.json()) as {
      bot: { name: string; discriminator: string }
    }
    return Response.json(
      { bot: { handle: formatHandle(bot.name, bot.discriminator) } },
      { status: response.status },
    )
  })
  .post("/messages", requireAutomationAuth("message.send"), async (c) => {
    const auth = c.get("automationAuth")!
    return sendAutomationMessage(c.req.raw, {
      env: c.env,
      executionCtx: tryGetExecutionCtx(c),
      userId: auth.userId,
      beforeCreate: auth.beforeCreate,
    })
  })
  .post("/onboard-setup", requireAutomationSetupAuth(), async (c) => {
    const auth = c.get("automationSetupAuth")!
    return runAutomationSetup(c.req.raw, {
      env: c.env,
      executionCtx: tryGetExecutionCtx(c),
      userId: auth.userId,
      beforeAction: auth.beforeAction,
    })
  })
