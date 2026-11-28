import { AlarmClock } from 'lucide-react';

/** A fired reminder in the transcript: the model's own wake-up, not something the user typed. */
export function ReminderNote({ waited, what }: { waited: string; what: string }) {
  return (
    <div className="flex items-center justify-center gap-2 text-[12.5px] text-muted-foreground animate-fade-in" data-testid="reminder-note" title={what}>
      <AlarmClock className="size-3.5 shrink-0" />
      <span className="shrink-0">Reminder · {waited} later</span>
      <span className="selectable min-w-0 truncate text-foreground">{what}</span>
    </div>
  );
}
