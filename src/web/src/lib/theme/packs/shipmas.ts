import shipmas from "@/components/brand/shipmas.module.css"
import type { ThemePackRuntimeBundle } from "../theme-styles"
import {
  ShipmasInviteBackdrop,
  ShipmasMainBackdrop,
  ShipmasSidebarBackdrop,
  ShipmasSidebarControls,
} from "./shipmas-decorations"

const shipmasPack: ThemePackRuntimeBundle = {
  bodyClass: shipmas.theme,
  decorations: {
    sidebarBackdrop: ShipmasSidebarBackdrop,
    sidebarFooter: ShipmasSidebarControls,
    mainBackdrop: ShipmasMainBackdrop,
    inviteBackdrop: ShipmasInviteBackdrop,
  },
}

export default shipmasPack
