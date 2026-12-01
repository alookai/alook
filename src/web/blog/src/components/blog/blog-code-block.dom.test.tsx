import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BlogCodeBlock } from "./blog-code-block";

describe("BlogCodeBlock", () => {
  const writeText = vi.fn();

  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a copy button and copies the code block contents", async () => {
    render(
      <BlogCodeBlock>
        <code>{"pnpm check\nalook inbox pull"}</code>
      </BlogCodeBlock>,
    );

    const copyButton = screen.getByRole("button", { name: "Copy code" });
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("pnpm check\nalook inbox pull");
    });
    expect(screen.getByRole("button", { name: "Copied code" }).getAttribute("data-copied")).toBe("true");
  });
});
