import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runValidateBlogAssetsCli } from "../src/lib/blog/validate-assets";
import { stageBlogStaticOutput } from "./stage-blog-output";
import { stageSharedBlogAssets } from "./stage-shared-assets";
import { validateBlogBuild } from "./validate-rendered";
import { buildTypecheckEnv } from "../../../../scripts/ci/runners/run-web-typecheck.mjs";
import { ensureParaglide } from "../../scripts/ensure-paraglide.mjs";

const blogDir = fileURLToPath(new URL("../", import.meta.url));
const webRoot = resolve(blogDir, "..");
ensureParaglide(webRoot);

let validationExitCode = 0;
runValidateBlogAssetsCli(
	resolve(blogDir, "src/content"),
	resolve(blogDir, "public"),
	{
		log: console.log.bind(console),
		error: console.error.bind(console),
		exit: (code) => {
			validationExitCode = code;
		},
	},
);
if (validationExitCode !== 0) {
	process.exit(validationExitCode);
}

stageSharedBlogAssets(webRoot);

const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const result = spawnSync(process.execPath, [nextBin, "build", "blog"], {
	cwd: webRoot,
	stdio: "inherit",
	env: buildTypecheckEnv(process.env),
});
if (result.error) throw result.error;
if (result.status !== 0) {
	process.exit(result.status ?? 1);
}

validateBlogBuild(blogDir);
const staged = stageBlogStaticOutput(blogDir);
console.log(
	`Built Blog static export: build ID (${staged.buildId}), ${staged.postCount} discovery posts, ${staged.mirrorCount} Markdown mirrors, ${staged.redirectCount} Markdown redirects, and index OG routes (${staged.ogRoutes.openGraphPath}, ${staged.ogRoutes.twitterPath}).`,
);
