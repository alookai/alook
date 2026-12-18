import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

interface ShikiTokenColorRule {
	scope: string | string[];
	settings: { foreground?: string; fontStyle?: string };
}

interface ShikiThemeRegistration {
	name: string;
	displayName: string;
	type: "light" | "dark";
	fg: string;
	bg: string;
	colors: Record<string, string>;
	tokenColors: ShikiTokenColorRule[];
}

interface ShikiPalette {
	bg: string;
	ink: string;
	muted: string;
	key: string;
	string: string;
	keyword: string;
	fn: string;
	number: string;
	namespace: string;
	error: string;
}

export const BLOG_CODE_LIGHT_BG = "#EFE7D8";
export const BLOG_CODE_DARK_BG = "#161A24";

const rule = (scope: string | string[], foreground: string, fontStyle?: string): ShikiTokenColorRule =>
	fontStyle ? { scope, settings: { foreground, fontStyle } } : { scope, settings: { foreground } };

function buildTechnostalgiaShikiTheme(
	name: string,
	displayName: string,
	type: "light" | "dark",
	palette: ShikiPalette,
): ShikiThemeRegistration {
	return {
		name,
		displayName,
		type,
		fg: palette.ink,
		bg: palette.bg,
		colors: { "editor.foreground": palette.ink, "editor.background": palette.bg },
		tokenColors: [
			rule(["comment", "punctuation.definition.comment", "string.comment"], palette.muted, "italic"),
			rule([
				"delimiter", "delimiter.bracket", "punctuation", "punctuation.definition.string",
				"punctuation.support.type.property-name", "punctuation.definition.string.begin.html.vue",
				"punctuation.definition.string.end.html.vue", "punctuation.definition.string.begin.markdown",
				"punctuation.definition.string.end.markdown", "meta.brace", "meta.tag.block.any.html",
				"meta.tag.inline.any.html", "meta.tag.structure.input.void.html", "meta.type.annotation",
				"meta.embedded.block.github-actions-expression", "meta.objectliteral.ts",
				"storage.type.function.arrow", "keyword.operator.rest", "keyword.operator.spread",
				"keyword.operator.type.annotation", "keyword.operator.relational", "keyword.operator.assignment",
				"keyword.operator.type", "brackethighlighter.tag", "brackethighlighter.curly",
				"brackethighlighter.round", "brackethighlighter.square", "brackethighlighter.angle",
				"brackethighlighter.quote",
			], palette.muted),
			rule([
				"variable.parameter.function", "text.html.derivative", "storage.modifier.package",
				"storage.modifier.import", "storage.type.java", "markup.ignored", "markup.untracked",
			], palette.ink),
			rule("markup.italic", palette.ink, "italic"),
			rule("markup.bold", palette.ink, "bold"),
			rule([
				"support", "property", "meta.property-name", "meta.object-literal.key", "entity.name.tag.yaml",
				"attribute.name", "entity.other.attribute-name", "invalid.deprecated.entity.other.attribute-name.html",
				"variable", "identifier", "punctuation.definition.list.begin.markdown", "markup.changed",
				"punctuation.definition.changed",
			], palette.key),
			rule([
				"string", "string punctuation.section.embedded source", "string variable", "attribute.value",
				"source.regexp", "string.regexp", "string.regexp.character-class",
				"string.regexp constant.character.escape", "string.regexp source.ruby.embedded",
				"string.regexp string.regexp.arbitrary-repitition", "constant.other.reference.link", "string.other.link",
			], palette.string),
			rule([
				"keyword", "keyword.operator", "keyword.operator.assignment.compound", "keyword.other.unit",
				"storage", "storage.type", "storage.type.class.jsdoc", "support.type.builtin",
				"support.type.primitive", "entity.name.tag", "tag.html", "entity.name.type", "type.identifier",
				"punctuation.definition.template-expression", "constant.language.undefined", "constant.language.null",
				"constant.language.import-export-all.ts", "meta.var.expr.ts", "meta.diff.header", "meta.output",
				"constant.other.character-class.regexp",
			], palette.keyword),
			rule("meta.separator", palette.keyword, "bold"),
			rule([
				"entity", "entity.name", "entity.name.function", "entity.other.attribute-name.html.vue",
				"meta.module-reference", "markup.quote", "markup.raw",
			], palette.fn),
			rule(["markup.heading", "markup.heading entity.name"], palette.fn, "bold"),
			rule(["markup.underline.link.markdown", "markup.underline.link.image.markdown"], palette.fn, "underline"),
			rule([
				"constant", "constant.numeric", "number", "constant.language", "constant.language.boolean",
				"support.constant", "entity.name.constant", "variable.language", "meta.definition.variable",
				"keyword.operator.quantifier.regexp", "markup.inserted", "meta.diff.header.to-file",
				"punctuation.definition.inserted",
			], palette.number),
			rule("namespace", palette.namespace),
			rule("meta.diff.range", palette.namespace, "bold"),
			rule([
				"invalid.broken", "invalid.deprecated", "invalid.illegal", "invalid.unimplemented",
				"invalid.illegal.character-not-allowed-here.html",
			], palette.error, "italic"),
			rule([
				"message.error", "markup.deleted", "meta.diff.header.from-file",
				"punctuation.definition.deleted", "brackethighlighter.unmatched",
			], palette.error),
			rule("carriage-return", palette.ink, "italic underline"),
			rule(["invalid.illegal.unrecognized-tag.html"], palette.error, "normal"),
		],
	};
}

export const TECHNOSTALGIA_LIGHT_SHIKI_THEME: ShikiThemeRegistration = buildTechnostalgiaShikiTheme(
	"technostalgia-light",
	"Technostalgia Light",
	"light",
	{
		bg: BLOG_CODE_LIGHT_BG,
		ink: "#1F1A15",
		muted: "#5A5041",
		key: "#6B4C0B",
		string: "#8F3223",
		keyword: "#2A4B82",
		fn: "#1F5E5B",
		number: "#2E5E2E",
		namespace: "#5C3D8C",
		error: "#9C3324",
	},
);

export const TECHNOSTALGIA_DARK_SHIKI_THEME: ShikiThemeRegistration = buildTechnostalgiaShikiTheme(
	"technostalgia-dark",
	"Technostalgia Dark",
	"dark",
	{
		bg: BLOG_CODE_DARK_BG,
		ink: "#ECEEF4",
		muted: "#9AA0AD",
		key: "#D4C27A",
		string: "#E09F90",
		keyword: "#8BA4FF",
		fn: "#6CC4B0",
		number: "#8EC47A",
		namespace: "#C1A4F5",
		error: "#F28B82",
	},
);

export type BlogMdxOptions = {
  remarkPlugins: Array<string | [string, ...unknown[]]>
  rehypePlugins: Array<string | [string, ...unknown[]]>
}

export function createBlogMdxOptions(imageManifestHash?: string): BlogMdxOptions {
	const imagePluginPath = path.resolve(import.meta.dirname, "rehype-blog-images.mjs");
	const imagePlugin: string | [string, ...unknown[]] = imageManifestHash
		? [imagePluginPath, { manifestHash: imageManifestHash }]
		: imagePluginPath;
	return {
		remarkPlugins: [[require.resolve("remark-gfm"), { singleTilde: false }]],
		rehypePlugins: [
			imagePlugin,
			"rehype-slug",
			["rehype-autolink-headings", { behavior: "wrap" }],
			["rehype-external-links", { target: "_blank", rel: ["noopener", "noreferrer"] }],
			[
				"rehype-pretty-code",
				{
					theme: { light: TECHNOSTALGIA_LIGHT_SHIKI_THEME, dark: TECHNOSTALGIA_DARK_SHIKI_THEME },
					keepBackground: false,
				},
			],
		],
	};
}

export const blogMdxOptions: BlogMdxOptions = createBlogMdxOptions();
