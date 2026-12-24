import { describe, expect, it } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import {
  DesktopPlatformIcon,
  formatInstallerSizeLabel,
  InstallerSizeBadge,
} from "./platform-icon"

describe("platform-icon and installer size helpers", () => {
  it("formats real installer byte counts and suppresses empty or tiny placeholder values", () => {
    expect(formatInstallerSizeLabel(undefined)).toBeUndefined()
    expect(formatInstallerSizeLabel(Number.NaN)).toBeUndefined()
    expect(formatInstallerSizeLabel(0)).toBeUndefined()
    expect(formatInstallerSizeLabel(1000)).toBeUndefined()
    expect(formatInstallerSizeLabel(5_114_776)).toBe("4.9 MB")
    expect(formatInstallerSizeLabel(7_064_055)).toBe("6.7 MB")
    expect(formatInstallerSizeLabel(86_817_272)).toBe("83 MB")
  })

  it.each(["macos", "ios", "windows", "linux", "android", "unknown"] as const)(
    "renders the matching platform icon without polluting accessible text for %s",
    (platform) => {
      const { container } = render(<DesktopPlatformIcon platform={platform} />)
      const icon = container.querySelector(`[data-platform-icon="${platform}"]`)
      expect(icon).not.toBeNull()
      expect(icon).toHaveAttribute("aria-hidden", "true")
      expect(container.textContent).toBe("")
    },
  )

  it("renders InstallerSizeBadge only when sizeLabel is present", () => {
    const { rerender } = render(<InstallerSizeBadge sizeLabel={undefined} />)
    expect(screen.queryByTestId("hero-download-size")).toBeNull()

    rerender(<InstallerSizeBadge sizeLabel="~7 MB" testId="custom-size" />)
    expect(screen.getByTestId("custom-size")).toHaveTextContent("~7 MB")
  })
})
