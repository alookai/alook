import { CheckWorkCwdSchema, CreateWorkProjectSchema, ListWorkDirsSchema, UpdateWorkProjectSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getPrimaryDb } from "../../services/db"
import { generateApiId } from "../../services/member-dto"
import {
  dispatchWorkCommand,
  type ApiWorkCwdCheckResponse,
  type ApiWorkListDirsResponse,
} from "../../services/work-thread"
import type { AppEnv } from "../../types"
import { parseJsonBody } from "../route-helpers"

export const workProjectsRoutes = new Hono<AppEnv>()
  .get("/", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const projects = await queries.communityWorkThread.listWorkProjectsForOwner(db, userId)
    return c.json({ projects }, 200)
  })
  .post("/", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = CreateWorkProjectSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid project payload" }, 400)
    }
    const db = getPrimaryDb(c.env.DB)
    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      userId,
      parsed.data.machineId,
    )
    if (!machine) return c.json({ error: "machine not found" }, 404)
    const project = await queries.communityWorkThread.upsertWorkProject(db, userId, parsed.data)
    return c.json({ project }, 201)
  })
  .post("/check-cwd", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = CheckWorkCwdSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid cwd check payload" }, 400)
    }
    const db = getPrimaryDb(c.env.DB)
    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      userId,
      parsed.data.machineId,
    )
    if (!machine) return c.json({ error: "machine not found" }, 404)

    const res = await dispatchWorkCommand<ApiWorkCwdCheckResponse>(c.env, machine.id, {
      type: "work:check_cwd",
      requestId: generateApiId(),
      cwd: parsed.data.cwd,
    })
    if (!res.ok) return Response.json({ error: res.error }, { status: res.status })
    return c.json(res.data, 200)
  })
  .post("/list-dirs", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = ListWorkDirsSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid list dirs payload" }, 400)
    }
    const db = getPrimaryDb(c.env.DB)
    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      userId,
      parsed.data.machineId,
    )
    if (!machine) return c.json({ error: "machine not found" }, 404)

    const res = await dispatchWorkCommand<ApiWorkListDirsResponse>(c.env, machine.id, {
      type: "work:list_dirs",
      requestId: generateApiId(),
      prefix: parsed.data.prefix,
    })
    if (!res.ok) return Response.json({ error: res.error }, { status: res.status })
    return c.json(res.data, 200)
  })
  .patch("/:id", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const projectId = c.req.param("id")
    if (!projectId) return c.json({ error: "missing project id" }, 400)
    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = UpdateWorkProjectSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid project update" }, 400)
    }
    const db = getPrimaryDb(c.env.DB)
    const project = await queries.communityWorkThread.updateWorkProject(
      db,
      userId,
      projectId,
      parsed.data,
    )
    if (!project) return c.json({ error: "project not found" }, 404)
    return c.json({ project }, 200)
  })
  .delete("/:id", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const projectId = c.req.param("id")
    if (!projectId) return c.json({ error: "missing project id" }, 400)
    const db = getPrimaryDb(c.env.DB)
    const deleted = await queries.communityWorkThread.deleteWorkProject(db, userId, projectId)
    if (!deleted) return c.json({ error: "project not found" }, 404)
    return new Response(null, { status: 204 })
  })
