import { beforeEach, describe, expect, it, vi } from "vitest"

const { apiFetch, randomBotName, randomBeamAvatar } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  randomBotName: vi.fn(),
  randomBeamAvatar: vi.fn(),
}))

vi.mock("@/lib/api/client", () => ({ apiFetch }))
vi.mock("@/lib/avatar/seed-url", () => ({ randomBeamAvatar }))
vi.mock("@/lib/community/bots/bot-random-name", () => ({ randomBotName }))

import {
  initializeCommunityOnboarding as initialize,
  MANUAL_BUTLER_BIO,
  MANUAL_BUTLER_WAKE_PROMPT,
  type OnboardingInitializationCheckpoint,
  type OnboardingInitializationStep,
} from "./initialize-community-onboarding"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"

let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>

async function initializeCommunityOnboarding(input: Omit<Parameters<typeof initialize>[0], "services">) {
  const token = captureCommunityLiveSnapshotToken(owner.client)
  const signal = new AbortController().signal
  const assert = () => assertCommunityLiveSnapshotTokenCurrent(owner.client, token, signal)
  return initialize({
    ...input,
    services: {
      assert,
      request: async <T,>(path: string, options?: import("@/lib/api/client").ApiRequestOptions) => {
        assert()
        const result = await apiFetch(path, { ...options, ...communityRequestOptions(owner.client, token, signal) }) as T
        assert()
        return result
      },
      publishBot: (bot, requested) => {
        assert()
        writeCommunityProfilePatches([{
          id: bot.id,
          identityAbout: { name: bot.name ?? requested.name, discriminator: bot.discriminator, kind: "bot" },
          avatar: { avatar: bot.image ?? requested.image, avatarVersion: bot.avatarVersion ?? 0 },
        }], owner.registry)
      },
    },
  })
}

describe("initializeCommunityOnboarding (manual butler flow)", () => {
  beforeEach(async () => {
    owner = await createCommunityQueryOwner()
    apiFetch.mockReset()
    randomBotName.mockReset().mockReturnValue("Mireille")
    randomBeamAvatar.mockReset().mockReturnValue("avatar:beam:butler-1")
  })

  it.each(["codex", "opencode", "antigravity", "agy"])(
    "creates one random-named butler bot with fixed bio, opens its DM, and sends the wake prompt for %s",
    async (runtime) => {
      const model = runtime === "opencode" ? "custom/absent-from-catalog" : undefined
      apiFetch
        .mockResolvedValueOnce({ bot: { id: "bot-butler", name: "Mireille", discriminator: "0042", avatarVersion: 0 } })
        .mockResolvedValueOnce({ conversation: { id: "dm-butler" } })
        .mockResolvedValueOnce({ message: { id: "msg-1" } })

      const checkpoints: OnboardingInitializationCheckpoint[] = []
      const steps: OnboardingInitializationStep[] = []
      const result = await initializeCommunityOnboarding({
        machineId: "machine-1",
        runtime,
        model,
        onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
        onProgress: (step) => steps.push(step),
      })

      expect(result).toEqual({
        dmChannelId: "dm-butler",
        botId: "bot-butler",
        botName: "Mireille",
      })
      expect(steps).toEqual(["creating-butler", "opening-dm", "waking-butler"])
      expect(owner.registry.collections.profiles.get("bot-butler")).toMatchObject({
        name: "Mireille",
        discriminator: "0042",
      })

      expect(apiFetch).toHaveBeenNthCalledWith(1, "/api/community/bots", expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          name: "Mireille",
          description: MANUAL_BUTLER_BIO,
          machineId: "machine-1",
          runtime,
          ...(model ? { model } : {}),
          image: "avatar:beam:butler-1",
          greet: false,
        }),
      }))
      expect(apiFetch).toHaveBeenNthCalledWith(2, "/api/community/channels", expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ type: "dm", userId: "bot-butler" }),
      }))
      expect(apiFetch).toHaveBeenNthCalledWith(3, "/api/community/channels/dm-butler/messages", expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          content: MANUAL_BUTLER_WAKE_PROMPT,
          nonce: "onboard-butler-wake:bot-butler",
        }),
      }))
      expect(apiFetch).toHaveBeenCalledTimes(3)
      expect(checkpoints.at(-1)).toEqual({
        bot: { id: "bot-butler", name: "Mireille", discriminator: "0042" },
        dmChannelId: "dm-butler",
        wakeSent: true,
      })
    },
  )

  it.each([undefined, null, "", "   "])("requires an explicit model for opencode when model is %j", async (model) => {
    await expect(
      initializeCommunityOnboarding({ machineId: "machine-1", runtime: "opencode", model }),
    ).rejects.toThrow("Choose a model before saving")
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it("resumes cleanly from a checkpoint without duplicating bot creation or DM creation", async () => {
    apiFetch
      .mockResolvedValueOnce({ bot: { id: "bot-butler", name: "Mireille", discriminator: "0042", avatarVersion: 0 } })
      .mockRejectedValueOnce(new Error("DM creation timed out"))

    let checkpoint: OnboardingInitializationCheckpoint = {}
    await expect(initializeCommunityOnboarding({
      machineId: "machine-1",
      runtime: "claude",
      onCheckpoint: (next) => { checkpoint = next },
    })).rejects.toThrow("DM creation timed out")

    expect(checkpoint).toEqual({
      bot: { id: "bot-butler", name: "Mireille", discriminator: "0042" },
    })

    apiFetch
      .mockResolvedValueOnce({ conversation: { id: "dm-butler" } })
      .mockResolvedValueOnce({ message: { id: "msg-1" } })

    const result = await initializeCommunityOnboarding({
      machineId: "machine-1",
      runtime: "claude",
      checkpoint,
      onCheckpoint: (next) => { checkpoint = next },
    })

    expect(result).toEqual({
      dmChannelId: "dm-butler",
      botId: "bot-butler",
      botName: "Mireille",
    })
    expect(apiFetch).toHaveBeenCalledTimes(4)
    expect(apiFetch).toHaveBeenNthCalledWith(3, "/api/community/channels", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ type: "dm", userId: "bot-butler" }),
    }))
    expect(apiFetch).toHaveBeenNthCalledWith(4, "/api/community/channels/dm-butler/messages", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        content: MANUAL_BUTLER_WAKE_PROMPT,
        nonce: "onboard-butler-wake:bot-butler",
      }),
    }))
  })

  it("skips already-completed wake message when resuming from a complete checkpoint", async () => {
    const result = await initializeCommunityOnboarding({
      machineId: "machine-1",
      runtime: "claude",
      checkpoint: {
        bot: { id: "bot-butler", name: "Mireille", discriminator: "0042" },
        dmChannelId: "dm-butler",
        wakeSent: true,
      },
    })

    expect(result).toEqual({
      dmChannelId: "dm-butler",
      botId: "bot-butler",
      botName: "Mireille",
    })
    expect(apiFetch).not.toHaveBeenCalled()
  })
})
