import { Download } from 'lucide-react';
import { toast } from 'sonner';
import type { ChatExportFormat } from '@shared/types/chat';
import { MenuItem, MenuSub } from '@/components/ui/menu';
import { invoke } from '@/lib/ipc';

async function exportChat(id: string, format: ChatExportFormat): Promise<void> {
  try {
    const path = await invoke('chat:export', id, format);
    if (path) toast.success('Chat exported', { description: path });
  } catch (err) {
    toast.error(err instanceof Error ? err.message : 'Could not export this chat.');
  }
}

/** "Export" in a chat's menu: save the conversation as a Markdown or JSON file. */
export function ExportMenu({ conversationId }: { conversationId: string }) {
  return (
    <MenuSub label="Export" icon={<Download />}>
      <MenuItem onSelect={() => void exportChat(conversationId, 'markdown')}>Markdown (.md)</MenuItem>
      <MenuItem onSelect={() => void exportChat(conversationId, 'json')}>JSON (.json)</MenuItem>
    </MenuSub>
  );
}
