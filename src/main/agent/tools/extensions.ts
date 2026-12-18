/**
 * `search_extensions` and `install_extension`: the model finding and adding an MCP server from the public registry.
 * Both are off unless Settings > "Find extensions" is on, and when off they are not offered to the model at all.
 * `install_extension` is `alwaysAsk`: the runner asks the user in every approval mode, and the install happens only after a yes.
 */
import { z } from 'zod';
import { prepareRegistryInstall, searchRegistry } from '../../connectors/extension-registry';
import { cancelInstall, confirmInstall, prepareFileInstall, stagedPlan } from '../../connectors/extensions';
import { clip, defineTool, ToolError } from './types';

export const searchExtensionsTool = defineTool({
  name: 'search_extensions',
  description: 'Search the public MCP registry for servers (extensions) that add tools, for example "blender", "github" or "postgres". Returns names to pass to install_extension. Only installable results are marked with how they would run.',
  category: 'web',
  input: z.object({ query: z.string().min(1).max(200).describe('What the user needs, in a few keywords.') }),
  // Searching sends only the query text to the registry.
  async run(args, ctx) {
    const results = await searchRegistry(args.query, 15);
    if (results.length === 0) return `Nothing in the MCP registry matched "${args.query}".`;
    const lines = results.map((r) => {
      const ok = r.options.filter((o) => o.supported).map((o) => o.kind);
      return `${r.name}${r.version ? ` ${r.version}` : ''}: ${r.description.slice(0, 160)} [${ok.length ? `installable via ${[...new Set(ok)].join(', ')}` : 'not installable here'}]`;
    });
    return clip(lines.join('\n'), ctx.maxResultChars, 'the list is long');
  },
});

/** Tokens of installs described to the user for this exact call, so run() installs what was approved and nothing else. */
const staged = new Map<string, string>();
const stableJson = (args: { name?: string; file?: string }) => JSON.stringify([args.name ?? '', args.file ?? '']);

const installInput = z.object({
  name: z.string().min(1).max(300).optional().describe('A registry name from search_extensions, for example io.github.owner/server.'),
  file: z.string().min(1).max(1000).optional().describe('Or the path of a .mcpb / .dxt / .zip extension file on this computer.'),
});

export const installExtensionTool = defineTool({
  name: 'install_extension',
  description: 'Install an MCP server as a connector, from a registry name (see search_extensions) or an extension file. The user is always shown exactly what will run and must approve it; nothing is installed otherwise. Servers that need secrets or settings are added by the user in Customize > Connectors instead.',
  category: 'plan',
  alwaysAsk: true,
  input: installInput,
  async approval(args) {
    if (!args.name && !args.file) throw new ToolError('Give either name (from search_extensions) or file.');
    const plan = args.file ? await prepareFileInstall(args.file) : await prepareRegistryInstall(args.name!);
    staged.set(stableJson(args), plan.token);
    const run = plan.transport === 'stdio' ? `${plan.command} ${plan.args.join(' ')}`.trim() : `${plan.transport} ${plan.url}`;
    return {
      kind: 'action',
      title: `Install the extension "${plan.name}"?`,
      preview: [
        plan.description && plan.description.slice(0, 300),
        `Runs on this computer: ${run}`,
        plan.env.length ? `Environment variables set: ${plan.env.join(', ')}` : '',
        plan.dir ? `Folder: ${plan.dir}` : '',
        plan.fields.some((f) => f.required && !f.default) ? 'It needs settings you must fill in, so it cannot be added from here.' : '',
        'This runs third-party code with your permissions.',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  },
  async run(args) {
    const key = stableJson(args);
    const token = staged.get(key);
    staged.delete(key);
    // No token means approval() never described this install to the user. Nothing runs.
    if (!token || !stagedPlan(token)) throw new ToolError('This install was not approved. Ask the user, and try again.');
    const plan = stagedPlan(token)!;
    if (plan.fields.some((f) => f.required && !f.default)) {
      await cancelInstall(token);
      throw new ToolError(`${plan.name} needs settings (${plan.fields.filter((f) => f.required && !f.default).map((f) => f.title).join(', ')}) that only the user should enter. Tell them to add it in Customize > Connectors.`);
    }
    const status = await confirmInstall(token, {});
    return `Installed "${status.config.name}" (${status.state}${status.state === 'connected' ? `, ${status.tools.length} tools` : status.message ? `: ${status.message}` : ''}).`;
  },
});

export const EXTENSION_TOOLS = [searchExtensionsTool, installExtensionTool];
