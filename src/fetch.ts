// Fetches everything the README shows into data/. Each source is fetched
// independently; when one fails, the last good value in data/snapshot.json is
// kept so a flaky API never blanks a number on the profile.
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import sharp from 'sharp';
import {type Calendar, type Count, type GitHubStats, type Project, type Snapshot, slugify} from './data.ts';
import {LOGIN, short} from './shared.ts';

const LOGO_SIZE = 96;

const token = process.env.GITHUB_TOKEN;

// Shows up as an annotation on the Actions run, not just in the log.
function warn(title: string, message: string): void {
	console.warn(process.env.GITHUB_ACTIONS ? `::warning title=${title}::${message}` : `warn: ${title}: ${message}`);
}

async function get(url: string, init: RequestInit = {}): Promise<Response> {
	const res = await fetch(url, {...init, signal: AbortSignal.timeout(30_000)});
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	return res;
}

async function github<T>(path: string): Promise<T> {
	const headers: Record<string, string> = {
		accept: 'application/vnd.github+json',
		'x-github-api-version': '2022-11-28',
	};
	if (token) headers.authorization = `Bearer ${token}`;
	return (await get(`https://api.github.com/${path}`, {headers})).json() as Promise<T>;
}

// The projects are curated by hand in profile.json; only their star counts are live.
async function fetchProjects(): Promise<Project[]> {
	const {projects} = JSON.parse(await readFile('profile.json', 'utf8')) as {projects: Omit<Project, 'stars'>[]};
	if (!projects?.length) throw new Error('profile.json has no projects');
	return Promise.all(projects.map(async p => {
		const {stargazers_count} = await github<{stargazers_count: number}>(`repos/${p.repo}`);
		return {...p, stars: short(stargazers_count)};
	}));
}

// Contributions, streaks, PRs and languages, after Giorgi Kobaidze's fetch.py
// (github.com/georgekobaidze/georgekobaidze, MIT). With the Actions token these
// are public contributions only; a PROFILE_TOKEN PAT adds private ones.
// An expired or revoked PROFILE_TOKEN falls back to the Actions token rather
// than freezing the stats.
let graphqlToken = process.env.PROFILE_TOKEN || token;

async function graphql<T>(query: string, variables: Record<string, unknown>, attempt = 1): Promise<T> {
	if (!graphqlToken) throw new Error('GraphQL needs GITHUB_TOKEN or PROFILE_TOKEN');
	const res = await fetch('https://api.github.com/graphql', {
		method: 'POST',
		headers: {authorization: `bearer ${graphqlToken}`, 'content-type': 'application/json'},
		body: JSON.stringify({query, variables}),
		signal: AbortSignal.timeout(60_000),
	});
	if ((res.status === 401 || res.status === 403) && graphqlToken !== token && token) {
		warn('PROFILE_TOKEN', `GraphQL returned HTTP ${res.status}; using GITHUB_TOKEN (public contributions only)`);
		graphqlToken = token;
		return graphql(query, variables);
	}
	if (res.status >= 500 && attempt < 3) {
		await new Promise(r => setTimeout(r, 3000 * attempt));
		return graphql(query, variables, attempt + 1);
	}
	if (!res.ok) throw new Error(`GraphQL: HTTP ${res.status}`);
	const body = await res.json() as {data: T; errors?: {message: string}[]};
	if (body.errors?.length) throw new Error(`GraphQL: ${body.errors.map(e => e.message).join('; ')}`);
	return body.data;
}

const PROFILE_QUERY = `query($login: String!) {
  user(login: $login) {
    createdAt
    followers { totalCount }
    repositories(ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) { totalCount }
    pullRequests { totalCount }
    merged: pullRequests(states: MERGED) { totalCount }
    contributionsCollection { contributionYears }
    top: repositories(ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, first: 100, orderBy: {field: STARGAZERS, direction: DESC}) {
      nodes { stargazerCount languages(first: 20) { edges { size node { name } } } }
    }
  }
}`;

type Profile = {user: {
	createdAt: string;
	followers: {totalCount: number};
	repositories: {totalCount: number};
	pullRequests: {totalCount: number};
	merged: {totalCount: number};
	contributionsCollection: {contributionYears: number[]};
	top: {nodes: {stargazerCount: number; languages: {edges: {size: number; node: {name: string}}[]}}[]};
}};
type YearData = {contributionCalendar: {totalContributions: number; weeks: {contributionDays: {date: string; contributionCount: number}[]}[]}};

function iso(d: Date): string {
	return d.toISOString().slice(0, 10);
}

function addDays(d: Date, n: number): Date {
	return new Date(d.getTime() + n * 864e5);
}

// The current streak may end yesterday when today has no contributions yet.
function streaks(days: Map<string, number>, today: Date): [number, number] {
	let longest = 0;
	let run = 0;
	for (const d of [...days.keys()].filter(d => d <= iso(today)).sort()) {
		run = days.get(d)! > 0 ? run + 1 : 0;
		longest = Math.max(longest, run);
	}
	let current = 0;
	let d = today;
	if (!days.get(iso(d))) d = addDays(d, -1);
	while ((days.get(iso(d)) ?? 0) > 0) {
		current++;
		d = addDays(d, -1);
	}
	return [current, longest];
}

async function fetchGitHub(today: Date): Promise<{github: GitHubStats; calendar: Calendar; stars: number}> {
	const {user: u} = await graphql<Profile>(PROFILE_QUERY, {login: LOGIN});
	const years = [...u.contributionsCollection.contributionYears].sort();
	// A few years per query: all of them at once can take GitHub past its 10s limit (HTTP 504).
	const ydata: Record<string, YearData> = {};
	for (let i = 0; i < years.length; i += 4) {
		const query = `query($login: String!) { user(login: $login) {${years.slice(i, i + 4).map(y => `
    y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") {
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
    }`).join('')}
  } }`;
		Object.assign(ydata, (await graphql<{user: Record<string, YearData>}>(query, {login: LOGIN})).user);
	}

	const days = new Map<string, number>();
	let all = 0;
	for (const y of years) {
		const cal = ydata[`y${y}`].contributionCalendar;
		all += cal.totalContributions;
		for (const w of cal.weeks) for (const day of w.contributionDays) days.set(day.date, day.contributionCount);
	}
	const [current, longest] = streaks(days, today);
	// Last 53 weeks, starting on a Sunday like GitHub's own graph.
	let start = addDays(today, -52 * 7);
	start = addDays(start, -start.getUTCDay());
	const calendar: Calendar = [];
	for (let d = start; d <= today; d = addDays(d, 1)) calendar.push([iso(d), days.get(iso(d)) ?? 0]);

	const langs = new Map<string, number>();
	for (const r of u.top.nodes) for (const e of r.languages.edges) langs.set(e.node.name, (langs.get(e.node.name) ?? 0) + e.size);
	const year = today.getUTCFullYear();
	return {
		calendar,
		stars: u.top.nodes.reduce((a, r) => a + r.stargazerCount, 0),
		github: {
			created_at: u.createdAt,
			followers: u.followers.totalCount,
			public_repos: u.repositories.totalCount,
			prs: u.pullRequests.totalCount,
			prs_merged: u.merged.totalCount,
			year,
			contributions_year: ydata[`y${year}`]?.contributionCalendar.totalContributions ?? 0,
			contributions_all: all,
			streak_current: current,
			streak_longest: longest,
			languages: Object.fromEntries([...langs].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
		},
	};
}

// Counts open issues or non-draft PRs across public, non-archived repos, leaving out bots.
async function fetchCount(kind: 'issue' | 'pr'): Promise<Count> {
	const query = [
		`user:${LOGIN}`, 'is:public', 'archived:false', 'is:open', `is:${kind}`, '-author:app/dependabot', '-author:app/renovate',
		...(kind === 'pr' ? ['draft:false'] : []),
	].join(' ');
	const {total_count} = await github<{total_count: number}>(`search/issues?q=${encodeURIComponent(query)}&per_page=1`);
	return {count: total_count, query};
}

// Downloads every logo before touching data/logos, so a failure part-way
// leaves the previous set intact. Raster logos are shrunk to LOGO_SIZE since
// each card embeds its logo as a data URI.
async function fetchLogos(projects: Project[]): Promise<void> {
	const files = new Map<string, Buffer>();
	for (const p of projects) {
		if (!p.logo) continue;
		const buf = Buffer.from(await (await get(p.logo)).arrayBuffer());
		const slug = slugify(p.name);
		if (p.logo.endsWith('.svg')) {
			files.set(`${slug}.svg`, buf);
		} else {
			files.set(`${slug}.png`, await sharp(buf)
				.resize(LOGO_SIZE, LOGO_SIZE, {fit: 'contain', background: {r: 0, g: 0, b: 0, alpha: 0}})
				.png({compressionLevel: 9})
				.toBuffer());
		}
	}
	await rm('data/logos', {recursive: true, force: true});
	await mkdir('data/logos', {recursive: true});
	for (const [name, buf] of files) await writeFile(`data/logos/${name}`, buf);
}

async function main() {
	await mkdir('data', {recursive: true});
	const previous: Partial<Snapshot> = JSON.parse(await readFile('data/snapshot.json', 'utf8').catch(() => '{}'));
	let failures = 0;
	async function attempt<T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> {
		try {
			return await fn();
		} catch (err) {
			failures++;
			warn(`${name} fetch failed`, `keeping the last value: ${(err as Error).message}`);
			return fallback;
		}
	}

	const projects = await attempt('projects', fetchProjects, previous.projects ?? []);
	const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
	const gh = await attempt('github', () => fetchGitHub(today), null);
	const snapshot: Snapshot = {
		projects,
		stars: gh?.stars ?? previous.stars ?? null,
		issues: await attempt('issues', () => fetchCount('issue'), previous.issues ?? null),
		prs: await attempt('prs', () => fetchCount('pr'), previous.prs ?? null),
		github: gh?.github ?? previous.github ?? null,
	};
	if (failures === 4) throw new Error('every source failed; leaving data/ untouched');
	if (!snapshot.projects.length) throw new Error('no projects to render');
	await attempt('logos', () => fetchLogos(projects), undefined);

	await writeFile('data/snapshot.json', `${JSON.stringify(snapshot, null, '\t')}\n`);
	if (gh) await writeFile('data/calendar.json', `${JSON.stringify(gh.calendar)}\n`);

	// Keeping the last value is fine for a run or two, but a source that keeps
	// failing should turn the run red instead of freezing part of the profile.
	if (!gh) {
		const cal: Calendar | null = JSON.parse(await readFile('data/calendar.json', 'utf8').catch(() => 'null'));
		const last = cal?.at(-1)?.[0];
		if (!last || (today.getTime() - Date.parse(`${last}T00:00:00Z`)) / 864e5 > 7) {
			process.exitCode = 1;
			console.error(`error: GitHub stats have not refreshed since ${last ?? 'ever'}`);
		}
	}
	console.log(
		`projects ${snapshot.projects.length} · stars ${snapshot.stars} · issues ${snapshot.issues?.count} · prs ${snapshot.prs?.count} · ` +
		`contributions ${snapshot.github?.contributions_year}/${snapshot.github?.contributions_all} · ` +
		`streak ${snapshot.github?.streak_current}/${snapshot.github?.streak_longest}`,
	);
}

if (import.meta.main) await main();
