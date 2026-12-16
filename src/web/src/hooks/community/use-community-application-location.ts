"use client"

import { useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { usePathname, useSearchParams } from "next/navigation"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import {
  notifyCommunityApplicationLocation,
  readCommunityApplicationHref,
  readCommunityApplicationLocationSnapshot,
  readCommunityApplicationPathname,
  subscribeCommunityApplicationLocation,
  type CommunityApplicationLocationSnapshot,
} from "@/lib/community/navigation/application-location"

type CommunityApplicationSelectorPrimitive = string | number | boolean | null | undefined

const noopSubscribe = () => () => {}
const returnNull = () => null
const NO_APP_SNAPSHOT = Symbol("no-app-snapshot")
const returnNoAppSnapshot = (): typeof NO_APP_SNAPSHOT => NO_APP_SNAPSHOT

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

export function useCommunityApplicationPathnameSelector<T extends CommunityApplicationSelectorPrimitive>(
  selector: (pathname: string) => T,
): T {
  const nextPathname = usePathname() ?? ""
  const applicationNavigation = useContext(CommunityApplicationNavigation)
  const getSnapshot = useCallback((): T | typeof NO_APP_SNAPSHOT => {
    if (!applicationNavigation) return NO_APP_SNAPSHOT
    const pathname = readCommunityApplicationPathname()
    return pathname === null ? NO_APP_SNAPSHOT : selector(pathname)
  }, [applicationNavigation, selector])
  const selected = useSyncExternalStore(
    applicationNavigation ? subscribeCommunityApplicationLocation : noopSubscribe,
    getSnapshot,
    returnNoAppSnapshot,
  )
  const previousPathnameRef = useRef(nextPathname)
  useEffect(() => {
    if (previousPathnameRef.current === nextPathname) return
    previousPathnameRef.current = nextPathname
    if (applicationNavigation) notifyCommunityApplicationLocation()
  }, [applicationNavigation, nextPathname])
  return selected === NO_APP_SNAPSHOT ? selector(nextPathname) : selected
}

export function useCommunityApplicationSelector<T extends CommunityApplicationSelectorPrimitive>(
  selector: (snapshot: CommunityApplicationLocationSnapshot) => T,
  fallback: (nextPathname: string, nextSearchParams: ReturnType<typeof useSearchParams>) => T,
): T {
  const nextPathname = usePathname() ?? ""
  const nextSearchParams = useSearchParams()
  const nextSearch = nextSearchParams?.toString() ?? ""
  const applicationNavigation = useContext(CommunityApplicationNavigation)
  const getSnapshot = useCallback((): T | typeof NO_APP_SNAPSHOT => {
    if (!applicationNavigation) return NO_APP_SNAPSHOT
    const snapshot = readCommunityApplicationLocationSnapshot()
    return snapshot === null ? NO_APP_SNAPSHOT : selector(snapshot)
  }, [applicationNavigation, selector])
  const selected = useSyncExternalStore(
    applicationNavigation ? subscribeCommunityApplicationLocation : noopSubscribe,
    getSnapshot,
    returnNoAppSnapshot,
  )
  const previousNextRef = useRef({ pathname: nextPathname, search: nextSearch })
  useEffect(() => {
    const previous = previousNextRef.current
    if (previous.pathname === nextPathname && previous.search === nextSearch) return
    previousNextRef.current = { pathname: nextPathname, search: nextSearch }
    if (applicationNavigation) notifyCommunityApplicationLocation()
  }, [applicationNavigation, nextPathname, nextSearch])
  return selected === NO_APP_SNAPSHOT ? fallback(nextPathname, nextSearchParams) : selected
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
