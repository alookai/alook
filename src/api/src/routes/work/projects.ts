import { CheckWorkCwdSchema, CreateWorkProjectSchema, ListWorkDirsSchema, UpdateWorkProjectSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import type { Context } from "hono"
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
import { parseValidatedJsonBody } from "../route-helpers"

async function handleMachineWorkCommand<TData extends { machineId: string }, TResponse>(
  c: Context<AppEnv>,
  schema: Parameters<typeof parseValidatedJsonBody<TData>>[1],
  fallbackError: string,
  buildCommand: (data: TData, requestId: string) => Parameters<typeof dispatchWorkCommand>[2],
) {
  const { userId } = c.get("humanAuth")!
  const [data, bodyErr] = await parseValidatedJsonBody(c.req.raw, schema, fallbackError)
  if (bodyErr) return bodyErr
  const db = getPrimaryDb(c.env.DB)
  const machine = await queries.communityMachine.getMachineByIdForUser(db, userId, data.machineId)
  if (!machine) return c.json({ error: "machine not found" }, 404)
  const res = await dispatchWorkCommand<TResponse>(c.env, machine.id, buildCommand(data, generateApiId()))
  if (!res.ok) return Response.json({ error: res.error }, { status: res.status })
  return c.json(res.data, 200)
}

export const workProjectsRoutes = new Hono<AppEnv>()
  .get("/", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const projects = await queries.communityWorkThread.listWorkProjectsForOwner(db, userId)
    return c.json({ projects }, 200)
  })
  .post("/", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const [data, bodyErr] = await parseValidatedJsonBody(
      c.req.raw,
      CreateWorkProjectSchema,
      "Invalid project payload",
    )
    if (bodyErr) return bodyErr
    const db = getPrimaryDb(c.env.DB)
    const machine = await queries.communityMachine.getMachineByIdForUser(db, userId, data.machineId)
    if (!machine) return c.json({ error: "machine not found" }, 404)
    const project = await queries.communityWorkThread.upsertWorkProject(db, userId, data)
    return c.json({ project }, 201)
  })
  .post("/check-cwd", requireHumanAuth(), (c) =>
    handleMachineWorkCommand<
      { machineId: string; cwd: string },
      ApiWorkCwdCheckResponse
    >(c, CheckWorkCwdSchema, "Invalid cwd check payload", (data, requestId) => ({
      type: "work:check_cwd",
      requestId,
      cwd: data.cwd,
    })),
  )
  .post("/list-dirs", requireHumanAuth(), (c) =>
    handleMachineWorkCommand<
      { machineId: string; prefix: string },
      ApiWorkListDirsResponse
    >(c, ListWorkDirsSchema, "Invalid list dirs payload", (data, requestId) => ({
      type: "work:list_dirs",
      requestId,
      prefix: data.prefix,
    })),
  )
  .patch("/:id", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const projectId = c.req.param("id")
    if (!projectId) return c.json({ error: "missing project id" }, 400)
    const [data, bodyErr] = await parseValidatedJsonBody(
      c.req.raw,
      UpdateWorkProjectSchema,
      "Invalid project update",
    )
    if (bodyErr) return bodyErr
    const db = getPrimaryDb(c.env.DB)
    const project = await queries.communityWorkThread.updateWorkProject(db, userId, projectId, data)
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
