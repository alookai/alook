export type DesktopChromePlatform = "macos" | "windows" | "linux" | "unknown"

export type DesktopChromeMode =
  | "integrated-left-controls"
  | "integrated-right-controls"
  | "native-frame-strip"
  | "none"

export type DesktopMaximizeButtonState = "idle" | "hover" | "pressed"

type DesktopChromeInsets = Readonly<{
  left: number
  right: number
  height: number
}>

export type DesktopMaximizeButtonRect = Readonly<{
  x: number
  y: number
  width: number
  height: number
}>

export type DesktopChromeSnapshot = Readonly<{
  chromeMode: DesktopChromeMode
  insets: DesktopChromeInsets
  isFullscreen: boolean
  isMaximized: boolean
  isWindowFocused: boolean
  supportsSnapHover: boolean
  maximizeButtonState: DesktopMaximizeButtonState
}>

export type DesktopWindowActions = Readonly<{
  minimize: () => Promise<void>
  toggleMaximize: () => Promise<void>
  close: () => Promise<void>
  reportMaximizeButtonRect: (rect: DesktopMaximizeButtonRect | null) => void
}>

export interface DesktopWindowChromeAdapter {
  getSnapshot(): DesktopChromeSnapshot
  subscribe(listener: () => void): () => void
  readonly windowActions: DesktopWindowActions
  onNativeCloseTabRequest(handler: () => void): () => void
}
