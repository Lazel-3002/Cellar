import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/form';
import { Spinner } from '@/components/ui/misc';
import { invoke } from '@/lib/ipc';
import { useCodeUi } from '@/stores/code';
import { useUi } from '@/stores/ui';

/** New-task and new-session screens: an optional name for the folder Cellar will create. */
export function NewFolderName({ value, onChange }: { value: string; onChange: (name: string) => void }) {
  return (
    <input
      data-testid="new-folder-name"
      aria-label="Name for the new folder"
      placeholder="Folder name (optional)"
      title="Cellar creates a new folder with this name. Leave it empty for a dated one."
      value={value}
      maxLength={80}
      onChange={(e) => onChange(e.target.value)}
      className="no-drag h-7 w-52 rounded-lg border border-composer-border bg-composer px-2 text-[13px] text-foreground outline-none placeholder:text-muted-foreground focus:border-brand/50"
    />
  );
}

/** Rename the folder Cellar made for a Cowork task or Code session. */
export function RenameFolderDialog({ conversationId, name, onClose }: { conversationId: string; name: string; onClose: () => void }) {
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const unchanged = !value.trim() || value.trim() === name;

  const rename = async () => {
    if (unchanged || busy) return;
    setBusy(true);
    try {
      const { from, to } = await invoke('tasks:renameFolder', conversationId, value);
      // The new-task and new-session screens may still have the old path picked.
      if (useCodeUi.getState().repo === from) useCodeUi.getState().setRepo(to);
      if (useUi.getState().coworkFolder === from) useUi.getState().setCoworkFolder(to);
      toast.success('Folder renamed', { description: to });
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Rename folder"
      description="Terminals and running commands in this folder are closed first."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" data-testid="confirm-rename-folder" onClick={() => void rename()} disabled={busy || unchanged}>
            {busy && <Spinner className="size-3.5" />} Rename
          </Button>
        </>
      }
    >
      <Input
        autoFocus
        aria-label="Folder name"
        value={value}
        maxLength={80}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && void rename()}
        className="w-full"
      />
    </Dialog>
  );
}
