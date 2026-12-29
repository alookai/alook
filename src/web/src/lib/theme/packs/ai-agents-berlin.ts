import aiAgentsBerlin from "@/components/brand/ai-agents-berlin.module.css"
import type { ThemePackRuntimeBundle } from "../theme-styles"
import {
  AiAgentsBerlinConversationBackdrop,
  AiAgentsBerlinInviteBackdrop,
  AiAgentsBerlinSidebarBackdrop,
} from "./ai-agents-berlin-decorations"

const aiAgentsBerlinPack: ThemePackRuntimeBundle = {
  bodyClass: aiAgentsBerlin.theme,
  decorations: {
    sidebarBackdrop: AiAgentsBerlinSidebarBackdrop,
    conversationBackdrop: AiAgentsBerlinConversationBackdrop,
    inviteBackdrop: AiAgentsBerlinInviteBackdrop,
  },
}

export default aiAgentsBerlinPack
