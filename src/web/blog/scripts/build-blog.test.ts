import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HEAP_MB } from "../../../../scripts/ci/runners/run-web-typecheck.mjs";

const {
	spawnSyncMock,
	ensureParaglideMock,
	runValidateBlogAssetsCliMock,
	stageSharedBlogAssetsMock,
	validateBlogBuildMock,
	stageBlogStaticOutputMock,
} = vi.hoisted(() => ({
	spawnSyncMock: vi.fn(() => ({ status: 0, error: undefined })),
	ensureParaglideMock: vi.fn(),
	runValidateBlogAssetsCliMock: vi.fn(),
	stageSharedBlogAssetsMock: vi.fn(),
	validateBlogBuildMock: vi.fn(),
	stageBlogStaticOutputMock: vi.fn(() => ({
		buildId: "blog-test-build",
		postCount: 1,
		mirrorCount: 1,
		redirectCount: 0,
		ogRoutes: { openGraphPath: "/blog/og", twitterPath: "/blog/tw" },
	})),
}));

vi.mock("node:child_process", () => ({
	spawnSync: spawnSyncMock,
}));

vi.mock("../../scripts/ensure-paraglide.mjs", () => ({
	ensureParaglide: ensureParaglideMock,
}));

vi.mock("../src/lib/blog/validate-assets", () => ({
	runValidateBlogAssetsCli: runValidateBlogAssetsCliMock,
}));

vi.mock("./stage-shared-assets", () => ({
	stageSharedBlogAssets: stageSharedBlogAssetsMock,
}));

vi.mock("./validate-rendered", () => ({
	validateBlogBuild: validateBlogBuildMock,
}));

vi.mock("./stage-blog-output", () => ({
	stageBlogStaticOutput: stageBlogStaticOutputMock,
}));

async function runBuildBlogScript(
	nodeOptions?: string,
): Promise<Record<string, string | undefined>> {
	const prevNodeOptions = process.env.NODE_OPTIONS;
	if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
	else process.env.NODE_OPTIONS = nodeOptions;
	spawnSyncMock.mockClear();
	ensureParaglideMock.mockClear();
	vi.resetModules();
	try {
		await import("./build-blog");
		expect(ensureParaglideMock).toHaveBeenCalledTimes(1);
		expect(spawnSyncMock).toHaveBeenCalledTimes(1);
		const call = spawnSyncMock.mock.calls[0] as unknown as [
			string,
			string[],
			{ env: Record<string, string | undefined> },
		];
		expect(call[1].slice(1)).toEqual(["build", "blog"]);
		return call[2].env;
	} finally {
		if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = prevNodeOptions;
	}
}

describe("build-blog", () => {
	afterEach(() => {
		vi.resetModules();
	});

	it("injects the default 6144 MiB heap limit when NODE_OPTIONS is unset", async () => {
		const env = await runBuildBlogScript(undefined);
		expect(env.NODE_OPTIONS).toBe(`--max-old-space-size=${DEFAULT_HEAP_MB}`);
	});

	it("appends the default heap limit when other NODE_OPTIONS flags are set", async () => {
		const env = await runBuildBlogScript("--enable-source-maps");
		expect(env.NODE_OPTIONS).toBe(
			`--enable-source-maps --max-old-space-size=${DEFAULT_HEAP_MB}`,
		);
	});

	it("preserves explicit caller --max-old-space-size flags", async () => {
		const eqEnv = await runBuildBlogScript("--max-old-space-size=8192");
		expect(eqEnv.NODE_OPTIONS).toBe("--max-old-space-size=8192");
		const spaceEnv = await runBuildBlogScript("--max-old-space-size 8192");
		expect(spaceEnv.NODE_OPTIONS).toBe("--max-old-space-size 8192");
	});
});
