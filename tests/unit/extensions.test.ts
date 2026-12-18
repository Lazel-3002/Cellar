import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

process.env.CELLAR_HOME = join(tmpdir(), `cellar-extensions-home-${process.pid}`);

const { initPaths, paths } = await import('../../src/main/system/paths');
const { closeDatabase, openDatabase, all } = await import('../../src/main/db/client');
const ext = await import('../../src/main/connectors/extensions');
const registry = await import('../../src/main/connectors/extension-registry');
const { connectors } = await import('../../src/main/connectors/manager');
const { listStoredConnectors } = await import('../../src/main/connectors/store');
const { getExtensionRecord } = await import('../../src/main/connectors/extension-store');
const { extraTools } = await import('../../src/main/agent/tools/index');

const fixture = resolve(__dirname, '..', 'fixtures', 'mcp-server.mjs');
let scratch: string;
const savedEnv = { APPDATA: process.env.APPDATA, PATH: process.env.PATH };

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'cellar-extensions-'));
  initPaths(scratch, scratch);
  closeDatabase();
  openDatabase(':memory:');
});

afterAll(async () => {
  await connectors.dispose();
  process.env.APPDATA = savedEnv.APPDATA;
  process.env.PATH = savedEnv.PATH;
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  await rm(process.env.CELLAR_HOME!, { recursive: true, force: true }).catch(() => undefined);
});

afterEach(() => vi.unstubAllGlobals());

/** The test server's own file imports the SDK, which only resolves from the repo, so extensions here load it by absolute URL. */
const serverSource = `await import(${JSON.stringify(pathToFileURL(fixture).href)});\n`;

const manifestFor = (extra: Record<string, unknown> = {}) => ({
  manifest_version: '0.3',
  name: 'Warehouse Test',
  version: '2.0.0',
  description: 'Stock lookups.',
  server: { type: 'node', entry_point: 'server.mjs', mcp_config: { command: process.execPath, args: ['${__dirname}/server.mjs'], env: { TEST_TOKEN: '${user_config.token}' } } },
  user_config: { token: { type: 'string', title: 'API token', description: 'Sent to the server', required: true, sensitive: true } },
  ...extra,
});

async function buildMcpb(path: string, manifest: unknown = manifestFor(), prefix = '') {
  const zip = new JSZip();
  zip.file(`${prefix}manifest.json`, JSON.stringify(manifest));
  zip.file(`${prefix}server.mjs`, serverSource);
  await writeFile(path, await zip.generateAsync({ type: 'nodebuffer' }));
}

const uvOf = (name: string) => (name === 'uv' ? 'C:\\Tools\\uv.exe' : name === 'npx' ? 'C:\\Tools\\npx.cmd' : name);

describe('manifest translation', () => {
  const base = { manifestVersion: '0.4', name: 'Blender', displayName: 'Blender', description: '', fields: [] };

  it('rewrites a uv server to an absolute uv with --project and no working directory', () => {
    const manifest = { ...base, server: { type: 'uv' as const, entryPoint: 'blmcp/__init__.py', mcpConfig: { command: 'uv', args: ['run', 'blender-mcp'] } } };
    const out = ext.translateServer(manifest, 'C:\\Ext\\blender', { program: uvOf, platform: 'win32' });
    expect(out.command).toBe('C:\\Tools\\uv.exe');
    expect(out.args).toEqual(['--project', resolve('C:\\Ext\\blender'), 'run', 'blender-mcp']);
    expect(out.env).toEqual({ PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' });
  });

  it('fills ${__dirname} and sets PYTHONPATH for python servers, keeping env the manifest already set', () => {
    const manifest = {
      ...base,
      server: { type: 'python' as const, entryPoint: 'server/main.py', mcpConfig: { command: 'python', args: ['${__dirname}/server/main.py', '--root', '${__dirname}'], env: { DATA: '${__dirname}${/}data', PYTHONUTF8: '0' } } },
    };
    const dir = resolve('ext-dir');
    const out = ext.translateServer(manifest, dir, { program: uvOf });
    expect(out.command).toBe('python');
    expect(out.args).toEqual([`${dir}/server/main.py`, '--root', dir]);
    expect(out.env).toEqual({ DATA: `${dir}${sep}data`, PYTHONUTF8: '0', PYTHONPATH: dir, PYTHONIOENCODING: 'utf-8' });
  });

  it('fills ${__dirname} for node servers and pins npx to its absolute path', () => {
    const node = { ...base, server: { type: 'node' as const, mcpConfig: { command: 'node', args: ['${__dirname}/index.js'] } } };
    const dir = resolve('n');
    expect(ext.translateServer(node, dir, { program: uvOf })).toEqual({ command: 'node', args: [`${dir}/index.js`], env: {} });
    const npx = { ...base, server: { type: 'node' as const, mcpConfig: { command: 'npx', args: ['-y', 'thing'] } } };
    expect(ext.translateServer(npx, dir, { program: uvOf }).command).toBe('C:\\Tools\\npx.cmd');
  });

  it('puts user_config values in env, drops empty optional ones, and refuses secrets on the command line', () => {
    const fields = [
      { key: 'token', title: 'Token', description: '', type: 'string' as const, required: true, sensitive: true },
      { key: 'folder', title: 'Folder', description: '', type: 'directory' as const, required: false, sensitive: false },
    ];
    const manifest = { ...base, fields, server: { type: 'node' as const, mcpConfig: { command: 'node', args: ['x.js', '${user_config.folder}'], env: { T: '${user_config.token}' } } } };
    expect(ext.translateServer(manifest, 'd', { program: uvOf, values: { token: 's3' } })).toMatchObject({ args: ['x.js'], env: { T: 's3' } });
    expect(ext.translateServer(manifest, 'd', { program: uvOf, placeholders: true }).args).toEqual(['x.js', '{folder}']);
    const leaky = { ...manifest, server: { type: 'node' as const, mcpConfig: { command: 'node', args: ['--key=${user_config.token}'] } } };
    expect(() => ext.translateServer(leaky, 'd', { program: uvOf, values: { token: 'x' } })).toThrow(/secret/);
  });

  it('validates the manifest', () => {
    expect(() => ext.parseManifest({ name: 'x', server: { type: 'node', mcp_config: { command: 'node' } } })).toThrow(/manifest_version/);
    expect(() => ext.parseManifest({ manifest_version: '0.3', name: 'x' })).toThrow(/server/);
    expect(() => ext.parseManifest({ manifest_version: '0.3', name: 'x', server: { type: 'java', entry_point: 'a' } })).toThrow(/Unsupported/);
    expect(ext.parseManifest({ dxt_version: '0.1', name: 'old', server: { type: 'node', entry_point: 'a.js' } }).manifestVersion).toBe('0.1');
  });

  it('names the program when uv cannot be found', async () => {
    const manifest = { manifest_version: '0.4', name: 'NeedsUv', server: { type: 'uv', mcp_config: { command: 'uv', args: ['run', 'x'] } } };
    const file = join(scratch, 'needs-uv.mcpb');
    await buildMcpb(file, manifest);
    // Make uv unfindable: no PATH, and every folder the lookup falls back to points at an empty place.
    const keep = { ...process.env };
    const nowhere = join(scratch, 'nobody');
    Object.assign(process.env, { PATH: '', USERPROFILE: nowhere, HOME: nowhere, LOCALAPPDATA: nowhere, APPDATA: nowhere, ProgramFiles: nowhere });
    try {
      await expect(ext.prepareFileInstall(file)).rejects.toThrow(/could not find "uv"/);
    } finally {
      Object.assign(process.env, keep);
    }
  });
});

describe('unpacking archives', () => {
  it('rejects entries that escape the folder, before writing anything', async () => {
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify(manifestFor()));
    // JSZip will not write "../" itself, so write a same-length name and patch the raw bytes (local header and central directory).
    zip.file('xx/evil.txt', 'owned');
    const bytes = Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
    for (let at = bytes.indexOf('xx/evil.txt'); at >= 0; at = bytes.indexOf('xx/evil.txt', at + 1)) bytes.write('../evil.txt', at, 'latin1');
    // The archive really carries the escaping name (otherwise this test would pass for the wrong reason).
    expect(bytes.toString('latin1').split('../evil.txt').length - 1).toBeGreaterThanOrEqual(2);
    expect((await JSZip.loadAsync(bytes)).file('evil.txt')).toMatchObject({ unsafeOriginalName: '../evil.txt' });
    const file = join(scratch, 'evil.mcpb');
    await writeFile(file, bytes);
    const target = join(scratch, 'slip', 'out');
    await expect(ext.unpackArchive(file, target)).rejects.toThrow(/unsafe/);
    expect(existsSync(join(scratch, 'slip', 'evil.txt'))).toBe(false);
    expect(existsSync(target)).toBe(false);

    // Through the install path too: no connector, no staging folder left behind.
    await expect(ext.prepareFileInstall(file)).rejects.toThrow(/unsafe/);
    expect(existsSync(join(scratch, 'evil.txt'))).toBe(false);
    expect((await readdir(join(paths().cellarHome, 'extensions')).catch(() => [])).filter((n) => n.startsWith('.staging-'))).toEqual([]);
  });

  it.each(['/abs.txt', 'C:/abs.txt', 'a/../../b.txt', '..\\b.txt', 'a\\..\\..\\b.txt', 'x:stream'])('safeEntryName rejects %s', (name) => {
    expect(() => ext.safeEntryName(name)).toThrow(/unsafe/);
  });

  it('accepts a manifest one folder down and strips that folder', async () => {
    const file = join(scratch, 'nested.zip');
    await buildMcpb(file, manifestFor(), 'inner/');
    const target = join(scratch, 'nested-out');
    await ext.unpackArchive(file, target);
    expect(existsSync(join(target, 'manifest.json'))).toBe(true);
    expect(existsSync(join(target, 'server.mjs'))).toBe(true);
  });

  it('rejects a zip with no manifest', async () => {
    const zip = new JSZip();
    zip.file('readme.txt', 'x');
    const file = join(scratch, 'nomanifest.zip');
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    await expect(ext.unpackArchive(file, join(scratch, 'nm'))).rejects.toThrow(/manifest\.json/);
  });
});

describe('installing from a file', () => {
  it('stages first, saves nothing until confirmed, then connects, lists tools, and removal deletes folder and row', async () => {
    const file = join(scratch, 'warehouse.mcpb');
    await buildMcpb(file);
    const plan = await ext.prepareFileInstall(file);
    expect(plan).toMatchObject({ name: 'Warehouse Test', source: 'file', owned: true, transport: 'stdio', command: process.execPath });
    expect(plan.fields).toEqual([{ key: 'token', title: 'API token', description: 'Sent to the server', type: 'string', required: true, sensitive: true, default: undefined }]);
    expect(plan.args[0]).toContain('server.mjs');
    expect(plan.env).toEqual(['TEST_TOKEN']);

    // Prepared, not installed: nothing is saved and nothing runs.
    expect(listStoredConnectors()).toHaveLength(0);
    expect(all('SELECT * FROM connector_extensions')).toHaveLength(0);
    expect(connectors.list).toBeDefined();
    await expect(ext.confirmInstall(plan.token, {})).rejects.toThrow(/API token/);

    const status = await ext.confirmInstall(plan.token, { token: 'sekret-1' });
    expect(status.state, status.message).toBe('connected');
    expect(status.config.extension).toEqual({ source: 'file' });
    expect(status.tools.map((t) => t.name)).toEqual(['lookup', 'add_note', 'broken']);
    const lookup = await connectors.callTool(status.config.id, 'lookup', { item: 'nuts' }, new AbortController().signal);
    expect(lookup.text).toBe('nuts: 42 in stock (env sekret-1)');

    const dir = join(paths().cellarHome, 'extensions', 'warehouse-test');
    expect(getExtensionRecord(status.config.id)).toEqual({ connectorId: status.config.id, dir, owned: true, source: 'file' });
    expect(existsSync(join(dir, 'manifest.json'))).toBe(true);

    // Reinstalling the same extension updates the connector instead of adding a second one. Stop it first so Windows lets go of the folder.
    await connectors.setEnabled(status.config.id, false);
    const again = await ext.prepareFileInstall(file);
    const updated = await ext.confirmInstall(again.token, { token: 'sekret-2' });
    expect(updated.config.id).toBe(status.config.id);
    expect(listStoredConnectors()).toHaveLength(1);

    await connectors.remove(status.config.id);
    expect(existsSync(dir)).toBe(false);
    expect(listStoredConnectors()).toHaveLength(0);
    expect(all('SELECT * FROM connector_extensions')).toHaveLength(0);
  });

  it('cancelling a prepared install removes its staging folder', async () => {
    const file = join(scratch, 'cancel.mcpb');
    await buildMcpb(file);
    const plan = await ext.prepareFileInstall(file);
    const staged = () => readdir(join(paths().cellarHome, 'extensions')).then((n) => n.filter((x) => x.startsWith('.staging-')));
    expect(await staged()).toHaveLength(1);
    await ext.cancelInstall(plan.token);
    expect(await staged()).toHaveLength(0);
    await expect(ext.confirmInstall(plan.token, { token: 'x' })).rejects.toThrow(/expired/);
  });

  it('refuses other file types', async () => {
    await expect(ext.prepareFileInstall(join(scratch, 'x.exe'))).rejects.toThrow(/\.mcpb/);
  });
});

describe('extensions installed by Claude Desktop', () => {
  it('lists them from APPDATA, adds one in place, and never deletes its folder on removal', async () => {
    const appdata = join(scratch, 'appdata');
    const dir = join(appdata, 'Claude', 'Claude Extensions', 'ant.dir.test.warehouse');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifestFor({ name: 'ClaudeWarehouse', user_config: {} })));
    await writeFile(join(dir, 'server.mjs'), serverSource);
    await mkdir(join(appdata, 'Claude', 'Claude Extensions', 'broken'), { recursive: true });
    await writeFile(join(appdata, 'Claude', 'Claude Extensions', 'broken', 'manifest.json'), '{nope');
    process.env.APPDATA = appdata;

    const listed = await ext.listClaudeDesktopExtensions();
    expect(listed.map((e) => [e.name, e.added, !!e.error])).toEqual([
      ['broken', false, true],
      ['ClaudeWarehouse', false, false],
    ]);
    await expect(ext.prepareClaudeDesktopInstall(join(scratch, 'elsewhere'))).rejects.toThrow(/not one of the extensions/);

    const plan = await ext.prepareClaudeDesktopInstall(dir);
    expect(plan).toMatchObject({ source: 'claude-desktop', owned: false, dir });
    expect(listStoredConnectors()).toHaveLength(0);
    const status = await ext.confirmInstall(plan.token, {});
    expect(status.state, status.message).toBe('connected');
    expect(status.config.extension).toEqual({ source: 'claude-desktop' });
    expect((await ext.listClaudeDesktopExtensions()).find((e) => e.name === 'ClaudeWarehouse')?.added).toBe(true);

    await connectors.remove(status.config.id);
    expect(existsSync(join(dir, 'manifest.json'))).toBe(true);
    expect(listStoredConnectors()).toHaveLength(0);
  });
});

// A trimmed copy of the live registry response (GET /v0.1/servers?search=…&version=latest).
const REGISTRY_RESPONSE = {
  servers: [
    { server: { name: 'com.blenderbridge/blender-bridge', title: 'Blender Bridge', description: 'Control Blender from AI.', version: '1.1.0', remotes: [{ type: 'streamable-http', url: 'https://mcp.blenderbridge.com/mcp', headers: [{ name: 'X-Api-Key', isRequired: true, isSecret: true, description: 'Your key' }] }] }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true } } },
    { server: { name: 'io.github.ellmos-ai/ellmos-blender-use-mcp', description: 'Blender via npm.', version: '0.1.0', packages: [{ registryType: 'npm', identifier: 'ellmos-blender-use-mcp', version: '0.1.0', runtimeHint: 'npx', transport: { type: 'stdio' }, environmentVariables: [{ name: 'BLENDER_PORT', description: 'Port', default: '9876' }, { name: 'LICENSE', isRequired: true, isSecret: true }] }] }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true } } },
    { server: { name: 'io.github.mifsopo1/mifblender', description: 'Blender via uvx.', version: '1.5.5', packages: [{ registryType: 'pypi', identifier: 'mifblender-mcp', version: '1.5.5', runtimeHint: 'uvx', transport: { type: 'stdio' } }] }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true } } },
    { server: { name: 'io.github.Ker102/vipermesh-blender', description: 'A bundle.', version: '1.3.0', packages: [{ registryType: 'mcpb', identifier: 'https://example.com/v.mcpb', version: '1.3.0', transport: { type: 'stdio' } }] }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true } } },
    { server: { name: 'io.github.old/old', description: 'Old version', version: '0.0.1', remotes: [{ type: 'sse', url: 'https://old.example.com/sse' }] }, _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: false } } },
  ],
  metadata: { count: 5 },
};

describe('the MCP registry', () => {
  const stubRegistry = () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(String(url));
        return new Response(JSON.stringify(REGISTRY_RESPONSE), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    return calls;
  };

  it('asks for the latest versions and maps each entry to what can be installed', async () => {
    const calls = stubRegistry();
    const results = await registry.searchRegistry('blender');
    expect(calls[0]).toContain('https://registry.modelcontextprotocol.io/v0.1/servers?');
    expect(calls[0]).toContain('version=latest');
    expect(calls[0]).toContain('search=blender');
    expect(results.map((r) => r.name)).toEqual(['com.blenderbridge/blender-bridge', 'io.github.ellmos-ai/ellmos-blender-use-mcp', 'io.github.mifsopo1/mifblender', 'io.github.Ker102/vipermesh-blender']);
    expect(results.map((r) => r.options.map((o) => [o.kind, o.supported]))).toEqual([[['remote', true]], [['npm', true]], [['pypi', true]], [['other', false]]]);
    expect(results[3].options[0].reason).toMatch(/not supported/);
    expect(results[0].title).toBe('Blender Bridge');
  });

  it('stages an npm server as absolute npx with -y, asks for its variables, and saves only after confirm', async () => {
    stubRegistry();
    const bin = join(scratch, 'bin');
    await mkdir(bin, { recursive: true });
    // A stand-in npx that exits at once, so nothing is downloaded or run.
    await writeFile(join(bin, 'npx.cmd'), '@exit /b 1\r\n');
    await writeFile(join(bin, 'npx'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    process.env.PATH = `${bin}${delimiter}${savedEnv.PATH}`;
    const plan = await registry.prepareRegistryInstall('io.github.ellmos-ai/ellmos-blender-use-mcp');
    expect(plan.source).toBe('registry');
    expect(plan.command.startsWith(bin)).toBe(true);
    expect(plan.args).toEqual(['-y', 'ellmos-blender-use-mcp@0.1.0']);
    expect(plan.fields.map((f) => [f.key, f.required, f.sensitive, f.default])).toEqual([['BLENDER_PORT', false, false, '9876'], ['LICENSE', true, true, undefined]]);
    expect(listStoredConnectors()).toHaveLength(0);

    await expect(ext.confirmInstall(plan.token, {})).rejects.toThrow(/LICENSE/);
    const status = await ext.confirmInstall(plan.token, { LICENSE: 'abc' });
    expect(status.config).toMatchObject({ name: 'io.github.ellmos-ai/ellmos-blender-use-mcp', command: plan.command, args: plan.args, env: { BLENDER_PORT: '9876', LICENSE: 'abc' }, extension: { source: 'registry' } });
    await connectors.remove(status.config.id);
    expect(listStoredConnectors()).toHaveLength(0);
    process.env.PATH = savedEnv.PATH;
  });

  it('stages a remote server as an http connector with its header prompted', async () => {
    stubRegistry();
    const plan = await registry.prepareRegistryInstall('com.blenderbridge/blender-bridge');
    expect(plan).toMatchObject({ transport: 'http', url: 'https://mcp.blenderbridge.com/mcp', command: '' });
    expect(plan.fields).toMatchObject([{ key: 'header:X-Api-Key', required: true, sensitive: true }]);
    const spy = vi.spyOn(connectors, 'sync').mockResolvedValue();
    vi.spyOn(connectors, 'list').mockResolvedValue([]);
    try {
      await ext.confirmInstall(plan.token, { 'header:X-Api-Key': 'k' }).catch(() => undefined);
    } finally {
      spy.mockRestore();
      vi.restoreAllMocks();
    }
    const saved = listStoredConnectors().find((c) => c.name === 'Blender Bridge')!;
    expect(saved).toMatchObject({ transport: 'http', url: 'https://mcp.blenderbridge.com/mcp', headers: { 'X-Api-Key': 'k' }, enabled: true });
    await connectors.remove(saved.id);
  });

  it('maps pypi to absolute uvx, and refuses what cannot be installed', async () => {
    stubRegistry();
    const bin = join(scratch, 'bin2');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'uvx.cmd'), '@exit /b 1\r\n');
    await writeFile(join(bin, 'uvx'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    process.env.PATH = `${bin}${delimiter}${savedEnv.PATH}`;
    const plan = await registry.prepareRegistryInstall('io.github.mifsopo1/mifblender');
    expect(plan.command.startsWith(bin)).toBe(true);
    expect(plan.args).toEqual(['mifblender-mcp@1.5.5']);
    expect(plan.env).toEqual(['PYTHONIOENCODING', 'PYTHONUTF8']);
    await ext.cancelInstall(plan.token);
    process.env.PATH = savedEnv.PATH;
    await expect(registry.prepareRegistryInstall('io.github.Ker102/vipermesh-blender')).rejects.toThrow(/not supported/);
    await expect(registry.prepareRegistryInstall('nope/nothing')).rejects.toThrow(/not found/);
  });

  it('turns a network failure into a readable error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))));
    await expect(registry.searchRegistry('x')).rejects.toThrow(/Could not reach the MCP registry/);
  });
});

describe('agent tools', () => {
  const base = { skills: false, incognito: false, readOnly: false };
  const names = async (settings: Record<string, unknown>, options: Record<string, unknown> = {}) =>
    (await extraTools({ ...base, ...options, settings: { memoryEnabled: false, chatReferenceEnabled: false, searchPastChats: false, browserEnabled: false, selfScheduling: false, computerUse: false, expertEnabled: false, expertModel: null, ...settings } as never })).map((t) => t.name);

  it('are absent from the tool list when the setting is off', async () => {
    const off = await names({ extensionTools: false });
    expect(off).not.toContain('search_extensions');
    expect(off).not.toContain('install_extension');
  });

  it('are offered when on, install is withheld in read-only modes and incognito chats get neither', async () => {
    expect(await names({ extensionTools: true })).toEqual(expect.arrayContaining(['search_extensions', 'install_extension']));
    const readOnly = await names({ extensionTools: true }, { readOnly: true });
    expect(readOnly).toContain('search_extensions');
    expect(readOnly).not.toContain('install_extension');
    expect(await names({ extensionTools: true }, { incognito: true })).not.toContain('install_extension');
  });
});
