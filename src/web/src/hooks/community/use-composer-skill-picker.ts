"use client"

import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react"
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact-meta"
import type { SkillPageListItem } from "@/lib/community/media/page-bundle-api"
import { communityKeys } from "@/lib/query-keys"
import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"

export type SkillPickerCandidate = {
  id: string
  title: string
  excerpt?: string
}

const SLASH_SKILL_LIMIT = 6
const OWNED_SKILLS_STALE_TIME_MS = 60_000
const FALLBACK_QUERY_CLIENT = new QueryClient()

const toCandidate = (skill: SkillPageListItem): SkillPickerCandidate => ({
  id: skill.id,
  title: skill.title,
  ...(skill.excerpt ? { excerpt: skill.excerpt } : {}),
})

export function rankSlashSkillItems(
  skills: readonly SkillPageListItem[],
  query: string,
): SkillPickerCandidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return skills.slice(0, SLASH_SKILL_LIMIT).map(toCandidate)
  if (q.includes("/")) return []
  const score = (skill: SkillPageListItem) => {
    const title = skill.title.toLowerCase()
    if (title.startsWith(q)) return 0
    if (title.includes(q)) return 1
    return (skill.excerpt ?? "").toLowerCase().includes(q) ? 2 : -1
  }
  return skills
    .map((skill, index) => ({ skill, rank: score(skill), index }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, SLASH_SKILL_LIMIT)
    .map(({ skill }) => toCandidate(skill))
}

export function useComposerSkillPicker({
  enabled, scope, query, onClearSlashQuery,
}: {
  enabled: boolean
  scope: string
  query: string
  onClearSlashQuery: () => void
}) {
  const [armed, setArmed] = useState(false)
  const [pendingEntry, setPendingEntry] = useState<{ scope: string; page: AlookPageEmbed } | null>(null)
  const pendingPage = pendingEntry?.scope === scope ? pendingEntry.page : null
  const pendingPageRef = useRef<AlookPageEmbed | null>(null)
  const queryClient = useContext(QueryClientContext)
  const registry = useOptionalCommunityDbRegistry()
  const accountId = registry?.scopeId ?? "anon"
  const skillsQuery = useQuery<SkillPageListItem[]>(
    {
      queryKey: communityKeys.ownedSkillPages(accountId),
      enabled: Boolean(queryClient && enabled && armed),
      staleTime: OWNED_SKILLS_STALE_TIME_MS,
      refetchOnWindowFocus: false,
      retry: false,
      queryFn: async ({ signal }) => {
        const { listOwnedSkillPages } = await import("@/lib/community/media/page-bundle-api")
        return listOwnedSkillPages({ limit: 50, signal })
      },
    },
    queryClient ?? FALLBACK_QUERY_CLIENT,
  )

  useLayoutEffect(() => { pendingPageRef.current = pendingPage }, [pendingPage])

  const slashSkills = useMemo(
    () => (enabled && skillsQuery.data ? rankSlashSkillItems(skillsQuery.data, query) : []),
    [enabled, query, skillsQuery.data],
  )
  const slashSkillsRef = useRef<readonly SkillPickerCandidate[]>(slashSkills)
  useLayoutEffect(() => { slashSkillsRef.current = slashSkills }, [slashSkills])

  const armSkillFetch = useCallback(() => { if (enabled) setArmed(true) }, [enabled])
  const clearPendingPage = useCallback(() => {
    pendingPageRef.current = null
    setPendingEntry(null)
    notifyAutoReloadBlockerChanged()
  }, [])
  const selectSlashSkill = useCallback((skill: SkillPickerCandidate) => {
    onClearSlashQuery()
    const next: AlookPageEmbed = {
      kind: "alook_page",
      id: skill.id,
      type: "skill",
      title: skill.title,
      ...(skill.excerpt ? { excerpt: skill.excerpt } : {}),
    }
    pendingPageRef.current = next
    setPendingEntry({ scope, page: next })
    notifyAutoReloadBlockerChanged()
    trackAnalyticsEvent({
      kind: "operation",
      name: "composer.skill_attach",
      outcome: "ok",
      surface: "composer",
      target: "slash_picker",
    })
  }, [onClearSlashQuery, scope])

  return {
    slashSkills, slashSkillsRef, pendingPage, pendingPageRef,
    armSkillFetch, selectSlashSkill, clearPendingPage,
  }
}
