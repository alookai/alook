"use client"

import { createElement } from "react"
import { errors_lazy_target_settings } from "#paraglide/messages/errors_lazy_target_settings"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"
import type { ServerSettingsHostProps } from "../shell/server-settings-host"

type LazyServerSettingsHostInputProps = Omit<ServerSettingsHostProps, "ServerSettingsComponent">

const serverSettingsHostLazy = createPreloadableLazy(
  () => Promise.all([
    import("./server-settings"),
    import("../shell/server-settings-host"),
  ]).then(([{ ServerSettings }, { ServerSettingsHost }]) =>
    function LoadedServerSettingsHost(props: LazyServerSettingsHostInputProps) {
      return createElement(ServerSettingsHost, { ...props, ServerSettingsComponent: ServerSettings })
    },
  ),
  undefined,
  { stage: "settings", displayLabel: errors_lazy_target_settings },
)

export const LazyServerSettingsHost = serverSettingsHostLazy.Component

export function preloadServerSettings(): void {
  if (isDataSaverEnabled()) return
  void serverSettingsHostLazy.preload().catch(() => undefined)
}
