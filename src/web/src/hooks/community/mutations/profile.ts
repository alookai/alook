"use client"

import { parseCommunitySelfProfileRead, type CommunitySelfProfileRead } from "@alook/shared"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"

import { useCallback } from "react"

import { useCommunityMutationOrigin } from "../community-origin"
import { webSdk } from "@/lib/alook-sdk"
import { useMutation } from "@tanstack/react-query"
import { beginCommunityProfileSeed, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"

export type UpdateProfileArgs = {
  assertActive?: ActiveViewGuard
  name?: string
  aboutMe?: string
  statusEmoji?: string | null
  statusText?: string | null
}

export type UpdateProfileMutationResult = CommunitySelfProfileRead

export function useUpdateProfile() {
  const origin = useCommunityMutationOrigin()
  type Intent = UpdateProfileArgs & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<UpdateProfileMutationResult, Error, Intent>({
    mutationKey: ["community", "profile-command"], scope: { id: "community-profile-command" }, gcTime: 0,
    mutationFn: async ({ original, assertActive, ...patch }) => {
      origin.assert(original); assertActive?.()
      const snapshot = beginCommunityProfileSeed(origin.registry)
      const profile = parseCommunitySelfProfileRead(
        await origin.runWith(
          original,
          (options) => webSdk.me.updateProfile<unknown>(patch, options),
          { signal: assertActive?.signal, assertActive },
        ),
        original.viewerId!,
      )
      origin.assert(original); assertActive?.()
      await writeCommunityProfilePatches([{
        id: profile.id,
        ...(patch.name !== undefined || patch.aboutMe !== undefined ? { identityAbout: { ...(patch.name === undefined ? {} : { name: profile.name }), ...(patch.aboutMe === undefined ? {} : { aboutMe: profile.aboutMe }) } } : {}),
        ...(patch.statusEmoji !== undefined || patch.statusText !== undefined ? { status: { ...(patch.statusEmoji === undefined ? {} : { statusEmoji: profile.statusEmoji }), ...(patch.statusText === undefined ? {} : { statusText: profile.statusText }) } } : {}),
      }], snapshot.registry, { snapshot, command: true })
      return profile
    },
  })
  const capture = useCallback((input: UpdateProfileArgs): Intent => { input.assertActive?.(); return { ...input, original: origin.begin().token } }, [origin])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}

export type UploadUserAvatarArgs = { file: File; assertActive?: ActiveViewGuard }
export type UploadUserAvatarResult = { url: string; avatarVersion: number }

export function useUploadUserAvatar() {
  const origin = useCommunityMutationOrigin()
  type Intent = UploadUserAvatarArgs & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<UploadUserAvatarResult, Error, Intent>({
    mutationKey: ["community", "profile-avatar-command"],
    scope: { id: "community-profile-command" },
    gcTime: 0,
    mutationFn: async ({ file, original, assertActive }) => {
      origin.assertOwner(original)
      assertActive?.()
      const snapshot = beginCommunityProfileSeed(origin.registry)
      const formData = new FormData()
      formData.append("file", file)
      const data = await origin.runWithOwner(
        original,
        (options) => webSdk.me.uploadAvatar(formData, options),
        { signal: assertActive?.signal, assertActive },
      )
      origin.assertOwner(original)
      assertActive?.()
      if (original.viewerId) {
        await writeCommunityProfilePatches(
          [{ id: original.viewerId, avatar: { avatar: data.url, avatarVersion: data.avatarVersion } }],
          snapshot.registry,
          { snapshot, command: true },
        )
      }
      return data
    },
  })
  const capture = useCallback((input: UploadUserAvatarArgs): Intent => {
    input.assertActive?.()
    return { ...input, original: origin.begin().token }
  }, [origin])
  const assertCurrent = useCallback((args: Intent) => {
    origin.assertOwner(args.original)
    args.assertActive?.()
  }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
