import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import {
  useCreateServer,
  useJoinServer,
  useTransferServerOwnership,
  useUpdateServer,
  useUploadServerIcon,
} from "./mutations/servers"
import { useResolveOrCreateInvite, useRevokeInvite } from "./mutations/invites"
import { useAddOwnedBotToServer, useBanMember, useUnbanMember } from "./mutations/members"
import {
  useDissolveGroupDm,
  useInviteGroupDmMembers,
  useRemoveGroupDmMember,
  useRenameGroupDm,
} from "./use-group-dm-mutations"
import { useMemesPanel } from "./use-memes"

const apiFetch = vi.hoisted(() => vi.fn())
const prepareMemeUpload = vi.hoisted(() => vi.fn())

vi.mock("@/lib/api/client", () => ({ apiFetch, toastApiError: vi.fn() }))
vi.mock("@/lib/community/memes/meme-media", () => ({ prepareMemeUpload }))

beforeEach(() => {
  apiFetch.mockReset()
  prepareMemeUpload.mockReset()
})

async function createWrapper() {
  const owner = await createCommunityQueryOwner()
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true },
      children,
    )
  return { ...owner, wrapper }
}

describe("community SDK mutation wiring", () => {
  it("routes group DM invite, rename, member removal, and dissolve through @alook/sdk", async () => {
    const { wrapper } = await createWrapper()
    apiFetch
      .mockResolvedValueOnce({ ok: true, addedUserIds: ["u2"], memberCount: 3 })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => ({
      invite: useInviteGroupDmMembers("g1"),
      rename: useRenameGroupDm("g1"),
      remove: useRemoveGroupDmMember("g1"),
      dissolve: useDissolveGroupDm("g1"),
    }), { wrapper })

    await act(async () => {
      await result.current.invite.mutateAsync(["u2"])
      await result.current.rename.mutateAsync("Team")
      await result.current.remove.mutateAsync({ userId: "u2", isSelf: false })
      await result.current.dissolve.mutateAsync()
    })
    expect(apiFetch.mock.calls.map(([p, o]) => `${(o as { method?: string })?.method ?? "GET"} ${p}`)).toEqual([
      "POST /api/community/channels/g1/members",
      "PATCH /api/community/channels/g1",
      "DELETE /api/community/channels/g1/members/u2",
      "DELETE /api/community/channels/g1",
    ])
  })

  it("routes server create, URL-decoded invite join, update, transfer, and icon upload", async () => {
    const { wrapper } = await createWrapper()
    const responses = [
      { server: { id: "s1" } },
      { serverId: "s1" },
      { serverId: "s1" },
      { name: "Renamed" },
      {
        serverId: "s1", ownerId: "u2",
        oldOwnerMember: { id: "m1", userId: "viewer", role: "member" },
        newOwnerMember: { id: "m2", userId: "u2", role: "owner" },
      },
      { url: "https://cdn.test/icon.png" },
    ]
    apiFetch.mockImplementation(async (_p: string, opts?: { assertActive?: () => void }) => {
      opts?.assertActive?.()
      return responses.shift()
    })
    const { result } = renderHook(() => ({
      create: useCreateServer(), join: useJoinServer(), update: useUpdateServer(),
      transfer: useTransferServerOwnership(), uploadIcon: useUploadServerIcon(),
    }), { wrapper })
    await act(async () => {
      await result.current.create.mutateAsync({ name: "S" })
      await result.current.join.mutateAsync({ inviteCode: "https://alook.ai/c/invite/code%201" })
      await result.current.join.mutateAsync({ inviteCode: "https://alook.ai/c/invite/%ZZ" })
      await result.current.update.mutateAsync({ serverId: "s1", name: "Renamed" })
      await result.current.transfer.mutateAsync({ serverId: "s1", targetUserId: "u2" })
      await result.current.uploadIcon.mutateAsync({ serverId: "s1", file: new File(["x"], "icon.png") })
    })
    expect(apiFetch.mock.calls.map(([p, o]) => `${(o as { method?: string })?.method ?? "GET"} ${p}`)).toEqual([
      "POST /api/community/servers", "POST /api/community/invites/code%201/join",
      "POST /api/community/invites/%25ZZ/join", "PATCH /api/community/servers/s1",
      "POST /api/community/servers/s1/transfer-ownership", "POST /api/community/servers/s1/icon",
    ])
  })

  it("routes invite creation and revocation through @alook/sdk", async () => {
    const { client, wrapper } = await createWrapper()
    client.setQueryData(communityKeys.invites("s1"), { observed: true, invites: [{ code: "c1" }] })
    apiFetch
      .mockResolvedValueOnce({ invite: { token: "c1", maxUses: 5, uses: 0, expiresAt: null } })
      .mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => ({
      create: useResolveOrCreateInvite("s1"),
      revoke: useRevokeInvite(),
    }), { wrapper })

    const guard = Object.assign(() => {}, { signal: new AbortController().signal })
    await act(async () => {
      await result.current.create.mutateAsync({ currentUserId: "viewer", assert: guard, forceNew: true, maxUses: 5 })
      await result.current.revoke.mutateAsync({ serverId: "s1", code: "c1" })
    })
    expect(apiFetch.mock.calls.map(([p, o]) => `${(o as { method?: string })?.method ?? "GET"} ${p}`)).toEqual([
      "POST /api/community/servers/s1/invites",
      "DELETE /api/community/invites/c1",
    ])
  })

  it("routes member ban, unban, and owned-bot add through @alook/sdk", async () => {
    const { wrapper } = await createWrapper()
    apiFetch.mockResolvedValue(undefined)
    const { result } = renderHook(() => ({
      ban: useBanMember(),
      unban: useUnbanMember(),
      addBot: useAddOwnedBotToServer(),
    }), { wrapper })

    await act(async () => {
      await result.current.ban.mutateAsync({ serverId: "s1", memberId: "m1", userId: "u1", reason: "spam" })
      await result.current.unban.mutateAsync({ serverId: "s1", userId: "u1" })
      await result.current.addBot.mutateAsync({ serverId: "s1", userId: "b1" })
    })
    expect(apiFetch.mock.calls.map(([p, o]) => `${(o as { method?: string })?.method ?? "GET"} ${p}`)).toEqual([
      "POST /api/community/servers/s1/bans",
      "DELETE /api/community/servers/s1/bans/u1",
      "POST /api/community/servers/s1/members",
    ])
  })

  it("routes meme upload FormData through webSdk.memes.create", async () => {
    const { wrapper } = await createWrapper()
    const file = new File(["img"], "cat.png", { type: "image/png" })
    prepareMemeUpload.mockResolvedValueOnce({ file, thumbnailBlob: null, width: 64, height: 64 })
    apiFetch.mockResolvedValueOnce({
      deduped: false,
      meme: {
        id: "me1",
        attachmentId: "a1",
        url: "/m.png",
        thumbnailUrl: null,
        contentType: "image/png",
        createdAt: 1,
        lastUsedAt: 1,
      },
    })
    const { result } = renderHook(() => useMemesPanel(false), { wrapper })

    await act(async () => {
      await result.current.upload.mutateAsync(file)
    })
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/memes",
      expect.objectContaining({ method: "POST", body: expect.any(FormData) }),
    )
  })
})
