import type { Preview, ReactRenderer } from "@storybook/nextjs-vite"
import type { StoryContext } from "storybook/internal/types"
import { mswLoader } from "msw-storybook-addon/csf3"
import { previewNetworkHandlers, startPreviewNetwork } from "../preview/network"
import { MINIMAL_VIEWPORTS } from "storybook/viewport"
import { installDocumentAppearance, installStoryDocumentAppearance, WorkbenchFrame } from "../preview/workbench-frame"
import "../preview/styles.css"

type StoryAuditRuntimeHooks = {
  beforeEach?: (context: StoryContext<ReactRenderer>) => void | (() => void)
  afterEach?: (context: StoryContext<ReactRenderer>) => void | Promise<void>
}

function getAuditHooks(): StoryAuditRuntimeHooks | undefined {
  return (globalThis as { __alookStoryAuditHooks?: StoryAuditRuntimeHooks }).__alookStoryAuditHooks
}

const preview: Preview = {
  beforeAll: installDocumentAppearance,
  beforeEach: (context) => {
    const cleanupAppearance = installStoryDocumentAppearance(
      context.title,
      Boolean(context.parameters.isolatedThemeSurface),
    )
    const cleanupAudit = getAuditHooks()?.beforeEach?.(context)
    return () => {
      cleanupAudit?.()
      cleanupAppearance?.()
    }
  },
  afterEach: async (context) => {
    await getAuditHooks()?.afterEach?.(context)
  },
  loaders: [mswLoader(startPreviewNetwork)],
  globalTypes: {
    theme: { description: "Product theme", toolbar: { title: "Theme", icon: "circlehollow", items: ["light", "dark"], dynamicTitle: true } },
  },
  initialGlobals: { theme: "light" },
  parameters: {
    msw: previewNetworkHandlers,
    nextjs: { appDirectory: true },
    controls: { matchers: { color: /(background|color)$/i, date: /Date$/i } },
    viewport: { options: MINIMAL_VIEWPORTS },
    options: { storySort: { order: ["Catalog", "Web", ["Foundations", "Business", "Pages"], "Blog"] } },
    a11y: { test: "todo" },
  },
  decorators: [(Story, context) => (
    <WorkbenchFrame
      mode={context.globals.theme === "dark" ? "dark" : "light"}
      blog={context.title.startsWith("Blog/")}
      isolatedSurface={Boolean(context.parameters.isolatedThemeSurface)}
    >
      <Story />
    </WorkbenchFrame>
  )],
}

export default preview
