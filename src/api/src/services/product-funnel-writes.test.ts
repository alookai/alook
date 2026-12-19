import { DESKTOP_ONBOARDING_SETUP_PROMPT } from "@alook/shared"
import type Stripe from "stripe"
import { describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { createCheckout } from "./billing/service"
import { createCommunityMessage } from "./message-create"

describe("server-side product funnel writes (first_human_message)", () => {
  it("records first_human_message once across DM/workbench and ignores setup prompts, system, bot, and automation sends", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true })
    try {
      sqlite.prepare("INSERT INTO user (id, name, email, isBot) VALUES ('u_human', 'Human', 'h@test.local', 0), ('u_peer', 'Peer', 'p@test.local', 0), ('u_bot', 'Bot', 'b@bot.alook.internal', 1)").run()
      sqlite.prepare("INSERT INTO community_channel (id, type, name, creator_id, created_at) VALUES ('ch_dm', 'dm', 'dm', 'u_human', '2026-12-19T00:00:00.000Z'), ('ch_work', 'work_thread', 'work', 'u_human', '2026-12-19T00:00:00.000Z')").run()

      const deps = {
        db,
        env: {} as never,
        broadcast: vi.fn(async () => {}),
      } as never

      await createCommunityMessage(deps, {
        authorId: "u_human",
        authorKind: "human",
        target: { kind: "work_thread", channelId: "ch_work" },
        body: { content: DESKTOP_ONBOARDING_SETUP_PROMPT },
        source: "web",
        deferBroadcast: true,
      })
      await createCommunityMessage(deps, {
        authorId: "u_human",
        authorKind: "human",
        target: { kind: "dm", channelId: "ch_dm", otherUserId: "u_peer" },
        body: { content: "automated invite" },
        source: "web",
        skipFunnelActivation: true,
        deferBroadcast: true,
      })
      await createCommunityMessage(deps, {
        authorId: "u_human",
        authorKind: "human",
        target: { kind: "work_thread", channelId: "ch_work" },
        type: "system",
        body: { content: "system notice" },
        source: "web",
        deferBroadcast: true,
      })
      await createCommunityMessage(deps, {
        authorId: "u_bot",
        authorKind: "bot",
        target: { kind: "dm", channelId: "ch_dm", otherUserId: "u_human" },
        body: { content: "bot hello" },
        source: "daemon-http",
        deferBroadcast: true,
      })

      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM product_funnel_event WHERE event_name = 'first_human_message'").get()).toEqual({ n: 0 })

      const firstReal = await createCommunityMessage(deps, {
        authorId: "u_human",
        authorKind: "human",
        target: { kind: "work_thread", channelId: "ch_work" },
        body: { content: "help me ship this" },
        source: "web",
        deferBroadcast: true,
      })
      expect(firstReal.ok).toBe(true)

      const secondReal = await createCommunityMessage(deps, {
        authorId: "u_human",
        authorKind: "human",
        target: { kind: "dm", channelId: "ch_dm", otherUserId: "u_peer" },
        body: { content: "second message" },
        source: "web",
        deferBroadcast: true,
      })
      expect(secondReal.ok).toBe(true)

      expect(sqlite.prepare("SELECT user_id, event_name, conversation_type, dedupe_key FROM product_funnel_event WHERE event_name = 'first_human_message'").all()).toEqual([
        {
          user_id: "u_human",
          event_name: "first_human_message",
          conversation_type: "workbench",
          dedupe_key: "first_human_message:u_human",
        },
      ])
    } finally {
      sqlite.close()
    }
  })

  it("records begin_checkout in product_funnel_event with plan, currency, and minor-unit value", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true })
    try {
      sqlite.prepare("INSERT INTO user (id, name, email, isBot) VALUES ('u_buyer', 'Buyer', 'buyer@test.local', 0)").run()
      sqlite.prepare("INSERT OR REPLACE INTO billing_price (price_id, plan_id, enabled) VALUES ('price_studio_1', 'studio', 1)").run()

      const stripe = {
        prices: {
          retrieve: vi.fn(async () => ({
            id: "price_studio_1",
            livemode: false,
            active: true,
            type: "recurring",
            unit_amount: 1900,
            currency: "usd",
            recurring: { interval: "month", interval_count: 1 },
            product: { id: "prod_studio", deleted: false, active: true },
          })),
        },
        customers: {
          create: vi.fn(async () => ({ id: "cus_buyer_1", livemode: false })),
        },
        checkout: {
          sessions: {
            list: vi.fn(() => ({ async *[Symbol.asyncIterator]() {} })),
            create: vi.fn(async () => ({
              id: "cs_test_1",
              livemode: false,
              status: "open",
              url: "https://checkout.stripe.com/c/pay/cs_test_1",
              customer: "cus_buyer_1",
            })),
          },
        },
      } as unknown as Stripe

      const env = {
        STRIPE_SECRET_KEY: "sk_test_fixture",
        STRIPE_RETURN_ORIGIN: "https://alook.ai",
        BETTER_AUTH_URL: "https://alook.ai",
      } as never

      const res = await createCheckout(db, stripe, env, "u_buyer", "buyer@test.local", "price_studio_1")
      expect(res.url).toBe("https://checkout.stripe.com/c/pay/cs_test_1")

      expect(sqlite.prepare("SELECT user_id, event_name, plan_id, currency, value_minor, source_id, dedupe_key FROM product_funnel_event WHERE event_name = 'begin_checkout'").all()).toEqual([
        {
          user_id: "u_buyer",
          event_name: "begin_checkout",
          plan_id: "studio",
          currency: "USD",
          value_minor: 1900,
          source_id: "cs_test_1",
          dedupe_key: "begin_checkout:cs_test_1",
        },
      ])
    } finally {
      sqlite.close()
    }
  })
})
