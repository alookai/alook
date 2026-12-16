import { z } from "zod"
import { CommunityMachineIdentityCacheSchema } from "@alook/shared/community-machine-resources"
import { ReasoningEffortSchema } from "@alook/shared/schemas"

const machineSchema = CommunityMachineIdentityCacheSchema.strip()
const botSchema = z.object({ id: z.string(), machineId: z.string(), runtime: z.string(), modelName: z.string().nullable(), reasoningEffort: ReasoningEffortSchema.nullable(), runtimeConfigRevision: z.number() })
const memeSchema = z.object({
  id: z.string(),
  attachmentId: z.string(),
  contentType: z.string(),
  size: z.number(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  url: z.string(),
  thumbnailUrl: z.string().nullable(),
  displayMode: z.literal("sticker"),
  sourceHash: z.string(),
  lastUsedAt: z.number().nullable(),
  createdAt: z.number(),
})

export function isCommunityListResourceKey(key: readonly unknown[]) {
  return key.length === 2 && key[0] === "community" && (key[1] === "bots" || key[1] === "machines" || key[1] === "memes")
}

export function persistentCommunityListResource(key: readonly unknown[], data: unknown) {
  if (!isCommunityListResourceKey(key)) return
  if (key[1] === "machines") {
    const parsed = z.object({ machines: z.array(machineSchema), complete: z.literal(true) }).safeParse(data)
    if (parsed.success) return { machines: parsed.data.machines, complete: true, observed: false, source: "restored_idb" }
  } else if (key[1] === "memes") {
    const parsed = z.object({ memes: z.array(memeSchema) }).safeParse(data)
    if (parsed.success) return { memes: parsed.data.memes }
  } else {
    const parsed = z.object({ bots: z.array(botSchema) }).safeParse(data)
    if (parsed.success) return { bots: parsed.data.bots, observed: false, source: "restored_idb" }
  }
}
