import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { AppWindow, Ban, ChevronRight, CircleAlert, FileCode, Globe, HandHelping, MousePointerClick, Plug, ShieldAlert, SquareTerminal } from 'lucide-react';
import { toast } from 'sonner';
import type { ApprovalAction, ToolPart } from '@shared/types/agent';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/form';
import { attachmentImageUrl } from '@/components/chat/Attachments';
import { Markdown } from '@/components/chat/Markdown';
import { Spinner } from '@/components/ui/misc';
import { invoke } from '@/lib/ipc';
import { describeTool, hostOf, LIVE_WRITE_TOOLS, lineDiff, toolArgs } from '@/lib/tasks';
import { cn } from '@/lib/utils';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** While the model is still writing, only the newest lines are drawn, so a very long file stays cheap to update. */
const LIVE_MAX_LINES = 400;

function CodeBlock({ children, className, maxLines = 40, live = false }: { children: string; className?: string; maxLines?: number; live?: boolean }) {
  const [all, setAll] = useState(false);
  const ref = useRef<HTMLPreElement>(null);
  // Follow the end of the text while it grows, unless the reader scrolled up to look at something earlier.
  const following = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (live && el && following.current) el.scrollTop = el.scrollHeight;
  }, [children, live]);
  const lines = children.split('\n');
  const hidden = live && lines.length > LIVE_MAX_LINES ? lines.length - LIVE_MAX_LINES : 0;
  const clipped = !live && !all && lines.length > maxLines;
  const body = live ? (hidden ? lines.slice(hidden).join('\n') : children) : clipped ? lines.slice(0, maxLines).join('\n') : children;
  return (
    <div className={cn('overflow-hidden rounded-lg border border-divider bg-code', className)}>
      {hidden > 0 && <div className="border-b border-divider px-3 py-1 text-[11.5px] text-muted-foreground">{hidden.toLocaleString('en-US')} earlier lines not shown while writing</div>}
      <pre
        ref={ref}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="selectable max-h-[420px] overflow-auto px-3 py-2 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap text-fg-2"
      >
        {live && !children ? <span className="text-muted-foreground">Waiting for the first lines…</span> : body}
      </pre>
      {clipped && (
        <button onClick={() => setAll(true)} className="w-full border-t border-divider py-1 text-[12px] text-muted-foreground hover:bg-hover hover:text-foreground">
          Show all {lines.length.toLocaleString('en-US')} lines
        </button>
      )}
    </div>
  );
}

export function DiffView({ before, after }: { before: string; after: string }) {
  const lines = lineDiff(before, after);
  return (
    <div className="selectable max-h-[420px] overflow-auto rounded-lg border border-divider bg-code py-1 font-mono text-[12px] leading-[1.55]">
      {lines.map((line, i) => (
        <div
          key={i}
          className={cn('flex px-3 whitespace-pre-wrap', line.type === 'add' && 'bg-success/12 text-foreground', line.type === 'del' && 'bg-danger/12 text-foreground', line.type === 'same' && 'text-muted-foreground')}
        >
          <span className="w-4 shrink-0 select-none">{line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}</span>
          <span className="min-w-0 flex-1">{line.text || ' '}</span>
        </div>
      ))}
    </div>
  );
}

const str = (value: unknown) => (typeof value === 'string' ? value : '');

/** What the call is doing, shown when a step is expanded or awaiting approval. */
function CallDetails({ part }: { part: ToolPart }) {
  // While the model is still writing the call, show what has arrived so far.
  const live = part.status === 'streaming';
  const args = toolArgs(part);
  switch (part.name) {
    case 'write_file':
      return <CodeBlock live={live}>{str(args.content)}</CodeBlock>;
    case 'edit_file':
      return <DiffView before={str(args.old_string)} after={str(args.new_string)} />;
    case 'run_command':
    case 'run_background':
      return <CodeBlock live={live}>{str(args.command)}</CodeBlock>;
    case 'create_docx':
    case 'create_pdf':
      return <CodeBlock live={live}>{str(args.markdown)}</CodeBlock>;
    case 'ask_expert':
      return (
        <div className="space-y-2">
          <div className="text-[11.5px] font-medium tracking-wide text-muted-foreground uppercase">Sent to the expert (files are read by Cellar)</div>
          <div className="selectable rounded-lg border border-divider bg-code px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap text-fg-2">{str(args.question)}</div>
          {Array.isArray(args.files) && args.files.length > 0 && (
            <div className="selectable flex flex-wrap gap-1.5">
              {args.files.map((f) => (
                <span key={String(f)} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">
                  {String(f)}
                </span>
              ))}
            </div>
          )}
          {str(args.code) ? <CodeBlock live={live}>{str(args.code)}</CodeBlock> : null}
        </div>
      );
    case 'create_xlsx':
    case 'create_pptx':
      return <CodeBlock maxLines={24}>{JSON.stringify(part.name === 'create_xlsx' ? args.sheets : args.slides, null, 2)}</CodeBlock>;
    case 'todo_write':
      return null;
    default: {
      const json = Object.keys(args).length ? JSON.stringify(args, null, 2) : part.argsText;
      return json && json !== '{}' ? <CodeBlock maxLines={16}>{json}</CodeBlock> : null;
    }
  }
}

function ResultBlock({ part, messageId }: { part: ToolPart; messageId: string }) {
  const [full, setFull] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const result = full ?? part.result ?? '';
  if (!result || part.status === 'denied') return null;
  // The expert's answer is prose with code in it, so it is shown as formatted text rather than monospace.
  if (part.name === 'ask_expert' && part.status === 'done') {
    return (
      <div>
        <div className="mb-1 text-[11.5px] font-medium tracking-wide text-muted-foreground uppercase">The expert&apos;s answer</div>
        <div className="rounded-lg border border-divider bg-card px-3 py-2">
          <Markdown content={result} artifacts={false} className="text-[13.5px]!" />
        </div>
      </div>
    );
  }
  return (
    <div>
      <div className="mb-1 text-[11.5px] font-medium tracking-wide text-muted-foreground uppercase">{part.status === 'error' ? 'Error' : 'Result'}</div>
      <CodeBlock className={cn(part.status === 'error' && 'border-danger/30')}>{result}</CodeBlock>
      {part.resultTruncated && full === null && (
        <button
          disabled={loading}
          className="mt-1 text-[12px] text-brand hover:underline disabled:opacity-50"
          onClick={async () => {
            setLoading(true);
            try {
              setFull(await invoke('tasks:toolResult', messageId, part.id));
            } catch (err) {
              toast.error(errorText(err));
            } finally {
              setLoading(false);
            }
          }}
        >
          {loading ? 'Loading…' : 'Show full output'}
        </button>
      )}
    </div>
  );
}

/** The text a live step is writing, for the running line count. */
function liveText(part: ToolPart): string {
  const args = toolArgs(part);
  return str(args.content) || str(args.markdown) || str(args.command) || str(args.new_string);
}

function durationLabel(part: ToolPart): string {
  if (part.status === 'streaming' && LIVE_WRITE_TOOLS.has(part.name)) {
    const text = liveText(part);
    if (!text) return '';
    const lines = text.split('\n').length;
    return `${lines.toLocaleString('en-US')} line${lines === 1 ? '' : 's'}`;
  }
  if (!part.startedAt || !part.finishedAt) return '';
  const ms = part.finishedAt - part.startedAt;
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** What the model saw after a computer-use step (the numbered boxes are Cellar's). */
function ScreenShot({ id }: { id: string }) {
  const [large, setLarge] = useState(false);
  return (
    <button type="button" onClick={() => setLarge((v) => !v)} className="block" title={large ? 'Show smaller' : 'Show larger'}>
      <img src={attachmentImageUrl(id)} alt="The screen after this step" className={cn('rounded-lg border border-divider', large ? 'w-full' : 'max-h-56 w-auto')} />
    </button>
  );
}

/** A picture the model made or edited, shown under the step without opening it. */
function MadePicture({ id }: { id: string }) {
  const [large, setLarge] = useState(false);
  return (
    <button type="button" onClick={() => setLarge((v) => !v)} className="mt-1 mb-2 ml-[30px] block" title={large ? 'Show smaller' : 'Show larger'} data-testid="made-picture">
      <img src={attachmentImageUrl(id)} alt="The picture" className={cn('rounded-xl border border-divider', large ? 'max-h-[80vh] w-auto max-w-full' : 'max-h-80 w-auto')} />
    </button>
  );
}

/** Code sessions let file steps open in the editor pane. */
export const OpenFileContext = createContext<((path: string) => void) | null>(null);

const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file']);

export function ToolStep({ part, messageId, defaultOpen = false }: { part: ToolPart; messageId: string; defaultOpen?: boolean }) {
  // Open by itself while the model writes a file or command so it can be read as it appears; folds again when done,
  // unless the reader opened or closed it.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const watching = part.status === 'streaming' && LIVE_WRITE_TOOLS.has(part.name);
  // The expert's question and answer are the point of that step, so it starts open.
  const open = chosen ?? (defaultOpen || watching || part.name === 'ask_expert');
  const setOpen = (update: (o: boolean) => boolean) => setChosen(update(open));
  const onOpenFile = useContext(OpenFileContext);
  const info = describeTool(part);
  const running = part.status === 'running' || part.status === 'streaming';
  const failed = part.status === 'error';
  const denied = part.status === 'denied';
  const cancelled = part.status === 'cancelled';
  const verb = running ? info.active : failed ? info.failed : denied ? 'Denied:' : cancelled ? 'Not run:' : info.done;
  const Icon = info.icon;
  return (
    <div data-testid="tool-step" data-tool={part.name} data-status={part.status} className="font-sans">
      <button onClick={() => setOpen((o) => !o)} className="group flex w-full min-w-0 items-center gap-2.5 rounded-md py-1 text-left text-[13.5px]">
        <span className={cn('flex size-5 shrink-0 items-center justify-center text-muted-foreground', failed && 'text-danger', denied && 'text-warning')}>
          {running ? <Spinner className="size-3.5" /> : failed ? <CircleAlert className="size-3.5" /> : denied || cancelled ? <Ban className="size-3.5" /> : <Icon className="size-3.5" strokeWidth={1.9} />}
        </span>
        <span className={cn('min-w-0 truncate text-fg-2 group-hover:text-foreground', running && 'shimmer', (denied || cancelled) && 'text-muted-foreground')}>
          {verb}
          {info.target && (
            <>
              {' '}
              <span className="rounded bg-muted px-1 py-px font-mono text-[12px] text-foreground">{info.target}</span>
            </>
          )}
          {running ? '…' : ''}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-[11.5px] text-muted-foreground tabular-nums">
          {durationLabel(part)}
          <ChevronRight className={cn('size-3.5 opacity-0 transition group-hover:opacity-100', open && 'rotate-90 opacity-100')} />
        </span>
      </button>
      {part.category === 'image' && part.status === 'done' && part.resultImages?.length ? <MadePicture id={part.resultImages[part.resultImages.length - 1]} /> : null}
      {open && (
        <div className="mt-1 mb-2 ml-[30px] space-y-2 animate-fade-in">
          {onOpenFile && FILE_TOOLS.has(part.name) && str(part.args?.path) && part.status !== 'denied' && (
            <button className="flex items-center gap-1.5 text-[12.5px] text-brand hover:underline" onClick={() => onOpenFile(str(part.args?.path))}>
              <FileCode className="size-3.5" /> Open {str(part.args?.path)} in the editor
            </button>
          )}
          {part.name === 'web_fetch' && str(part.args?.url) && (
            <button className="flex items-center gap-1.5 text-[12.5px] text-brand hover:underline" onClick={() => void invoke('system:openExternal', str(part.args?.url))}>
              <Globe className="size-3.5" /> {str(part.args?.url)}
            </button>
          )}
          {part.category === 'computer' && part.resultImages?.length ? <ScreenShot id={part.resultImages[part.resultImages.length - 1]} /> : null}
          <CallDetails part={part} />
          {part.feedback && part.name !== 'ask_user' && <div className="text-[12.5px] text-muted-foreground">Your note: “{part.feedback}”</div>}
          <ResultBlock part={part} messageId={messageId} />
        </div>
      )}
    </div>
  );
}

/** `ask_user`: the model's question, one-click options and a box for the user's own answer. */
function QuestionCard({ part, messageId }: { part: ToolPart; messageId: string }) {
  const approval = part.approval!;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const multiple = !!approval.multiple;
  const [picked, setPicked] = useState<string[]>([]);
  // With several allowed, the picked options and anything typed go back together.
  const combined = (multiple ? [...picked, text.trim()] : [text.trim()]).filter(Boolean).join('; ');
  const toggle = (option: string) => setPicked((p) => (p.includes(option) ? p.filter((o) => o !== option) : [...p, option]));
  const send = async (action: ApprovalAction, feedback?: string) => {
    setBusy(true);
    try {
      await invoke('tasks:approve', messageId, part.id, { action, feedback });
    } catch (err) {
      toast.error(errorText(err));
      setBusy(false);
    }
  };
  return (
    <div data-testid="question-card" className="my-2 overflow-hidden rounded-xl border border-brand/45 bg-card font-sans shadow-[0_2px_16px_rgba(0,0,0,0.12)] animate-fade-in">
      <div className="flex items-start gap-2.5 px-4 pt-3 pb-1">
        <HandHelping className="mt-0.5 size-4 shrink-0 text-brand" />
        <span className="selectable text-[14px] leading-snug font-medium whitespace-pre-wrap text-foreground">{approval.title}</span>
      </div>
      <div className="space-y-2 px-4 py-3">
        {approval.options && approval.options.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {approval.options.map((option) => (
              <Button
                key={option}
                size="sm"
                variant={multiple && picked.includes(option) ? 'primary' : 'outline'}
                aria-pressed={multiple ? picked.includes(option) : undefined}
                disabled={busy}
                onClick={() => (multiple ? toggle(option) : void send('allow', option))}
              >
                {option}
              </Button>
            ))}
          </div>
        )}
        {multiple && <div className="text-[12px] text-muted-foreground">Pick as many as you like, then press Send.</div>}
        <div className="flex items-end gap-2">
          <Textarea
            rows={1}
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && combined) {
                e.preventDefault();
                void send('allow', combined);
              }
            }}
            placeholder={approval.options?.length ? (multiple ? 'Add something of your own (optional)…' : 'Or write your own answer…') : 'Write your answer…'}
            className="min-h-0 flex-1 text-[13px]"
          />
          <Button size="sm" variant="primary" disabled={busy || !combined} onClick={() => void send('allow', combined)}>
            {multiple ? 'Send' : 'Answer'}
          </Button>
        </div>
      </div>
      <div className="flex items-center border-t border-divider px-4 py-2">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void send('deny')} className="ml-auto">
          Skip
        </Button>
      </div>
    </div>
  );
}

export function ApprovalCard({ part, messageId }: { part: ToolPart; messageId: string }) {
  return part.approval?.kind === 'question' ? <QuestionCard part={part} messageId={messageId} /> : <PermissionCard part={part} messageId={messageId} />;
}

function PermissionCard({ part, messageId }: { part: ToolPart; messageId: string }) {
  const approval = part.approval!;
  const [denying, setDenying] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const decide = async (action: ApprovalAction, feedback?: string) => {
    setBusy(true);
    try {
      await invoke('tasks:approve', messageId, part.id, { action, feedback });
    } catch (err) {
      toast.error(errorText(err));
      setBusy(false);
    }
  };
  const allowAllLabel =
    approval.kind === 'command'
      ? 'Always allow commands'
      : approval.kind === 'web' || approval.kind === 'browser'
        ? `Always allow ${approval.url ? hostOf(approval.url) : 'this site'}`
        : approval.kind === 'connector'
          ? `Always allow ${approval.tool ?? 'this tool'}`
          : approval.kind === 'computer'
            ? 'Allow until done'
            : approval.kind === 'expert'
              ? 'Allow for this task'
              : 'Allow all edits';
  const heading =
    approval.kind === 'browser' || approval.kind === 'action' || approval.kind === 'computer' || approval.kind === 'expert'
      ? approval.title
      : approval.kind === 'command'
      ? 'Cellar wants to run a command'
      : approval.kind === 'web'
        ? 'Cellar wants to open a page it was not given'
        : approval.kind === 'connector'
          ? `Cellar wants to use ${approval.tool ?? 'a tool'} from ${approval.connector ?? 'a connector'}`
          : approval.kind === 'edit'
          ? `Cellar wants to edit ${approval.path}`
          : approval.exists
            ? `Cellar wants to replace ${approval.path}`
            : `Cellar wants to create ${approval.path}`;
  return (
    <div data-testid="approval-card" className="my-2 overflow-hidden rounded-xl border border-brand/45 bg-card font-sans shadow-[0_2px_16px_rgba(0,0,0,0.12)] animate-fade-in">
      <div className="flex items-center gap-2.5 border-b border-divider px-4 py-2.5">
        {approval.kind === 'command' ? (
          <SquareTerminal className="size-4 text-brand" />
        ) : approval.kind === 'connector' ? (
          <Plug className="size-4 text-brand" />
        ) : approval.kind === 'browser' ? (
          <AppWindow className="size-4 text-brand" />
        ) : approval.kind === 'computer' ? (
          <MousePointerClick className="size-4 text-brand" />
        ) : (
          <ShieldAlert className="size-4 text-brand" />
        )}
        <span className="text-[14px] font-medium text-foreground">{heading}</span>
      </div>
      <div className="space-y-2 px-4 py-3">
        {approval.kind === 'command' && approval.path && <div className="text-[12px] text-muted-foreground">In {approval.path}</div>}
        {(approval.kind === 'web' || approval.kind === 'browser') && approval.url && <div className="font-mono text-[12.5px] break-all text-fg-2">{approval.url}</div>}
        {approval.kind === 'expert' && <div className="text-[12px] text-muted-foreground">This exact text leaves your computer and goes to that model&apos;s server.</div>}
        {approval.diff ? <DiffView before={approval.diff.oldText} after={approval.diff.newText} /> : approval.preview ? <CodeBlock maxLines={24}>{approval.preview}</CodeBlock> : null}
        {denying && (
          <Textarea autoFocus rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional: tell Cellar what to do instead" className="text-[13px]" />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-divider px-4 py-2.5">
        {denying ? (
          <>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void decide('deny', note)}>
              Deny
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDenying(false)}>
              Back
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" variant="primary" data-testid="approve" disabled={busy} onClick={() => void decide('allow')}>
              Allow
            </Button>
            {/* "Always allow" only means something for the categories the runner can remember. */}
            {approval.kind !== 'action' && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide('allow-all')}>
                {allowAllLabel}
              </Button>
            )}
            <Button size="sm" variant="ghost" data-testid="deny" disabled={busy} onClick={() => setDenying(true)} className="ml-auto">
              Deny…
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
