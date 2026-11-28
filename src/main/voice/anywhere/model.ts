/**
 * The chat model Edit and Ask use, picked much as the composer picks one: the default model, else one
 * that is loaded right now (no wait for a load), else the one the latest chat used, else the first chat
 * model there is. The composer's own pick lives in its window, so the latest chat stands in for it.
 */
import type { ModelEntry, ModelRef } from '@shared/types/models';
import { get } from '../../db/client';
import { providers } from '../../providers/registry';
import { settings } from '../../services/settings';

function latestChatModel(): ModelRef | null {
  const row = get<{ model_provider: string | null; model_id: string | null }>(
    'SELECT model_provider, model_id FROM conversations WHERE model_provider IS NOT NULL AND model_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1',
  );
  return row?.model_provider && row.model_id ? { providerId: row.model_provider, modelId: row.model_id } : null;
}

export async function voiceChatModel(): Promise<ModelEntry> {
  const models = (await providers.listModels()).filter((m) => !m.capabilities.embedding);
  const find = (ref: ModelRef | null | undefined) => (ref ? models.find((m) => m.ref.providerId === ref.providerId && m.ref.modelId === ref.modelId) : undefined);
  const pick = find(settings.get().defaultModel) ?? models.find((m) => m.loaded) ?? find(latestChatModel()) ?? models[0];
  if (!pick) throw new Error('No chat model is available. Download one in Cellar, or start the app that serves your models.');
  return pick;
}
