const serialized = JSON.stringify({
	version: 1,
	posts: [{
		slug: "why-we-built-alook",
		title: "Why We Built Alook",
		date: "2026-05-15",
		author: "Gus",
		excerpt: "The origin story.",
	}],
});

export function getBlogDiscoveryManifestJson(): string {
	return serialized;
}
