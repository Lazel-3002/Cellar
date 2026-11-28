/** The app's one saved-context folder and the rules that keep it small. */
import { logger } from '../../lib/log';
import { settings } from '../../services/settings';
import { paths } from '../../system/paths';
import { KvStore } from './kv-store';

const log = logger('kv-cache');
const GB = 1024 ** 3;

let store: KvStore | null = null;

export function kvStore(): KvStore {
  return (store ??= new KvStore(paths().kvCache));
}

/** Deletes files past the days and size limits in Settings. Safe to call at any time. */
export async function runKvCleanup(): Promise<void> {
  const app = settings.get();
  try {
    const { removed, freedBytes } = await kvStore().cleanup({ maxAgeDays: app.kvCacheDays, maxBytes: Math.round(app.kvCacheMaxGB * GB) });
    if (removed) log.info(`removed ${removed} saved context file${removed === 1 ? '' : 's'} (${Math.round(freedBytes / 1024 / 1024)} MiB)`);
  } catch (err) {
    log.warn('saved context cleanup failed', err);
  }
}

/** Called when conversations are deleted: their saved contexts go with them. */
export function removeKvForConversations(ids: string[]): void {
  if (!ids.length) return;
  try {
    void kvStore()
      .removeConversations(ids)
      .catch((err) => log.warn('could not delete saved contexts', err));
  } catch (err) {
    // The app's folders are not set up (tests of the database alone): nothing is saved, so nothing to delete.
    log.warn('could not delete saved contexts', err);
  }
}
