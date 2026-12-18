/** IPC for extensions: Claude Desktop's installed ones, .mcpb / .dxt files, and the public MCP registry. */
import { z } from 'zod';
import { searchRegistry, prepareRegistryInstall } from '../connectors/extension-registry';
import { cancelInstall, confirmInstall, listClaudeDesktopExtensions, prepareClaudeDesktopInstall, prepareFileInstall } from '../connectors/extensions';
import { handle } from './register';

export function registerExtensionHandlers(): void {
  handle('extensions:claudeDesktop', () => listClaudeDesktopExtensions());
  handle('extensions:prepareClaudeDesktop', (dir) => prepareClaudeDesktopInstall(z.string().min(1).max(4096).parse(dir)));
  handle('extensions:prepareFile', (path) => prepareFileInstall(z.string().min(1).max(4096).parse(path)));
  handle('extensions:prepareRegistry', (name, option) => prepareRegistryInstall(z.string().min(1).max(300).parse(name), z.number().int().min(0).max(50).optional().parse(option)));
  handle('extensions:confirm', (token, values) => confirmInstall(z.string().min(1).parse(token), z.record(z.string(), z.string().max(10_000)).parse(values)));
  handle('extensions:cancel', (token) => cancelInstall(z.string().min(1).parse(token)));
  handle('extensions:registrySearch', (query) => searchRegistry(z.string().max(200).parse(query)));
}
