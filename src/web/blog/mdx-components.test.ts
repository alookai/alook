import { describe, expect, it } from "vitest";
import { isValidElement } from "react";
import { BlogCodeBlock } from "@blog/components/blog/blog-code-block";
import { useMDXComponents } from "./mdx-components";

describe("useMDXComponents", () => {
  it("suppresses MDX h1 so the page template owns the single H1", () => {
    const components = useMDXComponents({});
    expect(components.h1).toBeTypeOf("function");
    const renderH1 = components.h1 as (props: Record<string, unknown>) => unknown;
    expect(renderH1({})).toBeNull();
  });

  it("wraps MDX tables in a horizontal scroll container and maps pre to BlogCodeBlock", () => {
    const components = useMDXComponents({});
    expect(components.pre).toBe(BlogCodeBlock);
    expect(components.table).toBeTypeOf("function");
    const renderTable = components.table as (props: { children: null }) => unknown;
    const wrapped = renderTable({ children: null });
    expect(isValidElement(wrapped)).toBe(true);
    if (isValidElement<{ className?: string; "data-blog-table-scroll"?: boolean }>(wrapped)) {
      expect(wrapped.props.className).toBe("blog-table-scroll");
      expect(wrapped.props["data-blog-table-scroll"]).toBe(true);
    }
  });

  it("preserves passed-through components", () => {
    const p = () => "paragraph";
    const components = useMDXComponents({ p });
    expect(components.p).toBe(p);
  });
});
