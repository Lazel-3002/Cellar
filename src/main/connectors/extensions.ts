/**
 * Extensions: MCP servers packaged the way Claude Desktop packages them (.mcpb / .dxt: a zip with a manifest.json).
 *
 *  - Part A: point a connector at an extension Claude Desktop already installed (the folder stays Claude Desktop's).
 *  - Part B: unpack a .mcpb / .dxt / .zip into Cellar's own folder and register it.
 *  - The registry (extension-registry.ts) stages installs through the same two steps.
 *
 * Installing is two steps on purpose. `prepare*` reads and unpacks but saves and runs nothing; it returns a plan
 * (command, arguments, fields to fill in). Only `confirmInstall`, called after the user clicked Confirm, saves the
 * connector, and saving an enabled connector is what starts the server. Cellar never runs uv sync or npm install itself.
 */
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import type { ClaudeDesktopExtension, ConnectorInput, ConnectorStatus, ConnectorTransport, ExtensionField, ExtensionPlan, ExtensionSource } from '@shared/types/customize';
import { errorMessage, newId } from '../lib/util';
import { connectors } from './manager';
import { extensionsDir, findExtensionByDir, isInsideExtensionsDir, saveExtensionRecord } from './extension-store';
import { saveStoredConnector } from './store';

const exec = promisify(execFile);

// ---------------------------------------------------------------------------
// Finding programs

const WINDOWS = () => process.platform === 'win32';

/** Folders where uv, uvx and npx usually live, for when Electron's PATH does not include them. */
function knownProgramDirs(): string[] {
  const home = homedir();
  const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
  return [join(home, '.local', 'bin'), join(home, '.cargo', 'bin'), join(local, 'hermes', 'bin'), join(roaming, 'npm'), join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs')];
}

function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function inDirs(name: string, dirs: string[]): string | null {
  const exts = WINDOWS() ? ['.exe', '.cmd', '.bat', '.com', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (fileExists(candidate)) return candidate;
    }
  }
  return null;
}

/** Absolute path of a program: PATH first, then where.exe, then the usual install folders. Null when it is nowhere. */
export function findProgram(name: string): string | null {
  if (isAbsolute(name)) return fileExists(name) ? name : null;
  const onPath = inDirs(name, (process.env.PATH ?? '').split(delimiter).filter(Boolean));
  if (onPath) return onPath;
  return inDirs(name, knownProgramDirs());
}

/** Like findProgram, with where.exe as one more look on Windows. */
export async function resolveProgram(name: string): Promise<string | null> {
  const found = findProgram(name);
  if (found || !WINDOWS()) return found;
  try {
    const { stdout } = await exec('where.exe', [name], { windowsHide: true, timeout: 5000 });
    const first = stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l && fileExists(l));
    return first ?? null;
  } catch {
    return null;
  }
}

async function requireProgram(name: string): Promise<string> {
  const path = await resolveProgram(name);
  if (!path) throw new Error(`Cellar could not find "${name}" on this computer. Install it and try again${name === 'uv' || name === 'uvx' ? ' (https://docs.astral.sh/uv/)' : name === 'npx' ? ' (it comes with Node.js: https://nodejs.org)' : ''}.`);
  return path;
}

/** Programs whose absolute path Cellar stores instead of a bare name. */
const PINNED = new Set(['uv', 'uvx', 'npx']);

// ---------------------------------------------------------------------------
// Manifest

export interface ExtensionManifest {
  manifestVersion: string;
  name: string;
  displayName: string;
  version?: string;
  description: string;
  server: { type: 'python' | 'node' | 'binary' | 'uv'; entryPoint?: string; mcpConfig?: McpConfig };
  fields: ExtensionField[];
}

interface McpConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  platformOverrides?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((a): a is string | number => typeof a === 'string' || typeof a === 'number').map(String) : undefined);
const strMap = (v: unknown): Record<string, string> | undefined =>
  isRecord(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string' || typeof x === 'number').map(([k, x]) => [k, String(x)])) : undefined;

function parseMcpConfig(raw: unknown): McpConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const overrides: McpConfig['platformOverrides'] = {};
  if (isRecord(raw.platform_overrides)) {
    for (const [platform, o] of Object.entries(raw.platform_overrides)) if (isRecord(o)) overrides[platform] = { command: str(o.command), args: strList(o.args), env: strMap(o.env) };
  }
  return { command: str(raw.command), args: strList(raw.args), env: strMap(raw.env), platformOverrides: overrides };
}

/** Validate manifest.json. `manifest_version` (or the older `dxt_version`) and `server` are required. */
export function parseManifest(raw: unknown): ExtensionManifest {
  if (!isRecord(raw)) throw new Error('manifest.json is not a JSON object.');
  const manifestVersion = str(raw.manifest_version) ?? str(raw.dxt_version) ?? (typeof raw.manifest_version === 'number' ? String(raw.manifest_version) : undefined);
  if (!manifestVersion) throw new Error('manifest.json has no "manifest_version", so this is not an extension.');
  const name = str(raw.name);
  if (!name) throw new Error('manifest.json has no "name".');
  if (!isRecord(raw.server)) throw new Error('manifest.json has no "server" section.');
  const type = str(raw.server.type);
  if (type !== 'python' && type !== 'node' && type !== 'binary' && type !== 'uv') throw new Error(`Unsupported server type "${type ?? ''}". Cellar supports python, node, binary and uv extensions.`);
  const mcpConfig = parseMcpConfig(raw.server.mcp_config);
  const entryPoint = str(raw.server.entry_point);
  if (!mcpConfig?.command && !entryPoint && !(type === 'uv' && mcpConfig)) throw new Error('manifest.json has no "server.mcp_config" or "server.entry_point" saying how to start the server.');
  const fields: ExtensionField[] = [];
  if (isRecord(raw.user_config)) {
    for (const [key, def] of Object.entries(raw.user_config)) {
      if (!isRecord(def)) continue;
      const fieldType = ['string', 'number', 'boolean', 'directory', 'file'].includes(String(def.type)) ? (def.type as ExtensionField['type']) : 'string';
      const fallback = Array.isArray(def.default) ? def.default.join(',') : typeof def.default === 'string' || typeof def.default === 'number' || typeof def.default === 'boolean' ? String(def.default) : undefined;
      fields.push({ key, title: str(def.title) ?? key, description: str(def.description) ?? '', type: fieldType, required: def.required === true, sensitive: def.sensitive === true, default: fallback });
    }
  }
  return {
    manifestVersion,
    name,
    displayName: str(raw.display_name) ?? name,
    version: str(raw.version),
    description: str(raw.description) ?? '',
    server: { type, entryPoint, mcpConfig },
    fields,
  };
}

export async function readManifest(dir: string): Promise<ExtensionManifest> {
  let text: string;
  try {
    text = await readFile(join(dir, 'manifest.json'), 'utf8');
  } catch {
    throw new Error('No manifest.json was found, so this is not an extension.');
  }
  try {
    return parseManifest(JSON.parse(text.replace(/^\uFEFF/, '')));
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error('manifest.json is not valid JSON.');
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Manifest -> how Cellar starts the server

export interface Translation {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface TranslateOptions {
  /** Absolute path of uv, uvx, npx (injected so tests do not depend on what is installed). */
  program: (name: string) => string;
  /** What the user typed for each user_config field. Missing ones become "{key}" when `placeholders` is on, else "". */
  values?: Record<string, string>;
  placeholders?: boolean;
  home?: string;
  platform?: NodeJS.Platform;
}

const VAR = /\$\{([^}]+)\}/g;

/**
 * Turn a manifest's server section into a command Cellar can run without a working-directory setting:
 *  - uv:     `uv run x` becomes `<abs uv> --project <folder> run x`
 *  - python: ${__dirname} filled in, PYTHONPATH = the folder
 *  - node / binary: ${__dirname} filled in
 * Every Python server also gets UTF-8 output, because the Windows console is cp1252 and crashes on non-ASCII text.
 */
export function translateServer(manifest: ExtensionManifest, dir: string, options: TranslateOptions): Translation {
  const folder = resolve(dir);
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const fieldsByKey = new Map(manifest.fields.map((f) => [f.key, f]));
  const values = options.values ?? {};

  const substitute = (text: string, where: 'args' | 'env' | 'command'): string =>
    text.replace(VAR, (whole, rawName: string) => {
      const name = rawName.trim();
      if (name === '__dirname') return folder;
      if (name === 'HOME') return home;
      if (name === 'DESKTOP') return join(home, 'Desktop');
      if (name === 'DOCUMENTS') return join(home, 'Documents');
      if (name === 'DOWNLOADS') return join(home, 'Downloads');
      if (name === 'pathSeparator' || name === '/') return sep;
      if (name.startsWith('user_config.')) {
        const key = name.slice('user_config.'.length);
        const field = fieldsByKey.get(key);
        // Arguments are stored unencrypted; only the environment is sealed.
        if (field?.sensitive && where !== 'env') throw new Error(`The setting "${field.title}" is secret, but this extension passes it on the command line, where Cellar cannot keep it encrypted. It was not installed.`);
        if (values[key] !== undefined) return values[key];
        return options.placeholders ? `{${key}}` : '';
      }
      return whole;
    });

  const base = manifest.server.mcpConfig ?? {};
  const override = base.platformOverrides?.[platform] ?? {};
  let command = override.command ?? base.command;
  let rawArgs = override.args ?? base.args ?? [];
  const rawEnv = { ...(base.env ?? {}), ...(override.env ?? {}) };
  const type = manifest.server.type;

  if (type === 'uv') {
    if (!command || basename(command).replace(/\.exe$/i, '') === 'uv') {
      // `uv run blender-mcp` -> `uv --project <folder> run blender-mcp`
      const rest = rawArgs.length ? (rawArgs[0] === 'run' ? rawArgs.slice(1) : rawArgs) : manifest.server.entryPoint ? [manifest.server.entryPoint] : [];
      command = options.program('uv');
      rawArgs = ['--project', folder, 'run', ...rest];
    }
  } else if (!command) {
    if (type === 'binary') {
      command = manifest.server.entryPoint ? join('${__dirname}', manifest.server.entryPoint) : '';
    } else {
      command = type === 'node' ? 'node' : 'python';
      if (manifest.server.entryPoint) rawArgs = [join('${__dirname}', manifest.server.entryPoint), ...rawArgs];
    }
  }
  if (!command) throw new Error('This extension does not say which program starts its server.');

  command = substitute(command, 'command');
  const args: string[] = [];
  for (const raw of rawArgs) {
    const value = substitute(raw, 'args');
    // An optional setting left empty drops its argument rather than passing "".
    if (value === '' && raw.includes('user_config.')) continue;
    args.push(value);
  }
  const env: Record<string, string> = {};
  for (const [key, raw] of Object.entries(rawEnv)) {
    const value = substitute(raw, 'env');
    if (value === '' && raw.includes('user_config.')) continue;
    env[key] = value;
  }

  const program = basename(command).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
  if (PINNED.has(program) && !isAbsolute(command)) command = options.program(program);
  const isPython = type === 'python' || type === 'uv' || /^(python[\d.]*|py|uv|uvx)$/.test(program);
  if (type === 'python') env.PYTHONPATH = env.PYTHONPATH ? `${folder}${delimiter}${env.PYTHONPATH}` : folder;
  if (isPython) {
    env.PYTHONIOENCODING ??= 'utf-8';
    env.PYTHONUTF8 ??= '1';
  }
  return { command, args, env };
}

// ---------------------------------------------------------------------------
// Unpacking a .mcpb / .dxt / .zip

/** A zip entry name that is safe to write below a folder, as a relative path; throws for anything that could escape. */
export function safeEntryName(name: string): string {
  const normalized = name.replace(/\\/g, '/');
  if (normalized.includes('\0') || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) throw new Error(`The archive is unsafe: "${name}" points outside its own folder.`);
  const parts = normalized.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) throw new Error(`The archive is unsafe: "${name}" points outside its own folder.`);
  // "name:stream" would write an NTFS alternate data stream.
  if (parts.some((p) => p.includes(':'))) throw new Error(`The archive is unsafe: "${name}" has a name Windows treats specially.`);
  return parts.join('/');
}

const MAX_UNPACKED_BYTES = 4 * 1024 ** 3;
const MAX_ENTRIES = 100_000;

/** Unpack an archive whose manifest.json is at its top (or one folder down) into `target`. Every entry is checked before anything is written. */
export async function unpackArchive(file: string, target: string): Promise<void> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(await readFile(file));
  } catch {
    throw new Error('That file is not a valid zip archive.');
  }
  const names = Object.keys(zip.files);
  if (names.length > MAX_ENTRIES) throw new Error('The archive has too many files.');
  // JSZip quietly rewrites a name like "../x" to "x" while loading; the name as stored in the archive is what must be safe.
  for (const name of names) safeEntryName((zip.files[name] as { unsafeOriginalName?: string }).unsafeOriginalName ?? name);

  const manifests = names
    .filter((n) => !zip.files[n].dir && /(^|[\\/])manifest\.json$/.test(n))
    .map((n) => safeEntryName(n))
    .filter((n) => n.split('/').length <= 2)
    .sort((a, b) => a.split('/').length - b.split('/').length);
  if (manifests.length === 0) throw new Error('No manifest.json was found in the archive, so it is not an extension.');
  const prefix = manifests[0].slice(0, manifests[0].length - 'manifest.json'.length);

  const root = resolve(target);
  await mkdir(root, { recursive: true });
  let total = 0;
  for (const name of names) {
    const relative = safeEntryName(name);
    if (!relative || !(relative + (zip.files[name].dir ? '/' : '')).startsWith(prefix)) continue;
    const inner = relative.slice(prefix.length);
    if (!inner) continue;
    const out = resolve(root, inner);
    if (out !== root && !out.startsWith(root + sep)) throw new Error(`The archive is unsafe: "${name}" points outside its own folder.`);
    if (zip.files[name].dir) {
      await mkdir(out, { recursive: true });
      continue;
    }
    const data = await zip.files[name].async('nodebuffer');
    total += data.length;
    if (total > MAX_UNPACKED_BYTES) throw new Error('The archive unpacks to more than 4 GB.');
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, data);
  }
}

// ---------------------------------------------------------------------------
// Staged installs

export interface BuiltInstall {
  input: ConnectorInput;
  record: { dir: string; owned: boolean; source: ExtensionSource };
  /** Update this connector instead of adding a duplicate (reinstalling the same extension). */
  existingId?: string;
}

export interface PendingInstall {
  plan: Omit<ExtensionPlan, 'token'>;
  /** Folder to delete if the install is cancelled or expires. */
  stagingDir?: string;
  /** Runs at confirm, before the connector is saved (moves the unpacked folder into place). */
  commit?: () => Promise<void>;
  build(values: Record<string, string>): BuiltInstall;
}

const pending = new Map<string, PendingInstall & { token: string; createdAt: number }>();
const PENDING_TTL_MS = 30 * 60_000;

async function dropPending(token: string): Promise<void> {
  const item = pending.get(token);
  pending.delete(token);
  if (item?.stagingDir && isInsideExtensionsDir(item.stagingDir)) await rm(item.stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
}

/** Forget expired plans and staging folders left behind by an earlier run. */
async function sweep(): Promise<void> {
  for (const [token, item] of pending) if (Date.now() - item.createdAt > PENDING_TTL_MS) await dropPending(token);
  const live = new Set([...pending.values()].map((p) => p.stagingDir && resolve(p.stagingDir)));
  for (const entry of await readdir(extensionsDir()).catch(() => [] as string[])) {
    if (!entry.startsWith('.staging-')) continue;
    const path = join(extensionsDir(), entry);
    if (live.has(resolve(path))) continue;
    const info = await stat(path).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 60 * 60_000) await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function stageInstall(item: PendingInstall): Promise<ExtensionPlan> {
  await mkdir(extensionsDir(), { recursive: true });
  await sweep();
  const token = newId();
  pending.set(token, { ...item, token, createdAt: Date.now() });
  return { ...item.plan, token };
}

export async function cancelInstall(token: string): Promise<void> {
  await dropPending(token);
}

/** The plan staged under a token (agent tools show it before asking). */
export function stagedPlan(token: string): ExtensionPlan | undefined {
  const item = pending.get(token);
  return item ? { ...item.plan, token } : undefined;
}

function fillValues(fields: ExtensionField[], given: Record<string, string>, home?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of fields) {
    let value: string | undefined = given[field.key];
    if (value === undefined || value === '') value = field.default?.replace(VAR, (w, n: string) => (n === 'HOME' ? (home ?? homedir()) : w));
    if (value === undefined || value.trim() === '') {
      if (field.required) throw new Error(`"${field.title}" is required.`);
      continue;
    }
    if (field.type === 'number' && Number.isNaN(Number(value))) throw new Error(`"${field.title}" must be a number.`);
    if (field.type === 'boolean') value = /^(true|1|yes|on)$/i.test(value) ? 'true' : 'false';
    out[field.key] = value;
  }
  return out;
}

/** Save the connector (this is what starts the server), record the extension folder, and connect. */
export async function confirmInstall(token: string, given: Record<string, string>): Promise<ConnectorStatus> {
  const item = pending.get(token);
  if (!item) throw new Error('This install request expired. Start the install again.');
  const values = fillValues(item.plan.fields, given);
  const built = item.build(values);
  if (item.commit) await item.commit();
  const saved = saveStoredConnector({ ...built.input, id: built.existingId });
  saveExtensionRecord({ connectorId: saved.id, ...built.record });
  pending.delete(token);
  await connectors.sync();
  return (await connectors.list()).find((s) => s.config.id === saved.id)!;
}

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'extension';

function planFromManifest(manifest: ExtensionManifest, dir: string, source: ExtensionSource, owned: boolean, programs: Record<string, string>): Omit<ExtensionPlan, 'token'> {
  const shown = translateServer(manifest, dir, { program: (n) => programs[n] ?? n, placeholders: true });
  return {
    name: manifest.displayName,
    description: manifest.description,
    version: manifest.version,
    source,
    fields: manifest.fields,
    transport: 'stdio' as ConnectorTransport,
    command: shown.command,
    args: shown.args,
    env: Object.keys(shown.env),
    url: '',
    dir,
    owned,
  };
}

async function neededPrograms(manifest: ExtensionManifest): Promise<Record<string, string>> {
  const wanted = new Set<string>();
  const config = manifest.server.mcpConfig;
  const names = [config?.command, config?.platformOverrides?.[process.platform]?.command].filter((c): c is string => !!c);
  if (manifest.server.type === 'uv') wanted.add('uv');
  for (const command of names) {
    const program = basename(command).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
    if (PINNED.has(program)) wanted.add(program);
  }
  const found: Record<string, string> = {};
  for (const name of wanted) found[name] = await requireProgram(name);
  return found;
}

async function stageFromFolder(dir: string, source: ExtensionSource, owned: boolean, extra: Pick<PendingInstall, 'stagingDir' | 'commit'> & { finalDir?: string }): Promise<ExtensionPlan> {
  const manifest = await readManifest(dir);
  const programs = await neededPrograms(manifest);
  const finalDir = extra.finalDir ?? dir;
  const plan = planFromManifest(manifest, finalDir, source, owned, programs);
  return stageInstall({
    plan,
    stagingDir: extra.stagingDir,
    commit: extra.commit,
    build(values) {
      const translated = translateServer(manifest, finalDir, { program: (n) => programs[n] ?? n, values });
      return {
        input: { name: manifest.displayName, transport: 'stdio', command: translated.command, args: translated.args, env: translated.env, url: '', headers: {}, enabled: true },
        record: { dir: finalDir, owned, source },
        existingId: findExtensionByDir(finalDir)?.connectorId,
      };
    },
  });
}

/** Part B: unpack a .mcpb / .dxt / .zip into a staging folder and describe what installing it would do. Saves and runs nothing. */
export async function prepareFileInstall(file: string): Promise<ExtensionPlan> {
  const ext = extname(file).toLowerCase();
  if (!['.mcpb', '.dxt', '.zip'].includes(ext)) throw new Error('Choose a .mcpb or .dxt extension file, or a .zip that contains manifest.json.');
  if (!(await stat(file).catch(() => null))?.isFile()) throw new Error(`${file} does not exist.`);
  await mkdir(extensionsDir(), { recursive: true });
  const stagingDir = join(extensionsDir(), `.staging-${newId()}`);
  try {
    await unpackArchive(file, stagingDir);
    const manifest = await readManifest(stagingDir);
    const finalDir = join(extensionsDir(), slugOf(manifest.name));
    return await stageFromFolder(stagingDir, 'file', true, {
      stagingDir,
      finalDir,
      async commit() {
        // Reinstalling replaces the old copy.
        await rm(finalDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
        await rename(stagingDir, finalDir);
      },
    });
  } catch (err) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Claude Desktop's own extensions (part A)

/** Read at call time so tests can point APPDATA somewhere else. */
export function claudeExtensionsDir(): string {
  return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Claude', 'Claude Extensions');
}

export async function listClaudeDesktopExtensions(): Promise<ClaudeDesktopExtension[]> {
  const root = claudeExtensionsDir();
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const out: ClaudeDesktopExtension[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    if (!existsSync(join(dir, 'manifest.json'))) continue;
    const added = !!findExtensionByDir(dir);
    try {
      const manifest = await readManifest(dir);
      out.push({ dir, name: manifest.displayName, version: manifest.version, description: manifest.description, added });
    } catch (err) {
      out.push({ dir, name: entry.name, description: '', added, error: errorMessage(err) });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Part A: describe adding an extension Claude Desktop installed. The folder is used where it is, and never deleted by Cellar. */
export async function prepareClaudeDesktopInstall(dir: string): Promise<ExtensionPlan> {
  const known = (await listClaudeDesktopExtensions()).find((e) => resolve(e.dir).toLowerCase() === resolve(dir).toLowerCase());
  if (!known) throw new Error('That is not one of the extensions Claude Desktop installed.');
  if (known.error) throw new Error(known.error);
  return stageFromFolder(known.dir, 'claude-desktop', false, {});
}
