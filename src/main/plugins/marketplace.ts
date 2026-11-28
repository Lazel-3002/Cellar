/** Plugin marketplace: find Claude Code plugins on GitHub and install them. */
import type { PluginInfo, PluginMarketplaceEntry, PluginMarketplaceSearch } from '@shared/types/customize';
import { errorMessage, fetchWithTimeout } from '../lib/util';
import { installPlugin } from '../customize/plugins';

const GH_BASE = 'https://api.github.com';

/** Plugin authors tag their repositories with this topic; it finds far more real plugins than keywords do. */
const PLUGIN_TOPIC = 'claude-code-plugin';

/** Search results for an hour. Unauthenticated GitHub search allows about 10 requests a minute. */
const cache = new Map<string, { at: number; results: PluginMarketplaceEntry[] }>();

interface GitHubRepo {
  full_name?: string;
  name?: string;
  owner?: { login?: string };
  description?: string | null;
  html_url?: string;
  stargazers_count?: number;
  topics?: string[];
  pushed_at?: string;
  archived?: boolean;
}

async function searchRepos(q: string, sort: 'stars' | 'updated', limit: number): Promise<GitHubRepo[]> {
  const params = new URLSearchParams({ q, sort, order: 'desc', per_page: String(limit) });
  const res = await fetchWithTimeout(`${GH_BASE}/search/repositories?${params}`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Cellar-App' }, timeoutMs: 15_000 });
  if (res.status === 403 || res.status === 429) throw new Error('GitHub search limit reached. Try again in a minute.');
  if (!res.ok) throw new Error(`GitHub search failed (${res.status}).`);
  const body = (await res.json()) as { items?: GitHubRepo[] };
  return body.items ?? [];
}

function toEntry(repo: GitHubRepo): PluginMarketplaceEntry | null {
  if (!repo.full_name || repo.archived) return null;
  return {
    id: repo.full_name,
    name: repo.name ?? repo.full_name.split('/').pop()!,
    author: repo.owner?.login ?? repo.full_name.split('/')[0],
    description: repo.description ?? '',
    stars: repo.stargazers_count ?? 0,
    topics: repo.topics ?? [],
    updatedAt: repo.pushed_at,
    url: repo.html_url ?? `https://github.com/${repo.full_name}`,
  };
}

export async function searchMarketplace(query: PluginMarketplaceSearch): Promise<PluginMarketplaceEntry[]> {
  const search = query.search?.trim() ?? '';
  const sort = query.sort ?? 'stars';
  const limit = query.limit ?? 30;
  const cacheKey = JSON.stringify({ search, sort, limit });
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < 60 * 60_000) return cached.results;

  try {
    let repos = await searchRepos(`${search} topic:${PLUGIN_TOPIC}`.trim(), sort, limit);
    // Not every plugin is tagged; fall back to a keyword search before giving up.
    if (repos.length === 0 && search) repos = await searchRepos(`${search} claude-code plugin in:name,description,topics`, sort, limit);
    const results = repos.map(toEntry).filter((e): e is PluginMarketplaceEntry => !!e);
    cache.set(cacheKey, { at: Date.now(), results });
    return results;
  } catch (err) {
    throw new Error(errorMessage(err));
  }
}

/** Clone and install a repository. A marketplace repository installs every plugin it lists. */
export async function installFromMarketplace(repoId: string): Promise<PluginInfo[]> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoId)) throw new Error(`Not a GitHub repository: ${repoId}`);
  try {
    return await installPlugin(`https://github.com/${repoId}.git`);
  } catch (err) {
    throw new Error(errorMessage(err));
  }
}
