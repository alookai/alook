import { describe, expect, it } from "vitest";
import {
  countSlideClicks,
  defaultSlideFontForTheme,
  isSafeSlideAssetName,
  normalizeSlideClassNames,
  normalizeSlideHexColor,
  parseSlideAssetPath,
  parseSlideBlocks,
  parseSlideInline,
  parseSlidesDeck,
  partitionSlideBlocks,
  resolveSlideImageSrc,
  serializeSlidesDeck,
} from "./slide-markdown";
import { scopeSlideThemeCss, SLIDE_THEME_CSS_MAX_BYTES } from "./slide-theme-css";

describe("slide-markdown", () => {
  it("round-trips deck directives, per-slide directives, per-slide accent, class names, and fenced ---", () => {
    const input = [
      "<!-- theme: editorial -->",
      "<!-- font: mono -->",
      "<!-- accent: #3D67A8 -->",
      "<!-- kicker: Launch Q4 -->",
      "<!-- class: hero-cover warm_glow -->",
      "",
      "# Alook Slides",
      "",
      "```yaml",
      "---",
      "inside: fence",
      "```",
      "",
      "---",
      "",
      "<!-- layout: split -->",
      "<!-- tone: inverted -->",
      "<!-- accent: #C84B31 -->",
      "<!-- class: split-accent -->",
      "<!-- clicks -->",
      "",
      "## Architecture",
      "",
      "- Step one",
      "- Step two",
      "",
      "![Diagram](./assets/arch_01.png)",
    ].join("\n");

    const parsed = parseSlidesDeck(input);
    expect(parsed.theme).toBe("editorial");
    expect(parsed.font).toBe("mono");
    expect(parsed.accent).toBe("#3D67A8");
    expect(parsed.slides).toHaveLength(2);
    expect(parsed.slides[0]).toMatchObject({
      layout: "cover",
      kicker: "Launch Q4",
      tone: "surface",
      classNames: ["hero-cover", "warm_glow"],
      clicks: false,
    });
    expect(parsed.slides[0]!.body).toContain("---\ninside: fence");
    expect(parsed.slides[1]).toMatchObject({
      layout: "split",
      tone: "inverted",
      accent: "#C84B31",
      classNames: ["split-accent"],
      clicks: true,
    });
    expect(countSlideClicks(parsed.slides[1]!)).toBe(2);

    const serialized = serializeSlidesDeck(parsed);
    expect(parseSlidesDeck(serialized)).toEqual(parsed);
  });

  it("defaults to alook-light + sans, normalizes alook alias, defaults paper/editorial to serif, and omits default directives on serialize", () => {
    const def = parseSlidesDeck("# Default Deck");
    expect(def.theme).toBe("alook-light");
    expect(def.font).toBe("sans");
    expect(serializeSlidesDeck(def)).not.toContain("<!-- theme:");
    expect(serializeSlidesDeck(def)).not.toContain("<!-- font:");

    const alias = parseSlidesDeck("<!-- theme: alook -->\n\n# Alias Deck");
    expect(alias.theme).toBe("alook-light");
    expect(alias.font).toBe("sans");
    expect(serializeSlidesDeck(alias)).not.toContain("<!-- theme:");

    const dark = parseSlidesDeck("<!-- theme: alook-dark -->\n\n# Night Deck");
    expect(dark.theme).toBe("alook-dark");
    expect(dark.font).toBe("sans");
    expect(serializeSlidesDeck(dark)).toContain("<!-- theme: alook-dark -->");
    expect(serializeSlidesDeck(dark)).not.toContain("<!-- font:");
    expect(parseSlidesDeck(serializeSlidesDeck(dark))).toEqual(dark);

    const paper = parseSlidesDeck("<!-- theme: paper -->\n\n# Paper Deck");
    expect(paper.font).toBe("serif");
    expect(defaultSlideFontForTheme("editorial")).toBe("serif");
    expect(defaultSlideFontForTheme("swiss")).toBe("sans");

    const explicitSerif = parseSlidesDeck("<!-- font: serif -->\n\n# Custom Font");
    expect(explicitSerif.theme).toBe("alook-light");
    expect(explicitSerif.font).toBe("serif");
    expect(serializeSlidesDeck(explicitSerif)).toContain("<!-- font: serif -->");
  });

  it("supports distinct deck and slide-1 accent overrides and rejects invalid hex or class tokens", () => {
    const deck = parseSlidesDeck([
      "<!-- accent: #112233 -->",
      "<!-- layout: cover -->",
      "<!-- accent: #f0a -->",
      "<!-- class: good-cls bad.cls <script> ok_2 -->",
      "# Cover",
    ].join("\n"));

    expect(deck.accent).toBe("#112233");
    expect(deck.slides[0]?.accent).toBe("#f0a");
    expect(deck.slides[0]?.classNames).toEqual(["good-cls", "ok_2"]);
    expect(normalizeSlideHexColor("red")).toBeUndefined();
    expect(normalizeSlideHexColor("#12345")).toBeUndefined();
    expect(normalizeSlideHexColor("#abc;color:red")).toBeUndefined();
    expect(normalizeSlideClassNames("a b..c <x> d-1")).toEqual(["a", "d-1"]);
  });

  it("validates asset paths and blocks XSS / traversal URLs", () => {
    expect(isSafeSlideAssetName("hero-1.png")).toBe(true);
    expect(isSafeSlideAssetName("anim.gif")).toBe(true);
    expect(isSafeSlideAssetName("evil.svg")).toBe(false);
    expect(isSafeSlideAssetName("../secret.png")).toBe(false);
    expect(parseSlideAssetPath("./assets/chart.webp")).toBe("chart.webp");
    expect(parseSlideAssetPath("assets/photo.jpg")).toBe("photo.jpg");
    expect(parseSlideAssetPath("./assets/%2e%2e%2fsecret.png")).toBeNull();
    expect(parseSlideAssetPath("./assets/../secret.png")).toBeNull();

    expect(resolveSlideImageSrc("./assets/a.png", "/api/community/pages/p1/assets?sourceMessageId=m1"))
      .toBe("/api/community/pages/p1/assets/a.png?sourceMessageId=m1");
    expect(resolveSlideImageSrc("https://example.com/x.png", "/p/tok/assets")).toBe("https://example.com/x.png");
    expect(resolveSlideImageSrc("javascript:alert(1)", "/p/tok/assets")).toBeNull();
    expect(resolveSlideImageSrc("data:image/svg+xml,<svg/>", "/p/tok/assets")).toBeNull();

    const tokens = parseSlideInline("Click [bad](javascript:alert(1)) and [ok](https://alook.ai/a_(b)) **now** *fast*");
    expect(tokens).toEqual([
      { type: "text", text: "Click " },
      { type: "text", text: "bad" },
      { type: "text", text: " and " },
      { type: "link", text: "ok", href: "https://alook.ai/a_(b)" },
      { type: "text", text: " " },
      { type: "bold", text: "now" },
      { type: "text", text: " " },
      { type: "italic", text: "fast" },
    ]);
    // Linear time on pathological ReDoS-shaped inputs
    expect(parseSlideInline(`[\\](${"!".repeat(2000)}`).length).toBeGreaterThan(0);

    const blocks = parseSlideBlocks("## Left\n\n|||\n\n> Wise words\n> — Author");
    expect(blocks).toEqual([
      { type: "heading", level: 2, text: "Left" },
      { type: "col-break" },
      { type: "quote", text: "Wise words", attribution: "Author" },
    ]);

    // Edge cases: empty deck, leading empty section, fenced code, ordered list, image, paragraph break, inline code/unclosed/whitespace URL, %ZZ, 9-class cap
    expect(parseSlidesDeck("").slides[0]?.body).toBe("# Untitled deck");
    expect(parseSlidesDeck("\n---\n\n## Second").slides).toHaveLength(1);
    expect(normalizeSlideClassNames("c1 c2 c3 c4 c5 c6 c7 c8 c9")).toHaveLength(8);
    expect(parseSlideAssetPath("./assets/%ZZ.png")).toBeNull();
    expect(parseSlideBlocks("1. One\n2. Two\n\nPara line 1\nPara line 2\n```ts\nconst x = 1\n```\n![Alt](./assets/a.png)")).toEqual([
      { type: "list", ordered: true, items: ["One", "Two"] },
      { type: "paragraph", text: "Para line 1 Para line 2" },
      { type: "code", language: "ts", code: "const x = 1" },
      { type: "image", alt: "Alt", src: "./assets/a.png" },
    ]);
    expect(parseSlideInline("Run `cmd` with [unclosed and *lone and [sp](https://ex.com/a b)")).toEqual([
      { type: "text", text: "Run " },
      { type: "code", text: "cmd" },
      { type: "text", text: " with [unclosed and *lone and [sp](https://ex.com/a b)" },
    ]);
    const twoCol = partitionSlideBlocks({ layout: "two-col", body: "## Heading\n\n- A\n- B\n\n|||\n\n- C", clicks: true });
    expect(twoCol.kind).toBe("two-col");
    if (twoCol.kind === "two-col") expect(twoCol.leftClicks).toBe(2);
  });
});

describe("slide-theme-css", () => {
  const scope = '[data-slide-scope="slides-p1"]';
  const base = "/api/community/pages/p1/assets";

  it("scopes selectors, @media/@supports, preserves @keyframes, and rewrites ./assets/ URLs", () => {
    const raw = `
      /* deck comment */
      :root { --slide-bg: #10141c; --slide-accent: #e07a5f; }
      .alook-slide-stage { background: radial-gradient(circle, #182030, #0d1017); }
      .alook-slide-canvas.hero-cover { background-image: url("./assets/bg_01.png"); }
      @media (min-width: 640px) {
        .alook-slide-title, .alook-slide-kicker { letter-spacing: 0.04em; }
      }
      @keyframes fadeIn {
        from { opacity: 0; }
        to { opacity: 1; }
      }
    `;

    const scoped = scopeSlideThemeCss(raw, scope, base);
    expect(scoped).not.toContain("deck comment");
    expect(scoped).toContain(`${scope}{--slide-bg:#10141c;--slide-accent:#e07a5f}`);
    expect(scoped).toContain(`${scope}.alook-slide-stage,${scope} .alook-slide-stage{`);
    expect(scoped).toContain(`${scope} .alook-slide-canvas.hero-cover{background-image:url("${base}/bg_01.png")}`);
    expect(scoped).toContain(`@media (min-width: 640px){${scope} .alook-slide-title,${scope} .alook-slide-kicker{letter-spacing:0.04em}}`);
    expect(scoped).toContain("@keyframes fadeIn{from{opacity:0}\nto{opacity:1}}");
  });

  it("blocks @import, external/data url(), javascript:, expression(), behavior, and </style> breakout", () => {
    const malicious = `
      @import url("https://evil.example/a.css");
      @charset "utf-8";
      @namespace svg url(http://www.w3.org/2000/svg);
      .alook-slide-canvas {
        background-image: url("https://evil.example/track.png");
        list-style-image: url(data:image/svg+xml,<svg/>);
        mask-image: url(../secret.png);
        width: expression(alert(1));
        behavior: url(xss.htc);
        -moz-binding: url("x.xml#xss");
        content: "javascript:alert(1)";
        color: #111111;
      }
      </style><script>alert(1)</script ><style>
      .alook-slide-title { font-weight: 700; }
    `;

    const scoped = scopeSlideThemeCss(malicious, scope, base);
    expect(scoped).not.toMatch(/@import|@charset|@namespace/i);
    expect(scoped).not.toContain("evil.example");
    expect(scoped).not.toContain("data:");
    expect(scoped).not.toContain("secret.png");
    expect(scoped).not.toMatch(/expression|behavior|-moz-binding|javascript:/i);
    expect(scoped).not.toContain("</style");
    expect(scoped).not.toContain("<script");
    expect(scoped).toContain(`${scope} .alook-slide-canvas{color:#111111}`);
    expect(scoped).toContain(`${scope} .alook-slide-title{font-weight:700}`);
  });

  it("returns empty string when theme.css exceeds 64 KiB", () => {
    const oversized = `.alook-slide-title { color: red; }\n`.repeat(Math.ceil((SLIDE_THEME_CSS_MAX_BYTES + 100) / 35));
    expect(scopeSlideThemeCss(oversized, scope, base)).toBe("");
  });

  it("blocks CSS-escaped url(), image-set(), stray closing brace, unclosed quotes, and handles @supports/body/unclosed comments (B1)", () => {
    const payloads = `
      /* unclosed comment check handled separately */
      .alook-slide-canvas {
        background-image: \\75rl("https://evil.example/leak.png");
        mask-image: u\\72l(data:image/svg+xml,<svg/>);
        border-image: image-set("https://evil.example/a.png" 1x);
        content: "unclosed quote;
        color: #222;
      }
      } body { background: red; }
      body .alook-slide-title { font-size: 48px; }
      @supports (display: grid) {
        .alook-slide-cols { gap: 24px; }
      }
      <script>alert(1)</script>
      .alook-slide-kicker { opacity: 0.9; }
      /* trailing unclosed comment
    `;
    const scoped = scopeSlideThemeCss(payloads, scope, base);
    expect(scoped).not.toContain("evil.example");
    expect(scoped).not.toContain("image-set");
    expect(scoped).not.toContain("unclosed quote");
    expect(scoped).not.toContain("background:red");
    expect(scoped).not.toContain("alert(1)");
    expect(scoped).toContain(`${scope} .alook-slide-canvas{color:#222}`);
    expect(scoped).toContain(`${scope} .alook-slide-title{font-size:48px}`);
    expect(scoped).toContain(`@supports (display: grid){${scope} .alook-slide-cols{gap:24px}}`);
    expect(scoped).toContain(`${scope} .alook-slide-kicker{opacity:0.9}`);
  });
});
