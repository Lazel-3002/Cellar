/** Which connectors came from an extension, and which folder holds it. Cellar-owned folders are deleted with the connector. */
import { rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { ExtensionSource } from '@shared/types/customize';
import { all, get, run } from '../db/client';
import { paths } from '../system/paths';

export interface ExtensionRecord {
  connectorId: string;
  /** Empty for registry servers, which have no folder. */
  dir: string;
  /** Cellar made this folder, so removing the connector removes it. Claude Desktop's folders are never owned. */
  owned: boolean;
  source: ExtensionSource;
}

interface Row {
  connector_id: string;
  dir: string;
  owned: number;
  source: string;
}

const toRecord = (r: Row): ExtensionRecord => ({ connectorId: r.connector_id, dir: r.dir, owned: r.owned === 1, source: r.source as ExtensionSource });

/** Where Cellar unpacks extensions it owns. */
export const extensionsDir = () => join(paths().cellarHome, 'extensions');

export function getExtensionRecord(connectorId: string): ExtensionRecord | undefined {
  const row = get<Row>('SELECT * FROM connector_extensions WHERE connector_id = ?', connectorId);
  return row ? toRecord(row) : undefined;
}

export function listExtensionRecords(): ExtensionRecord[] {
  return all<Row>('SELECT * FROM connector_extensions').map(toRecord);
}

export function findExtensionByDir(dir: string): ExtensionRecord | undefined {
  const wanted = resolve(dir).toLowerCase();
  return listExtensionRecords().find((r) => r.dir && resolve(r.dir).toLowerCase() === wanted);
}

export function saveExtensionRecord(record: ExtensionRecord): void {
  run('INSERT OR REPLACE INTO connector_extensions (connector_id, dir, owned, source) VALUES (?, ?, ?, ?)', record.connectorId, record.dir, record.owned ? 1 : 0, record.source);
}

export function deleteExtensionRecord(connectorId: string): void {
  run('DELETE FROM connector_extensions WHERE connector_id = ?', connectorId);
}

/** True only for a path inside Cellar's own extensions folder (never the folder itself). */
export function isInsideExtensionsDir(dir: string): boolean {
  const root = resolve(extensionsDir()) + sep;
  return resolve(dir).toLowerCase().startsWith(root.toLowerCase()) && resolve(dir).length > root.length;
}

/**
 * Delete an extension's folder if Cellar owns it. The path is checked again here, not just trusted from the
 * database. A server that was running may hold files (a .venv's python.exe) for a moment, hence the retries.
 */
export async function removeOwnedFolder(record: ExtensionRecord): Promise<void> {
  if (!record.owned || !record.dir || !isInsideExtensionsDir(record.dir)) return;
  await rm(record.dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}
