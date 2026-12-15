import { describe, expect, it, vi } from "vitest";
import { requestBlogDiscoveryManifest } from "./blog-worker-client";

const manifest = {
	version: 1 as const,
	posts: [{
		slug: "why-we-built-alook",
		title: "Why We Built Alook",
		date: "2026-05-15",
		author: "Gus",
		excerpt: "The origin story.",
	}],
};

describe("blog discovery RPC client", () => {
	it("returns a validated manifest from BLOG_WORKER RPC", async () => {
		const getDiscoveryManifest = vi.fn().mockResolvedValue(manifest);
		await expect(requestBlogDiscoveryManifest({
			worker: { getDiscoveryManifest },
			required: true,
		})).resolves.toEqual(manifest);
		expect(getDiscoveryManifest).toHaveBeenCalledOnce();
	});

	it("returns null when BLOG_WORKER is absent and discovery is optional", async () => {
		await expect(requestBlogDiscoveryManifest({ required: false })).resolves.toBeNull();
	});

	it("throws when BLOG_WORKER is absent and discovery is required", async () => {
		await expect(requestBlogDiscoveryManifest({ required: true })).rejects.toThrow("BLOG_WORKER");
	});

	it("rejects malformed RPC payloads instead of returning partial discovery", async () => {
		await expect(requestBlogDiscoveryManifest({
			worker: { getDiscoveryManifest: async () => ({ version: 2, posts: [] }) },
			required: true,
		})).rejects.toThrow();
	});

	it("times out hung Blog discovery RPC calls", async () => {
		await expect(requestBlogDiscoveryManifest({
			worker: { getDiscoveryManifest: () => new Promise(() => {}) },
			required: true,
			timeoutMs: 10,
		})).rejects.toThrow("timed out");
	});
});
