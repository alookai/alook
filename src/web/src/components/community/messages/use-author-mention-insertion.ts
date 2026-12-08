"use client"

import { useCallback, useMemo, useRef } from "react"
import { formatHandle } from "@alook/shared"
import type { Member } from "@/lib/community/models/people"
import { useLatestRef } from "@/hooks/use-latest-ref"
import type { ComposerHandle, ComposerMention } from "./composer/composer"

type MentionIdentity = Pick<Member, "id" | "userId" | "name" | "discriminator">

function buildMentionIdentityKey(
  members: readonly MentionIdentity[],
  viewerUserId: string,
): string {
  let key = ""
  for (const member of members) {
    if (member.userId === viewerUserId) continue
    key += `\x01${member.userId}\0${member.name}\0${member.discriminator ?? ""}`
  }
  return key
}

type FallbackAuthorProfile = {
  name?: string | null
  discriminator?: string | null
}

export function useAuthorMentionInsertion({
  members,
  viewerUserId,
  resolveFallbackProfile,
}: {
  members: MentionIdentity[]
  viewerUserId: string
  resolveFallbackProfile?: (authorId: string) => FallbackAuthorProfile | null | undefined
}) {
  const composerRef = useRef<ComposerHandle>(null)
  const fallbackByTextRef = useRef(new Map<string, ComposerMention>())
  const resolveFallbackProfileRef = useLatestRef(resolveFallbackProfile)
  const identityKey = buildMentionIdentityKey(members, viewerUserId)
  const mentionMaps = useMemo(() => {
    const byUserId = new Map<string, ComposerMention>()
    const byText = new Map<string, ComposerMention>()
    const add = (userId: string, name: string, discriminator?: string) => {
      if (byUserId.has(userId)) return
      const mention: ComposerMention = {
        id: userId,
        label: discriminator ? formatHandle(name, discriminator) : name,
      }
      byUserId.set(userId, mention)
      const text = `@${mention.label}`
      if (!byText.has(text)) byText.set(text, mention)
    }
    const entries = identityKey.split("\x01")
    for (let i = 1; i < entries.length; i++) {
      const part = entries[i]!
      const first = part.indexOf("\0")
      const second = part.indexOf("\0", first + 1)
      if (first < 0 || second < 0) continue
      const userId = part.slice(0, first)
      const name = part.slice(first + 1, second)
      const discriminator = part.slice(second + 1) || undefined
      add(userId, name, discriminator)
    }
    return { byUserId, byText }
  }, [identityKey])

  const mentionMapsRef = useLatestRef(mentionMaps)

  const resolveAuthorMentionText = useCallback(
    (authorId: string) => {
      if (authorId === viewerUserId) return null
      const mention = mentionMaps.byUserId.get(authorId)
      if (mention) return `@${mention.label}`
      const fallback = resolveFallbackProfileRef.current?.(authorId)
      const name = fallback?.name?.trim()
      if (!name) return null
      const discriminator = fallback?.discriminator?.trim() || undefined
      const fallbackMention: ComposerMention = {
        id: authorId,
        label: discriminator ? formatHandle(name, discriminator) : name,
      }
      const text = `@${fallbackMention.label}`
      fallbackByTextRef.current.set(text, fallbackMention)
      return text
    },
    [mentionMaps, resolveFallbackProfileRef, viewerUserId],
  )
  const insertMentionText = useCallback((text: string) => {
    const mention = mentionMapsRef.current.byText.get(text) ?? fallbackByTextRef.current.get(text)
    if (mention) composerRef.current?.insertMentionAtCaret(mention)
  }, [mentionMapsRef])

  return { composerRef, resolveAuthorMentionText, insertMentionText }
}
