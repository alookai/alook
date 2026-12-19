import {
  createLogger,
  DEV_QUEUE_WORKER_URL,
  parseQueueTask,
  parseStrictFailedSubset,
  queueTaskIdentity,
  type AlookQueueTask,
} from "@alook/shared"
import { fetchViaBindingOrDevFallback, type ApiFetcherLike } from "./ws-do-client"

const log = createLogger({ service: "api-queue-producer" })
const QUEUE_BATCH_SIZE = 100
const QUEUE_MAX_CONCURRENCY = 6

interface ApiQueueTransport {
  send(tasks: AlookQueueTask[]): Promise<void>
}

export interface ApiQueueEnv {
  TASK_QUEUE?: Queue
  QUEUE_WORKER?: ApiFetcherLike
  DEV_QUEUE_WORKER_URL?: string
  ALOOK_INTERNAL_TOKEN?: string
}

function isExactFailedCandidate(value: unknown): value is AlookQueueTask {
  return parseQueueTask(value).ok
}

function parsePartialFailure(value: unknown, tasks: AlookQueueTask[]): AlookQueueTask[] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== "failed") return null

  return parseStrictFailedSubset((value as Record<string, unknown>).failed, tasks, {
    isTarget: isExactFailedCandidate,
    key: queueTaskIdentity,
  })
}

function createQueueTransport(queue: Queue<AlookQueueTask>): ApiQueueTransport {
  return {
    async send(tasks) {
      await queue.sendBatch(tasks.map((body) => ({ body, contentType: "json" })))
    },
  }
}

function createDevHttpQueueTransport(env: ApiQueueEnv): ApiQueueTransport {
  return {
    async send(tasks) {
      const res = await fetchViaBindingOrDevFallback(
        env.QUEUE_WORKER,
        env.DEV_QUEUE_WORKER_URL || DEV_QUEUE_WORKER_URL,
        "/",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(tasks),
        },
        {
          logPrefix: "queue_transport",
          log,
          label: `${tasks.length}_tasks`,
          internalToken: env.ALOOK_INTERNAL_TOKEN,
        },
      )
      if (res.status === 207) {
        let body: unknown
        try {
          body = await res.json()
        } catch {
          throw new Error("dev queue transport: invalid partial response")
        }
        const failed = parsePartialFailure(body, tasks)
        if (!failed) throw new Error("dev queue transport: invalid partial response")
        throw new Error(`dev queue transport partial failure: ${failed.length} task(s) exhausted`)
      }
      if (!res.ok) {
        throw new Error(`dev queue transport: alook-queue-worker responded ${res.status}`)
      }
    },
  }
}

function selectQueueTransport(env: ApiQueueEnv): ApiQueueTransport {
  if (process.env.NODE_ENV === "development") {
    return createDevHttpQueueTransport(env)
  }
  if (!env.TASK_QUEUE) {
    throw new Error("queue_producer: TASK_QUEUE binding is required outside development")
  }
  return createQueueTransport(env.TASK_QUEUE as Queue<AlookQueueTask>)
}

export async function enqueueQueueTasks(
  env: ApiQueueEnv,
  tasks: AlookQueueTask[],
): Promise<void> {
  if (tasks.length === 0) return
  const transport = selectQueueTransport(env)
  const chunks: AlookQueueTask[][] = []
  for (let index = 0; index < tasks.length; index += QUEUE_BATCH_SIZE) {
    chunks.push(tasks.slice(index, index + QUEUE_BATCH_SIZE))
  }
  let next = 0
  const results = new Array<PromiseSettledResult<void>>(chunks.length)
  const workers = Array.from(
    { length: Math.min(QUEUE_MAX_CONCURRENCY, chunks.length) },
    async () => {
      while (next < chunks.length) {
        const index = next++
        try {
          await transport.send(chunks[index]!)
          results[index] = { status: "fulfilled", value: undefined }
        } catch (reason) {
          results[index] = { status: "rejected", reason }
        }
      }
    },
  )
  await Promise.all(workers)
  const failures = results.filter((result) => result.status === "rejected")
  if (failures.length > 0) {
    log.warn("queue_batch_delivery_failed", {
      chunkCount: chunks.length,
      failedChunkCount: failures.length,
      taskCount: tasks.length,
    })
    throw new Error(`queue delivery failed for ${failures.length} chunk(s)`)
  }
}
