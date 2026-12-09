// Shapes shared by fetch.ts (writes data/) and render.ts (reads it).

// A project as listed in profile.json; fetch.ts fills in `stars`.
export type Project = {
	name: string;
	repo: string;
	kind: string;
	description: string;
	tagline: string;
	install: string;
	stars: string;
	href: string;
	logo: string;
};
export type Count = {count: number; query: string};
export type GitHubStats = {
	created_at: string;
	followers: number;
	public_repos: number;
	prs: number;
	prs_merged: number;
	year: number;
	contributions_year: number;
	contributions_all: number;
	streak_current: number;
	streak_longest: number;
	languages: Record<string, number>;
};
export type Snapshot = {
	projects: Project[];
	stars: number | null;
	issues: Count | null;
	prs: Count | null;
	github: GitHubStats | null;
};
// One [date, contributions] pair per day for the last 53 weeks, starting on a Sunday.
export type Calendar = [string, number][];

export function slugify(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}
