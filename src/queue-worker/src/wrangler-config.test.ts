import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

function readQueueConsumers(toml: string, header = "[[queues.consumers]]"): Array<Record<string, string>> {
  const consumers: Array<Record<string, string>> = []
  let active: Record<string, string> | null = null
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim()
    if (!line) continue
    if (line.startsWith("[")) {
      if (line === header) {
        active = {}
        consumers.push(active)
      } else {
        active = null
      }
      continue
    }
    if (!active) continue
    const match = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line)
    if (match) active[match[1]] = match[2].trim()
  }
  return consumers
}

describe("queue-worker wrangler.toml", () => {
  it("dispatches alook-queue batches immediately with bounded concurrency and minification", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../wrangler.toml"), "utf8")
    const topLevel = toml.split(/^[ \t]*\[/m)[0]
    expect(topLevel.match(/^[ \t]*minify[ \t]*=.*$/gm)).toEqual(["minify = true"])

    const consumers = readQueueConsumers(toml).filter((entry) => entry.queue === '"alook-queue"')

    expect(consumers).toHaveLength(1)
    expect(consumers[0]).toMatchObject({
      queue: '"alook-queue"',
      max_batch_size: "25",
      max_batch_timeout: "0",
      max_concurrency: "10",
      max_retries: "3",
      dead_letter_queue: '"alook-queue-dlq"',
    })

    const dlqConsumers = readQueueConsumers(toml).filter((entry) => entry.queue === '"alook-queue-dlq"')
    expect(dlqConsumers).toHaveLength(1)
    expect(dlqConsumers[0]).toMatchObject({
      queue: '"alook-queue-dlq"',
      max_batch_size: "10",
      max_concurrency: "1",
      max_retries: "1",
    })
  })

  it("enables 5% sampled tracing in observability config", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../wrangler.toml"), "utf8")
    expect(toml).toMatch(/^\[observability\.traces\]\nenabled = true\nhead_sampling_rate = 0\.05$/m)
  })

  it("isolates [env.staging] consumers onto alook-queue-staging without prod leaks", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../wrangler.toml"), "utf8")
    const stagingConsumers = readQueueConsumers(toml, "[[env.staging.queues.consumers]]")
    expect(stagingConsumers).toEqual([
      {
        queue: '"alook-queue-staging"',
        max_batch_size: "25",
        max_batch_timeout: "0",
        max_concurrency: "10",
        max_retries: "3",
        dead_letter_queue: '"alook-queue-staging-dlq"',
      },
      {
        queue: '"alook-queue-staging-dlq"',
        max_batch_size: "10",
        max_concurrency: "1",
        max_retries: "1",
      },
    ])
  })

  it("isolates prod and staging ANALYTICS WAE datasets", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../wrangler.toml"), "utf8")
    expect(toml).toMatch(/\[\[analytics_engine_datasets\]\]\nbinding = "ANALYTICS"\ndataset = "alook_analytics"/)
    expect(toml).toMatch(/\[\[env\.staging\.analytics_engine_datasets\]\]\nbinding = "ANALYTICS"\ndataset = "alook_analytics_staging"/)
  })

  it("configures absolute ALOOK_PUBLIC_URL for prod and staging push media URLs", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../wrangler.toml"), "utf8")
    expect(toml).toMatch(/^\[vars\]\nALOOK_PUBLIC_URL = "https:\/\/alook\.ai"$/m)
    expect(toml).toMatch(/^\[env\.staging\.vars\]\nALOOK_PUBLIC_URL = "https:\/\/staging\.alook\.ai"$/m)
  })
})
