/** A saved conversation context (llama.cpp's KV cache for one conversation and one model), kept on disk. */
export interface KvCacheEntry {
  /** The conversation it belongs to. */
  conversationId: string;
  /** Title of that conversation, when it still exists. */
  title?: string;
  modelId: string;
  /** Tokens of conversation the file holds. */
  tokens: number;
  /** Size of the file on disk. */
  bytes: number;
  savedAt: number;
  /** When it was last saved or restored; the days-to-keep rule counts from here. */
  lastUsedAt: number;
  /** Pinned entries are never deleted by the days or size rules. */
  pinned: boolean;
  /** How long the last restore took, in milliseconds. */
  restoredMs?: number;
}

export interface KvCacheSummary {
  entries: KvCacheEntry[];
  totalBytes: number;
}
