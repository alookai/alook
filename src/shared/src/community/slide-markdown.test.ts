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
      .alook-slide-title { animation: fadeIn 0.4s ease; }
    `;

    const scoped = scopeSlideThemeCss(raw, scope, base);
    expect(scoped).not.toContain("deck comment");
    expect(scoped).toContain(`${scope}{--slide-bg:#10141c;--slide-accent:#e07a5f}`);
    expect(scoped).toContain(`${scope}.alook-slide-stage,${scope} .alook-slide-stage{`);
    expect(scoped).toContain(`${scope} .alook-slide-canvas.hero-cover{background-image:url("${base}/bg_01.png")}`);
    expect(scoped).toContain(`@media (min-width: 640px){${scope} .alook-slide-title,${scope} .alook-slide-kicker{letter-spacing:0.04em}}`);
    expect(scoped).toContain("@keyframes akf-slides-p1-fadeIn{from{opacity:0}\nto{opacity:1}}");
    expect(scoped).toContain(`${scope} .alook-slide-title{animation:akf-slides-p1-fadeIn 0.4s ease}`);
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
    expect(scoped).not.toMatch(/(?:^|\n)body\s*\{/);
    expect(scoped).not.toContain("alert(1)");
    expect(scoped).toContain(`${scope} .alook-slide-canvas{color:#222}`);
    expect(scoped).toContain(`${scope} .alook-slide-title{font-size:48px}`);
    expect(scoped).toContain(`@supports (display: grid){${scope} .alook-slide-cols{gap:24px}}`);
    expect(scoped).toContain(`${scope} .alook-slide-kicker{opacity:0.9}`);
  });

  it("blocks P0-1 @-rule prelude/quote-escape breakout, P0-2 CRLF/continuation/src/cross-fade URLs, and P0-3 fixed/sticky/z-index spoofing", () => {
    const p0Payloads = [
      `@media all \\" { } body { background: red; } \\" { .a { color: green; } }`,
      `@media all } body { color: purple; }`,
      `@keyframes "quoted" { from { opacity: 0; } to { opacity: 1; } }`,
      `body\\20 .escaped { color: red; }`,
      `.alook-slide-canvas {\r\n`
        + `  background-image: \\75\r\nrl("//evil.example/leak.png");\r\n`
        + `  mask-image: url("ht\\\ntps://evil.example/a.png");\r\n`
        + `  border-image: src("https://evil.example/b.png");\r\n`
        + `  list-style-image: cross-fade(url("./assets/ok.png"), url("https://evil.example/c.png"));\r\n`
        + `  background: element(#app-root);\r\n`
        + `  content: -webkit-image-set("https://evil.example/d.png" 1x);\r\n`
        + `  --leak: //evil.example/proto-rel;\r\n`
        + `  position: fixed !important;\r\n`
        + `  z-index: 999999;\r\n`
        + `  opacity: 0.95;\r\n`
        + `}`,
      `:root { --p: fixed; position: var(--p) !important; contain: none !important; isolation: auto !important; }`,
      `:root::after { position: sticky; z-index: 11; color: #fff; }`,
      `.ok-layer { position: relative; z-index: 5 !important; background: rgb(255 255 255 / 10%); }`,
      `.auto-layer { position: absolute !important; z-index: auto; }`,
    ].join("\n");

    const scoped = scopeSlideThemeCss(p0Payloads, scope, base);
    expect(scoped).not.toContain("evil.example");
    expect(scoped).not.toContain("element(");
    expect(scoped).not.toContain("cross-fade");
    expect(scoped).not.toContain("src(");
    expect(scoped).not.toContain("position:fixed");
    expect(scoped).not.toContain("position:var(--p)");
    expect(scoped).not.toContain("contain:");
    expect(scoped).not.toContain("isolation:");
    expect(scoped).not.toContain("sticky");
    expect(scoped).not.toContain("999999");
    expect(scoped).not.toContain("z-index:11");
    expect(scoped).not.toContain("@media all");
    expect(scoped).not.toContain("escaped");
    expect(scoped).not.toMatch(/(?:^|\n)body\s*\{/);
    expect(scoped).toContain(`${scope} .alook-slide-canvas{opacity:0.95}`);
    expect(scoped).toContain(`${scope} .ok-layer{position:relative;z-index:5 !important;background:rgb(255 255 255 / 10%)}`);
    expect(scoped).toContain(`${scope} .auto-layer{position:absolute !important;z-index:auto}`);
  });

  it("handles 50 KiB ReDoS-shaped CSS, directive, and inline link inputs in linear time (P1-1)", () => {
    const start = performance.now();
    scopeSlideThemeCss(`.a{background:url(${" ".repeat(48_000)}}`, scope, base);
    const spacedImportant = scopeSlideThemeCss(`.a{z-index:5${" ".repeat(40_000)}!important;position:relative${" ".repeat(10_000)}!important}`, scope, base);
    expect(spacedImportant).toContain("z-index:5");
    expect(spacedImportant).toContain("position:relative");
    parseSlidesDeck(`<!--kicker:${" ".repeat(48_000)}\n# Title`);
    parseSlideInline("[a](".repeat(12_000));
    parseSlideInline(`${"[a](x".repeat(12_000)})`);
    parseSlideInline(`${"[".repeat(100_000)}] `);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("blocks brace scope-escape in custom property values and nested non-at-rule blocks (RedTeam #4)", () => {
    const escapeCss = [
      `:root { --a: "} .evil { position: fixed; z-index: 2147483647; color: red }"; color: #111; }`,
      `.alook-slide-canvas { --b: { } .evil2 { position: fixed; z-index: 999999; }; color: #222; }`,
      `.alook-slide-title { color: #333; }`,
    ].join("\n");
    const scoped = scopeSlideThemeCss(escapeCss, scope, base);
    expect(scoped).not.toContain(".evil");
    expect(scoped).not.toContain(".evil2");
    expect(scoped).not.toContain("2147483647");
    expect(scoped).not.toContain("position:fixed");
    expect(scoped).toContain(`${scope}{color:#111}`);
    expect(scoped).toContain(`${scope} .alook-slide-title{color:#333}`);
  });

  it("blocks sibling combinators (+ / ~) on root, qualified root, .alook-slide-stage, and leading combinators (RedTeam P2-B / P1-3)", () => {
    const siblingEscapeCss = [
      `+ div { display: none; }`,
      `~ .outside { color: red; }`,
      `:root + .host-chrome { display: none; }`,
      `:root ~ .host-sidebar { color: red; }`,
      `html + div { opacity: 0; }`,
      `body ~ * { visibility: hidden; }`,
      `body:not(.x) + .host-ui { display: none; }`,
      `:host + .sibling { background: black; }`,
      `.alook-slide-stage + .app-bar { display: none; }`,
      `.alook-slide-stage ~ .modal { display: none; }`,
      `.alook-slide-stage[data-theme] ~ .host-ui2 { display: none; }`,
      `:root .safe-child { color: #123456; }`,
      `:root .inner-a + .inner-b { color: #abcdef; }`,
      `.alook-slide-stage .safe-descendant { color: #654321; }`,
    ].join("\n");
    const scoped = scopeSlideThemeCss(siblingEscapeCss, scope, base);
    expect(scoped).not.toContain(".outside");
    expect(scoped).not.toContain(".host-chrome");
    expect(scoped).not.toContain(".host-sidebar");
    expect(scoped).not.toContain(".host-ui");
    expect(scoped).not.toContain(".host-ui2");
    expect(scoped).not.toContain(".sibling");
    expect(scoped).not.toContain(".app-bar");
    expect(scoped).not.toContain(".modal");
    expect(scoped).not.toContain("opacity:0");
    expect(scoped).not.toContain("visibility:hidden");
    expect(scoped).toContain(`${scope} .safe-child{color:#123456}`);
    expect(scoped).toContain(`${scope} .inner-a + .inner-b{color:#abcdef}`);
    expect(scoped).toContain(`${scope}.alook-slide-stage .safe-descendant,${scope} .alook-slide-stage .safe-descendant{color:#654321}`);
  });

  it("strips all, content-visibility, contain, position:fixed, and root overflow/clip overrides including quote/nested/keyframe/-webkit-clip-path bypasses while keeping normal slide theme CSS", () => {
    const css = [
      `:root { all: unset !important; overflow: visible !important; overflow-y: auto; contain: none; content-visibility: visible; --slide-accent: #C84B31; color: #111; }`,
      `HTML { overflow-x: visible !important; clip-path: none; -webkit-clip-path: none !important; background: #faf6ee; }`,
      `.alook-slide-stage { overflow: visible; clip: auto; font-family: Georgia, serif; }`,
      `:root:not([title=") "]) { overflow: visible !important; color: #222; }`,
      `:root:not(:is(.nope) .x) { overflow: visible !important; clip-path: none; color: #333; }`,
      `.alook-slide-stage:not([data-x=") "]) { overflow-block: visible; overflow-inline: visible; overflow-clip-margin: 99px; color: #444; }`,
      `@keyframes esc { from, to { overflow: visible; clip-path: none; -webkit-clip-path: none; opacity: 1; } }`,
      `.alook-slide-card { position: fixed; all: revert; overflow: hidden; background-color: #fffdf8; color: #1f1a15; }`,
    ].join("\n");
    const scoped = scopeSlideThemeCss(css, scope, base);
    expect(scoped).not.toContain("all:");
    expect(scoped).not.toContain("contain:");
    expect(scoped).not.toContain("content-visibility:");
    expect(scoped).not.toContain("position:fixed");
    expect(scoped).not.toContain("overflow:visible");
    expect(scoped).not.toContain("overflow-x:visible");
    expect(scoped).not.toContain("overflow-y:auto");
    expect(scoped).not.toContain("overflow-block:");
    expect(scoped).not.toContain("overflow-inline:");
    expect(scoped).not.toContain("overflow-clip-margin:");
    expect(scoped).not.toContain("clip-path:");
    expect(scoped).not.toContain("-webkit-clip-path:");
    expect(scoped).not.toContain("clip:");
    expect(scoped).toContain(`${scope}{--slide-accent:#C84B31;color:#111}`);
    expect(scoped).toContain(`${scope}{background:#faf6ee}`);
    expect(scoped).toContain(`${scope}.alook-slide-stage,${scope} .alook-slide-stage{font-family:Georgia, serif}`);
    expect(scoped).toContain(`${scope}:not([title=") "]){color:#222}`);
    expect(scoped).toContain(`${scope}:not(:is(.nope) .x){color:#333}`);
    expect(scoped).toContain(`from, to{opacity:1}`);
    expect(scoped).toContain(`${scope} .alook-slide-card{overflow:hidden;background-color:#fffdf8;color:#1f1a15}`);
  });

  it("handles nested conditional at-rules iteratively, drops unclosed blocks, and rewrites multiple urls", () => {
    const body = `.box{color:red;background-image:url("assets/a.png"),url("assets/b.png")}`;
    const nested = `${"@layer{".repeat(500)}${body}${"}".repeat(500)}`;
    const scoped = scopeSlideThemeCss(nested, scope, base);
    expect(scoped).toContain(
      `${scope} .box{color:red;background-image:url("${base}/a.png"),url("${base}/b.png")}`,
    );

    const unclosed = "@media (min-width: 10px) { .kept { color: blue; } @layer { .dropped { color: red; }";
    const unclosedScoped = scopeSlideThemeCss(unclosed, scope, base);
    expect(unclosedScoped).toBe("");

    const trailingPrelude = "@media (min-width: 10px) { .kept { color: blue; } stray-token }";
    expect(scopeSlideThemeCss(trailingPrelude, scope, base)).toContain(`${scope} .kept{color:blue}`);
  });
});
