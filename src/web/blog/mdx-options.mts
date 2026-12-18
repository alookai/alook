import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

interface ShikiTokenColorRule {
	scope: string | string[];
	settings: { foreground?: string; fontStyle?: string };
}

interface ShikiLightThemeRegistration {
	name: string;
	displayName: string;
	type: "light";
	fg: string;
	bg: string;
	colors: Record<string, string>;
	tokenColors: ShikiTokenColorRule[];
}

export const BLOG_CODE_LIGHT_BG = "#EFE7D8";

const INK = "#1F1A15";
const MUTED = "#5A5041";
const KEY = "#6B4C0B";
const STRING = "#8F3223";
const KEYWORD = "#2A4B82";
const FUNCTION = "#1F5E5B";
const NUMBER = "#2E5E2E";
const NAMESPACE = "#5C3D8C";
const ERROR = "#9C3324";

const rule = (scope: string | string[], foreground: string, fontStyle?: string): ShikiTokenColorRule =>
	fontStyle ? { scope, settings: { foreground, fontStyle } } : { scope, settings: { foreground } };

export const TECHNOSTALGIA_LIGHT_SHIKI_THEME: ShikiLightThemeRegistration = {
	name: "technostalgia-light",
	displayName: "Technostalgia Light",
	type: "light",
	fg: INK,
	bg: BLOG_CODE_LIGHT_BG,
	colors: { "editor.foreground": INK, "editor.background": BLOG_CODE_LIGHT_BG },
	tokenColors: [
		rule(["comment", "punctuation.definition.comment", "string.comment"], MUTED, "italic"),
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
		], MUTED),
		rule([
			"variable.parameter.function", "text.html.derivative", "storage.modifier.package",
			"storage.modifier.import", "storage.type.java", "markup.ignored", "markup.untracked",
		], INK),
		rule("markup.italic", INK, "italic"),
		rule("markup.bold", INK, "bold"),
		rule([
			"support", "property", "meta.property-name", "meta.object-literal.key", "entity.name.tag.yaml",
			"attribute.name", "entity.other.attribute-name", "invalid.deprecated.entity.other.attribute-name.html",
			"variable", "identifier", "punctuation.definition.list.begin.markdown", "markup.changed",
			"punctuation.definition.changed",
		], KEY),
		rule([
			"string", "string punctuation.section.embedded source", "string variable", "attribute.value",
			"source.regexp", "string.regexp", "string.regexp.character-class",
			"string.regexp constant.character.escape", "string.regexp source.ruby.embedded",
			"string.regexp string.regexp.arbitrary-repitition", "constant.other.reference.link", "string.other.link",
		], STRING),
		rule([
			"keyword", "keyword.operator", "keyword.operator.assignment.compound", "keyword.other.unit",
			"storage", "storage.type", "storage.type.class.jsdoc", "support.type.builtin",
			"support.type.primitive", "entity.name.tag", "tag.html", "entity.name.type", "type.identifier",
			"punctuation.definition.template-expression", "constant.language.undefined", "constant.language.null",
			"constant.language.import-export-all.ts", "meta.var.expr.ts", "meta.diff.header", "meta.output",
			"constant.other.character-class.regexp",
		], KEYWORD),
		rule("meta.separator", KEYWORD, "bold"),
		rule([
			"entity", "entity.name", "entity.name.function", "entity.other.attribute-name.html.vue",
			"meta.module-reference", "markup.quote", "markup.raw",
		], FUNCTION),
		rule(["markup.heading", "markup.heading entity.name"], FUNCTION, "bold"),
		rule(["markup.underline.link.markdown", "markup.underline.link.image.markdown"], FUNCTION, "underline"),
		rule([
			"constant", "constant.numeric", "number", "constant.language", "constant.language.boolean",
			"support.constant", "entity.name.constant", "variable.language", "meta.definition.variable",
			"keyword.operator.quantifier.regexp", "markup.inserted", "meta.diff.header.to-file",
			"punctuation.definition.inserted",
		], NUMBER),
		rule("namespace", NAMESPACE),
		rule("meta.diff.range", NAMESPACE, "bold"),
		rule([
			"invalid.broken", "invalid.deprecated", "invalid.illegal", "invalid.unimplemented",
			"invalid.illegal.character-not-allowed-here.html",
		], ERROR, "italic"),
		rule([
			"message.error", "markup.deleted", "meta.diff.header.from-file",
			"punctuation.definition.deleted", "brackethighlighter.unmatched",
		], ERROR),
		rule("carriage-return", INK, "italic underline"),
		rule(["invalid.illegal.unrecognized-tag.html"], ERROR, "normal"),
	],
};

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
					theme: { light: TECHNOSTALGIA_LIGHT_SHIKI_THEME, dark: "vitesse-dark" },
					keepBackground: false,
				},
			],
		],
	};
}

export const blogMdxOptions: BlogMdxOptions = createBlogMdxOptions();
