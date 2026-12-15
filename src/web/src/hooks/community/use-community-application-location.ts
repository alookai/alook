"use client"

import { useContext, useEffect, useMemo, useSyncExternalStore } from "react"
import { usePathname, useSearchParams } from "next/navigation"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import {
  notifyCommunityApplicationLocation,
  readCommunityApplicationHref,
  readCommunityApplicationPathname,
  subscribeCommunityApplicationLocation,
} from "@/lib/community/navigation/application-location"

const noopSubscribe = () => () => {}
const returnNull = () => null

function useResolvedCommunityApplicationHref() {
  const nextPathname = usePathname() ?? ""
  const nextSearchParams = useSearchParams()
  const nextSearch = nextSearchParams?.toString() ?? ""
  const applicationNavigation = useContext(CommunityApplicationNavigation)
  const appHref = useSyncExternalStore(
    applicationNavigation ? subscribeCommunityApplicationLocation : noopSubscribe,
    applicationNavigation ? readCommunityApplicationHref : returnNull,
    returnNull,
  )
  useEffect(() => {
    if (applicationNavigation) notifyCommunityApplicationLocation()
  }, [applicationNavigation, nextPathname, nextSearch])
  const isAppHref = applicationNavigation && appHref !== null
  const href = isAppHref
    ? appHref
    : nextSearch
      ? `${nextPathname}?${nextSearch}`
      : nextPathname
  return { href, isAppHref, nextSearchParams }
}

export function useCommunityApplicationHref(): string {
  return useResolvedCommunityApplicationHref().href
}

export function useCommunityApplicationPathname(): string {
  const nextPathname = usePathname() ?? ""
  const applicationNavigation = useContext(CommunityApplicationNavigation)
  const appPathname = useSyncExternalStore(
    applicationNavigation ? subscribeCommunityApplicationLocation : noopSubscribe,
    applicationNavigation ? readCommunityApplicationPathname : returnNull,
    returnNull,
  )
  useEffect(() => {
    if (applicationNavigation) notifyCommunityApplicationLocation()
  }, [applicationNavigation, nextPathname])
  return applicationNavigation && appPathname !== null ? appPathname : nextPathname
}

export function useCommunityApplicationLocation() {
  const { href, isAppHref, nextSearchParams } = useResolvedCommunityApplicationHref()
  const queryIndex = href.indexOf("?")
  const pathname = queryIndex === -1 ? href : href.slice(0, queryIndex)
  const search = queryIndex === -1 ? "" : href.slice(queryIndex + 1)
  const appSearchParams = useMemo(
    () => (isAppHref ? new URLSearchParams(search) : null),
    [isAppHref, search],
  )
  return {
    href,
    pathname,
    search,
    searchParams: appSearchParams ?? nextSearchParams,
  }
}
