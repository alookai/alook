"use client"

import { useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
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
  const previousNextRef = useRef({ pathname: nextPathname, search: nextSearch })
  useEffect(() => {
    const previous = previousNextRef.current
    if (previous.pathname === nextPathname && previous.search === nextSearch) return
    previousNextRef.current = { pathname: nextPathname, search: nextSearch }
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
  const previousPathnameRef = useRef(nextPathname)
  useEffect(() => {
    if (previousPathnameRef.current === nextPathname) return
    previousPathnameRef.current = nextPathname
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
