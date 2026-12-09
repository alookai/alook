import shipmas from "@/components/brand/shipmas.module.css"
import type { ThemePackRuntimeBundle } from "../theme-styles"
import {
  ShipmasInviteBackdrop,
  ShipmasMainBackdrop,
  ShipmasSidebarBackdrop,
} from "./shipmas-decorations"

const shipmasPack: ThemePackRuntimeBundle = {
  bodyClass: shipmas.theme,
  decorations: {
    sidebarBackdrop: ShipmasSidebarBackdrop,
    mainBackdrop: ShipmasMainBackdrop,
    inviteBackdrop: ShipmasInviteBackdrop,
  },
}

export default shipmasPack
