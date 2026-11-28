import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * A new, empty folder for work the user chose no folder for (Cowork tasks, Code sessions), named by day
 * and conversation: `<parent>/2026-11-27-4285ec49`. A folder that is already there is never reused:
 * the name then gets "-2", "-3"…
 */
export async function createDatedFolder(parent: string, conversationId: string): Promise<string> {
  const day = new Date().toISOString().slice(0, 10);
  const name = `${day}-${conversationId.slice(0, 8)}`;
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
