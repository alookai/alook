import aiBuilders from "@/components/brand/ai-builders.module.css"
import type { ThemePackRuntimeBundle } from "../theme-styles"
import {
  AiBuildersConversationBackdrop,
  AiBuildersInviteBackdrop,
  AiBuildersSidebarBackdrop,
} from "./ai-builders-decorations"

const aiBuildersPack: ThemePackRuntimeBundle = {
  bodyClass: aiBuilders.theme,
  decorations: {
    sidebarBackdrop: AiBuildersSidebarBackdrop,
    conversationBackdrop: AiBuildersConversationBackdrop,
    inviteBackdrop: AiBuildersInviteBackdrop,
  },
}

export default aiBuildersPack
