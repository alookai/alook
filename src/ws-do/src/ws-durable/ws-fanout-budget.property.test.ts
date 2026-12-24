import * as fc from "fast-check"
import { describe, expect, it, vi } from "vitest"
import { WS_EVENTS, type CommunityWsEvent } from "@alook/shared"
import type { WsDurableContext } from "./internal"
import {
  fanOutEventsByRecipient,
  MAX_RELAY_HOPS,
  partitionRelay,
  ROOM_HOP_MAX_RECIPIENTS,
} from "./room-presence-broadcast"

const SEED = 20261224

describe("WS fanout and 399 subrequest budget property invariants", () => {
  it("partitionRelay strictly bounds per-DO subrequests, preserves every item within hop capacity, and keeps relay hops strictly monotonic", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1200 }),
        fc.integer({ min: 0, max: MAX_RELAY_HOPS }),
        fc.integer({ min: 1, max: 4 }),
        (itemCount, hop, subrequestsPerItem) => {
          const items = Array.from({ length: itemCount }, (_, i) => `u_${i}`)
          const maxTotal = ROOM_HOP_MAX_RECIPIENTS
          const { direct, relayChunks } = partitionRelay(
            items,
            ROOM_HOP_MAX_RECIPIENTS,
            hop,
            ROOM_HOP_MAX_RECIPIENTS,
            subrequestsPerItem,
            maxTotal,
          )

          // Subrequest budget invariant: direct item calls + relay DO calls <= maxTotal
          const totalSubrequests = direct.length * subrequestsPerItem + relayChunks.length
          if (itemCount > 0) {
            expect(totalSubrequests).toBeLessThanOrEqual(maxTotal)
          } else {
            expect(totalSubrequests).toBe(0)
          }

          // Zero self-hop or backward hop; bounded by MAX_RELAY_HOPS
          const seenHops = new Set<number>()
          for (const chunk of relayChunks) {
            expect(chunk.hop).toBeGreaterThan(hop)
            expect(chunk.hop).toBeLessThanOrEqual(MAX_RELAY_HOPS)
            expect(chunk.items.length).toBeGreaterThan(0)
            expect(seenHops.has(chunk.hop)).toBe(false)
            seenHops.add(chunk.hop)
          }
          if (hop === MAX_RELAY_HOPS) {
            expect(relayChunks).toEqual([])
          }

          // Ordering and non-duplication invariant
          const flattened = [...direct, ...relayChunks.flatMap((c) => c.items)]
          expect(new Set(flattened).size).toBe(flattened.length)
          if (hop < MAX_RELAY_HOPS) {
            expect(flattened).toEqual(items)
          } else {
            expect(flattened).toEqual(items.slice(0, flattened.length))
          }
        },
      ),
      { seed: SEED, numRuns: 150 },
    )
  })

  it("fanOutEventsByRecipient delivers zero cross-bot misdeliveries, zero self-deliveries, <=399 subrequests per DO, and 100% delivery within budget", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 15 }),
        fc.oneof(
          fc.integer({ min: 0, max: 80 }),
          fc.integer({ min: 400, max: 600 }),
        ),
        fc.integer({ min: 1, max: 0x7fffffff }),
        async (botCount, recipientCount, maskSeed) => {
          const bots = Array.from({ length: botCount }, (_, i) => `bot_${i}`)
          const users = Array.from({ length: recipientCount }, (_, i) => `usr_${i}`)

          // Deterministic fast pseudo-random recipient subsets per bot (including occasional self-mention)
          let prng = maskSeed >>> 0
          const nextBit = (threshold: number) => {
            prng = (Math.imul(prng, 1664525) + 1013904223) >>> 0
            return (prng & 0xff) < threshold
          }

          const deliveries: Array<{ recipients: string[]; event: CommunityWsEvent }> = []
          const expectedPairs = new Set<string>()
          const uniqueRecipientSet = new Set<string>()

          for (let b = 0; b < bots.length; b += 1) {
            const botId = bots[b]!
            const density = b % 3 === 0 ? 220 : b % 3 === 1 ? 100 : 30
            const recipients: string[] = []
            // Inject self-reference to prove 0 self-delivery
            recipients.push(botId)
            for (const uid of users) {
              if (nextBit(density)) {
                recipients.push(uid)
                expectedPairs.add(`${uid}\0${botId}`)
                uniqueRecipientSet.add(uid)
              }
            }
            // Inject duplicate recipient to prove deduplication
            if (recipients.length > 1) recipients.push(recipients[1]!)
            deliveries.push({
              recipients,
              event: {
                type: WS_EVENTS.STATUS_UPDATE,
                userId: botId,
                statusEmoji: "⚡",
                statusText: `s_${b}`,
              },
            })
          }

          let subrequestCount = 0
          const deliveredPairs: string[] = []
          const relayHopsUsed: number[] = []

          const wsDo = {
            idFromName: (name: string) => name as unknown as DurableObjectId,
            get: (id: DurableObjectId) => ({
              fetch: vi.fn(async (req: Request) => {
                subrequestCount += 1
                const name = String(id)
                const rawText = await req.text()
                const body = JSON.parse(rawText) as {
                  userId?: string
                  events?: Array<{ userId: string }>
                  recipients?: string[]
                  payloads?: Array<{ userId: string }>
                  hop?: number
                }

                if (name.startsWith("user:")) {
                  const uid = name.slice("user:".length)
                  const events = body.events ?? (body.userId ? [{ userId: body.userId }] : [])
                  for (const ev of events) {
                    deliveredPairs.push(`${uid}\0${ev.userId}`)
                  }
                  return new Response(JSON.stringify({ ok: true }), { status: 200 })
                }

                if (name.startsWith("room:relay:broadcast:")) {
                  const shardHop = Number(name.slice("room:relay:broadcast:".length))
                  relayHopsUsed.push(shardHop)
                  const recips = body.recipients ?? []
                  const payloads = body.payloads ?? []
                  let count = 0
                  for (const uid of recips) {
                    for (const ev of payloads) {
                      if (uid !== ev.userId) {
                        deliveredPairs.push(`${uid}\0${ev.userId}`)
                        count += 1
                      }
                    }
                  }
                  return new Response(JSON.stringify({ notified: count }), { status: 200 })
                }

                throw new Error(`Unexpected DO target: ${name}`)
              }),
            }),
          }

          const warnSpy = vi.fn()
          const context = {
            env: { WS_DO: wsDo },
            log: { warn: warnSpy, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
            subrequestBatchSize: 6,
          } as unknown as WsDurableContext

          await fanOutEventsByRecipient(context, deliveries)

          // Hard invariant 1: NEVER exceed 399 subrequests from a single DO invocation
          expect(subrequestCount).toBeLessThanOrEqual(ROOM_HOP_MAX_RECIPIENTS)

          // Hard invariant 2: Every relay shard hop is in 1..MAX_RELAY_HOPS
          for (const hop of relayHopsUsed) {
            expect(hop).toBeGreaterThanOrEqual(1)
            expect(hop).toBeLessThanOrEqual(MAX_RELAY_HOPS)
          }

          // Hard invariant 3: ZERO cross-bot misdelivery and ZERO self-delivery
          const deliveredSet = new Set<string>()
          for (const pair of deliveredPairs) {
            const [uid, botId] = pair.split("\0")
            expect(uid).not.toBe(botId)
            expect(expectedPairs.has(pair)).toBe(true)
            expect(deliveredSet.has(pair)).toBe(false)
            deliveredSet.add(pair)
          }

          // Hard invariant 4: When budget was not exhausted (no warning), 100% lossless delivery!
          if (warnSpy.mock.calls.length === 0) {
            expect(deliveredSet.size).toBe(expectedPairs.size)
          }
          // And when all recipients fit easily within budget (<= 399 recipients, <= 15 bots),
          // per-delivery fallback has <= 15 * ceil(600/399) = 30 subrequests << 399 -> MUST NEVER drop!
          expect(warnSpy).not.toHaveBeenCalled()
          expect(deliveredSet.size).toBe(expectedPairs.size)
        },
      ),
      { seed: SEED, numRuns: 15 },
    )
  })
})
