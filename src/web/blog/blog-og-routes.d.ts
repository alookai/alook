export interface BlogIndexOgRoutes {
	readonly openGraphPath: string;
	readonly twitterPath: string;
}

export function getBlogIndexOgRoutes(): BlogIndexOgRoutes;
