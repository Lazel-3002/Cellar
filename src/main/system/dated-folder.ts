import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** What the user typed, as a folder name every system accepts; empty when nothing usable is left. */
export function cleanFolderName(input: string): string {
  const name = input
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-')
    .trim()
    .slice(0, 80)
    // Windows drops trailing dots and spaces, and "." and ".." are not names.
    .replace(/^[\s.-]+|[\s.-]+$/g, '');
  return RESERVED.test(name) ? `folder-${name}` : name;
}

/**
 * A new, empty folder for work the user chose no folder for (Cowork tasks, Code sessions), with the name
 * the user gave, or else named by day and conversation: `<parent>/2026-11-27-4285ec49`. A folder that is
 * already there is never reused: the name then gets "-2", "-3"…
 */
export async function createDatedFolder(parent: string, conversationId: string, wanted?: string): Promise<string> {
  const day = new Date().toISOString().slice(0, 10);
  const name = cleanFolderName(wanted ?? '') || `${day}-${conversationId.slice(0, 8)}`;
  await mkdir(parent, { recursive: true });
  for (let n = 1; ; n++) {
    const dir = join(parent, n === 1 ? name : `${name}-${n}`);
    try {
      await mkdir(dir);
      return dir;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}
