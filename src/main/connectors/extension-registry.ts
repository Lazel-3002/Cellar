/**
 * The public MCP registry (registry.modelcontextprotocol.io): search it and stage an install.
 *
 * Response shape (checked against the live API, v0.1):
 *   GET /v0.1/servers?search=<text>&version=latest&limit=<n>
 *   { servers: [ { server: { name, title?, description, version, websiteUrl?, repository?: { url },
 *                            packages?: [ { registryType: 'npm'|'pypi'|'mcpb'|…, registryBaseUrl?, identifier, version, runtimeHint?,
 *                                           transport: { type: 'stdio' }, runtimeArguments?: [ { type, name?, value } ],
 *                                           packageArguments?: [ … ], environmentVariables?: [ { name, description?, isRequired?, isSecret?, default? } ] } ],
 *                            remotes?: [ { type: 'streamable-http'|'sse', url, headers?: [ { name, value?, isRequired?, isSecret?, description? } ] } ] },
 *                 _meta: { 'io.modelcontextprotocol.registry/official': { isLatest, status } } } ],
 *     metadata: { nextCursor?, count } }
 * `version=latest` matters: without it every published version of a server is listed.
 */
import type { ConnectorTransport, ExtensionField, ExtensionPlan, RegistryOption, RegistryServer } from '@shared/types/customize';
import { fetchWithTimeout } from '../lib/util';
import { resolveProgram, stageInstall } from './extensions';
import { listStoredConnectors } from './store';

export const REGISTRY_BASE = 'https://registry.modelcontextprotocol.io';

interface RegistryArgument {
  type?: string;
  name?: string;
  value?: string;
  isRequired?: boolean;
}

interface RegistryVariable {
  name: string;
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  default?: string;
  value?: string;
}

interface RegistryPackage {
  registryType?: string;
  registryBaseUrl?: string;
  identifier?: string;
  version?: string;
  runtimeHint?: string;
  transport?: { type?: string };
  runtimeArguments?: RegistryArgument[];
  packageArguments?: RegistryArgument[];
  environmentVariables?: RegistryVariable[];
}

interface RegistryRemote {
  type?: string;
  url?: string;
  headers?: RegistryVariable[];
}

interface RegistryServerJson {
  name?: string;
  title?: string;
  description?: string;
  version?: string;
  websiteUrl?: string;
  repository?: { url?: string };
  packages?: RegistryPackage[];
  remotes?: RegistryRemote[];
}

interface RegistryItem {
  server?: RegistryServerJson;
  _meta?: Record<string, { isLatest?: boolean } | undefined>;
}

const DEFAULT_REGISTRIES = new Set(['https://registry.npmjs.org', 'https://pypi.org', 'https://pypi.org/simple']);

/** What can be installed from one registry entry. Each option is one package or remote. */
interface Candidate {
  option: RegistryOption;
  pkg?: RegistryPackage;
  remote?: RegistryRemote;
}

function candidates(server: RegistryServerJson): Candidate[] {
  const out: Candidate[] = [];
  for (const pkg of server.packages ?? []) {
    const kind = pkg.registryType === 'npm' ? 'npm' : pkg.registryType === 'pypi' ? 'pypi' : 'other';
    const label = `${pkg.registryType ?? 'package'}: ${pkg.identifier ?? '?'}${pkg.version ? `@${pkg.version}` : ''}`;
    let reason: string | undefined;
    if (kind === 'other') reason = `Packages of type "${pkg.registryType}" are not supported yet.`;
    else if (pkg.transport?.type && pkg.transport.type !== 'stdio') reason = 'Only stdio servers run from a package.';
    else if (pkg.registryBaseUrl && !DEFAULT_REGISTRIES.has(pkg.registryBaseUrl.replace(/\/+$/, ''))) reason = 'This package comes from a custom package registry.';
    else if (!pkg.identifier) reason = 'The package has no name.';
    out.push({ option: { kind, label, supported: !reason, reason }, pkg });
  }
  for (const remote of server.remotes ?? []) {
    const transport = remote.type === 'sse' ? 'sse' : remote.type === 'streamable-http' ? 'http' : null;
    let reason: string | undefined;
    if (!transport) reason = `Remote servers of type "${remote.type}" are not supported.`;
    else if (!remote.url || /\{[^}]+\}/.test(remote.url)) reason = 'The address needs values Cellar cannot fill in.';
    out.push({ option: { kind: 'remote', label: `remote: ${remote.url ?? '?'}`, supported: !reason, reason }, remote });
  }
  return out;
}

function toServer(server: RegistryServerJson): RegistryServer {
  return {
    name: server.name ?? '',
    title: server.title ?? server.name ?? '',
    description: server.description ?? '',
    version: server.version ?? '',
    websiteUrl: server.websiteUrl,
    repository: server.repository?.url,
    options: candidates(server).map((c) => c.option),
  };
}

async function fetchServers(search: string, limit: number): Promise<RegistryServerJson[]> {
  const params = new URLSearchParams({ version: 'latest', limit: String(limit) });
  if (search.trim()) params.set('search', search.trim());
  let res: Response;
  try {
    res = await fetchWithTimeout(`${REGISTRY_BASE}/v0.1/servers?${params}`, { headers: { Accept: 'application/json', 'User-Agent': 'Cellar-App' }, timeoutMs: 15_000 });
  } catch {
    throw new Error('Could not reach the MCP registry. Check your internet connection.');
  }
  if (!res.ok) throw new Error(`The MCP registry answered with an error (${res.status}).`);
  const body = (await res.json()) as { servers?: RegistryItem[] };
  const seen = new Set<string>();
  const out: RegistryServerJson[] = [];
  for (const item of body.servers ?? []) {
    const server = item.server;
    if (!server?.name || seen.has(server.name)) continue;
    // Belt and braces: an older version slipping through must not shadow the latest.
    if (item._meta?.['io.modelcontextprotocol.registry/official']?.isLatest === false) continue;
    seen.add(server.name);
    out.push(server);
  }
  return out;
}

export async function searchRegistry(query: string, limit = 30): Promise<RegistryServer[]> {
  return (await fetchServers(query, Math.min(Math.max(limit, 1), 100))).map(toServer);
}

// ---------------------------------------------------------------------------
// Staging an install

const fieldOf = (v: RegistryVariable, key: string): ExtensionField => ({
  key,
  title: v.name,
  description: v.description ?? '',
  type: 'string',
  required: v.isRequired === true,
  sensitive: v.isSecret === true,
  default: v.default,
});

/** Argument values written out in the registry entry; those that need a value Cellar cannot know are skipped. */
function literalArgs(list: RegistryArgument[] | undefined): string[] {
  const out: string[] = [];
  for (const arg of list ?? []) {
    if (typeof arg.value !== 'string' || /\{[^}]+\}/.test(arg.value)) continue;
    if (arg.type === 'named' && arg.name) out.push(arg.name, arg.value);
    else if (arg.value) out.push(arg.value);
  }
  return out;
}

/** Part C: describe installing a registry server. Nothing is saved or run until the user confirms. */
export async function prepareRegistryInstall(name: string, optionIndex?: number): Promise<ExtensionPlan> {
  const server = (await fetchServers(name, 30)).find((s) => s.name === name);
  if (!server) throw new Error(`"${name}" was not found in the MCP registry.`);
  const all = candidates(server);
  const index = optionIndex ?? all.findIndex((c) => c.option.supported);
  const chosen = all[index];
  if (!chosen) throw new Error(`"${name}" has no way Cellar can install it${all[0]?.option.reason ? `: ${all[0].option.reason}` : ''}`);
  if (!chosen.option.supported) throw new Error(chosen.option.reason ?? 'That option is not supported.');
  if (listStoredConnectors().some((c) => c.name === (server.title ?? server.name))) throw new Error(`A connector named "${server.title ?? server.name}" already exists. Remove it first to install again.`);

  const title = (server.title ?? server.name!).slice(0, 80);
  const base = { name: title, description: server.description ?? '', version: server.version, source: 'registry' as const, owned: false };

  if (chosen.remote) {
    const remote = chosen.remote;
    const transport: ConnectorTransport = remote.type === 'sse' ? 'sse' : 'http';
    const fixed: Record<string, string> = {};
    const fields: ExtensionField[] = [];
    for (const header of remote.headers ?? []) {
      if (header.value && !/\{[^}]+\}/.test(header.value)) fixed[header.name] = header.value;
      else fields.push(fieldOf(header, `header:${header.name}`));
    }
    return stageInstall({
      plan: { ...base, fields, transport, command: '', args: [], env: [], url: remote.url! },
      build: (values) => ({
        input: {
          name: title,
          transport,
          command: '',
          args: [],
          env: {},
          url: remote.url!,
          headers: { ...fixed, ...Object.fromEntries(fields.filter((f) => values[f.key] !== undefined).map((f) => [f.title, values[f.key]])) },
          enabled: true,
        },
        record: { dir: '', owned: false, source: 'registry' },
      }),
    });
  }

  const pkg = chosen.pkg!;
  const isNpm = pkg.registryType === 'npm';
  const program = await resolveProgram(isNpm ? 'npx' : 'uvx');
  if (!program) throw new Error(`Cellar could not find "${isNpm ? 'npx' : 'uvx'}" on this computer. Install ${isNpm ? 'Node.js (https://nodejs.org)' : 'uv (https://docs.astral.sh/uv/)'} and try again.`);
  const runtime = literalArgs(pkg.runtimeArguments);
  // npx asks "Ok to proceed?" without -y, which hangs a stdio server that nobody is watching.
  if (isNpm && !runtime.includes('-y') && !runtime.includes('--yes')) runtime.unshift('-y');
  const target = pkg.version ? `${pkg.identifier}@${pkg.version}` : pkg.identifier!;
  const args = [...runtime, target, ...literalArgs(pkg.packageArguments)];
  const fields = (pkg.environmentVariables ?? []).map((v) => fieldOf(v, v.name));
  const env: Record<string, string> = {};
  for (const v of pkg.environmentVariables ?? []) if (v.value && !/\{[^}]+\}/.test(v.value)) env[v.name] = v.value;
  const pythonEnv: Record<string, string> = isNpm ? {} : { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
  return stageInstall({
    plan: { ...base, fields: fields.filter((f) => !(f.key in env)), transport: 'stdio', command: program, args, env: [...Object.keys(env), ...fields.map((f) => f.key), ...Object.keys(pythonEnv)], url: '' },
    build: (values) => ({
      input: { name: title, transport: 'stdio', command: program, args, env: { ...pythonEnv, ...env, ...values }, url: '', headers: {}, enabled: true },
      record: { dir: '', owned: false, source: 'registry' },
    }),
  });
}
