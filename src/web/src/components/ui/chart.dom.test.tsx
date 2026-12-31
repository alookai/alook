import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { ChartContainer, ChartTooltipContent } from "./chart"

describe("ChartTooltipContent locale formatting", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("formats numeric tooltip values using the active Paraglide locale", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      const view = render(
        <ChartContainer config={{ tokens: { label: "Tokens" } }}>
          <ChartTooltipContent
            active
            label="tokens"
            payload={[{ name: "tokens", value: 12345, dataKey: "tokens" } as never]}
          />
        </ChartContainer>,
      )
      expect(screen.getByText((12345).toLocaleString(locale))).toBeInTheDocument()
      view.unmount()
    }
  })
})
