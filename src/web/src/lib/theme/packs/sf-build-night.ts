import sfBuildNight from "@/components/brand/sf-build-night.module.css"
import type { ThemePackRuntimeBundle } from "../theme-styles"
import {
  SfBuildNightConversationBackdrop,
  SfBuildNightInviteBackdrop,
  SfBuildNightSidebarBackdrop,
} from "./sf-build-night-decorations"

const sfBuildNightPack: ThemePackRuntimeBundle = {
  bodyClass: sfBuildNight.theme,
  decorations: {
    sidebarBackdrop: SfBuildNightSidebarBackdrop,
    conversationBackdrop: SfBuildNightConversationBackdrop,
    inviteBackdrop: SfBuildNightInviteBackdrop,
  },
}

export default sfBuildNightPack
