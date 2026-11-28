import type { AdapterInfo, GgufSummary } from '@shared/types/models';
import type { LocalModel } from './local-index';

/** A LoRA adapter GGUF (`general.type = adapter`): it goes on top of a model and is never a model of its own. */
export const isAdapterFile = (model: Pick<LocalModel, 'gguf'>): boolean => !!model.gguf?.adapter;

/**
 * Whether llama.cpp can apply this adapter to the model: same architecture, same number of layers and the same
 * hidden size. llama.cpp refuses a mismatch when it loads; a fine-tune of the same base also passes, as it would
 * there (the adapter applies, though it was trained on different weights).
 */
export function adapterFits(adapter: GgufSummary, model: GgufSummary): boolean {
  if (!adapter.adapter || model.adapter) return false;
  if (adapter.architecture !== model.architecture) return false;
  if (adapter.blockCount && model.blockCount && adapter.blockCount > model.blockCount) return false;
  if (adapter.embeddingLength && model.embeddingLength && adapter.embeddingLength !== model.embeddingLength) return false;
  return true;
}

export function toAdapterInfo(file: LocalModel): AdapterInfo {
  return {
    path: file.path,
    fileName: file.fileName,
    sizeBytes: file.sizeBytes,
    trainedOn: file.gguf?.name,
    rank: file.gguf?.adapter?.rank,
    alpha: file.gguf?.adapter?.alpha,
  };
}

/** The adapters in the library that fit `model`, by file name. */
export function adaptersFor(model: LocalModel, library: LocalModel[]): AdapterInfo[] {
  const g = model.gguf;
  if (!g || g.adapter) return [];
  return library
    .filter((f) => f.gguf && adapterFits(f.gguf, g))
    .map(toAdapterInfo)
    .sort((a, b) => a.fileName.localeCompare(b.fileName));
}
