import festiveLights from "@/components/brand/festive-lights.module.css"
import type { ThemePackRuntimeBundle } from "../theme-styles"
import {
  FestiveLightsInviteBackdrop,
  FestiveLightsMainBackdrop,
  FestiveLightsSidebarBackdrop,
  FestiveLightsSidebarControls,
} from "./festive-lights-decorations"

const festiveLightsPack: ThemePackRuntimeBundle = {
  bodyClass: festiveLights.theme,
  decorations: {
    sidebarBackdrop: FestiveLightsSidebarBackdrop,
    sidebarFooter: FestiveLightsSidebarControls,
    mainBackdrop: FestiveLightsMainBackdrop,
    inviteBackdrop: FestiveLightsInviteBackdrop,
  },
}

export default festiveLightsPack
