import { useEffect, type ReactNode } from "react"
import { useTheme } from "next-themes"
import { ThemeProvider } from "../../web/src/components/theme/theme-provider"
import { injectBrandCjkFontStylesheet } from "../../web/src/lib/brand-cjk-font"
import { TooltipProvider } from "../../web/src/components/ui/tooltip"
import { DEFAULT_THEME_PACK_ID, THEME_MODE_ATTR, THEME_PACK_ATTR } from "../../web/src/lib/theme/registry"
import theme from "../../web/src/components/brand/technostalgia-community"
import { caveat, dmMono, dmSans, literata } from "../../web/src/app/fonts"

const fonts = [dmSans, dmMono, caveat, literata].map((font) => font.variable)
const blogScopes = new Set<symbol>()
const isolatedThemeScopes = new Set<symbol>()
let appearanceActive = false

function applyDocumentSurface() {
  if (!appearanceActive) return
  document.body.classList.toggle(theme.theme, blogScopes.size === 0 && isolatedThemeScopes.size === 0)
  document.body.classList.toggle("blog-shell", blogScopes.size > 0)
}

export function installDocumentAppearance() {
  appearanceActive = true
  applyDocumentSurface()
  document.documentElement.classList.add(...fonts)
  return () => {
    appearanceActive = false
    blogScopes.clear()
    isolatedThemeScopes.clear()
    document.body.classList.remove(theme.theme)
    document.body.classList.remove("blog-shell")
    document.documentElement.classList.remove(...fonts)
  }
}

export function installStoryDocumentAppearance(title: string, isolatedThemeSurface = false) {
  const isBlog = title.startsWith("Blog/")
  if (!isBlog && !isolatedThemeSurface) return
  const scope = Symbol(title)
  if (isBlog) blogScopes.add(scope)
  if (isolatedThemeSurface) isolatedThemeScopes.add(scope)
  applyDocumentSurface()
  return () => {
    blogScopes.delete(scope)
    isolatedThemeScopes.delete(scope)
    applyDocumentSurface()
  }
}

function ToolbarThemeSync({ mode }: { mode: string }) {
  const { theme, setTheme } = useTheme()
  useEffect(() => {
    if (theme !== mode) setTheme(mode)
    const locale = document.documentElement.lang
      || (globalThis as { __ALOOK_LOCALE__?: string }).__ALOOK_LOCALE__
    if (locale === "zh-CN") injectBrandCjkFontStylesheet()
  }, [mode, setTheme, theme])
  return null
}

export function WorkbenchFrame({
  mode,
  blog = false,
  isolatedSurface = false,
  children,
}: {
  mode: string
  blog?: boolean
  isolatedSurface?: boolean
  children: ReactNode
}) {
  const surfaceProps = isolatedSurface
    ? undefined
    : {
        [THEME_PACK_ATTR]: DEFAULT_THEME_PACK_ID,
        className: blog ? "blog-shell" : theme.theme,
      }
  return (
    <ThemeProvider attribute={["class", THEME_MODE_ATTR, "data-tn-mode"]} forcedTheme={mode} defaultTheme={mode} enableSystem={false} storageKey="storybook-theme">
      <ToolbarThemeSync mode={mode} />
      <div data-slot="app-safe-bounds" aria-hidden className="app-safe-viewport app-safe-overlay-viewport pointer-events-none invisible fixed" />
      <TooltipProvider><div data-storybook-product-surface {...surfaceProps}>{children}</div></TooltipProvider>
    </ThemeProvider>
  )
}
