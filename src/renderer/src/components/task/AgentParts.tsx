import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Brain, ChevronRight, Layers } from 'lucide-react';
import type { AgentPart, MemoryPart, ToolPart } from '@shared/types/agent';
import { useUi } from '@/stores/ui';
import { Markdown, useSmoothStreaming } from '@/components/chat/Markdown';
import { ThinkingBlock } from '@/components/chat/ThinkingBlock';
import { formatTokens } from '@shared/context-usage';
import { cn } from '@/lib/utils';
import { ApprovalCard, ToolStep } from './ToolStep';

type Block = { kind: 'tools'; key: string; parts: ToolPart[] } | { kind: 'part'; key: string; part: AgentPart };

function toBlocks(parts: AgentPart[]): Block[] {
  const blocks: Block[] = [];
  parts.forEach((part, i) => {
    if (part.type === 'tool' && part.status !== 'awaiting-approval') {
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'tools') last.parts.push(part);
      else blocks.push({ kind: 'tools', key: part.id, parts: [part] });
    } else {
      blocks.push({ kind: 'part', key: part.type === 'tool' ? part.id : `${part.type}-${i}`, part });
    }
  });
  return blocks;
}

/** "132K → 9K tokens, 123K saved", when the compaction recorded its sizes. */
function savedText(before?: number, after?: number): string | null {
  if (before === undefined || after === undefined || before <= after) return null;
  return `${formatTokens(before)} → ${formatTokens(after)} tokens, ${formatTokens(before - after)} saved`;
}

function CompactionNote({ summary, wholeTurn, tokensBefore, tokensAfter }: { summary: string; wholeTurn?: boolean; tokensBefore?: number; tokensAfter?: number }) {
  const [open, setOpen] = useState(false);
  const saved = savedText(tokensBefore, tokensAfter);
  return (
    <div className="my-3 font-sans">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 text-[12.5px] text-muted-foreground hover:text-foreground">
        <span className="h-px flex-1 bg-divider" />
        <Layers className="size-3.5" />{' '}
        {wholeTurn ? 'Conversation compacted' : 'Earlier steps compacted'}
        {saved ? ` · ${saved}` : wholeTurn ? '; the model continues from here' : ' to free up context'}
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        <span className="h-px flex-1 bg-divider" />
      </button>
      {open && <div className="selectable mt-2 rounded-lg border border-divider bg-card px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap text-fg-2">{summary}</div>}
    </div>
  );
}

const MEMORY_VERB: Record<MemoryPart['action'], string> = { created: 'created a new memory', updated: 'updated a memory', deleted: 'deleted a memory' };

/** "Model created a new memory · View": the model (or the background memory pass) changed saved memory. */
export function MemoryNote({ part }: { part: MemoryPart }) {
  const navigate = useNavigate();
  const setMemoryFocus = useUi((s) => s.setMemoryFocus);
  // The background pass ("Generate memory from chats", /update-memory) reads the whole chat after the reply.
  const text = `Model ${MEMORY_VERB[part.action]}${part.automatic ? ' based on this chat' : ''}`;
  const view = () => {
    setMemoryFocus(part.action === 'deleted' ? null : part.memoryId);
    void navigate({ to: '/customize/$section', params: { section: 'memory' } });
  };
  return (
    <div className="my-3 flex items-center gap-2 font-sans text-[12.5px] text-muted-foreground" data-testid="memory-note" data-action={part.action}>
      <span className="h-px flex-1 bg-divider" />
      <Brain className="size-3.5 shrink-0" />
      <span className="max-w-[70%] truncate" title={part.label}>
        {text}
        {part.label ? <span className="text-fg-2">: {part.label}</span> : null}
      </span>
      <button onClick={view} className="shrink-0 rounded px-1 font-medium text-foreground underline-offset-2 hover:underline">
        View
      </button>
      <span className="h-px flex-1 bg-divider" />
    </div>
  );
}

/** Text, thinking, grouped tool steps, approvals, compaction notes and memory notices of an agent turn, in order. */
export function AgentParts({
  parts,
  messageId,
  conversationId,
  streaming,
  verbose = false,
  last,
}: {
  parts: AgentPart[];
  messageId: string;
  conversationId: string;
  streaming: boolean;
  verbose?: boolean;
  /** The part that is still streaming (defaults to the final part). */
  last?: AgentPart;
}) {
  const tail = last ?? parts[parts.length - 1];
  const smooth = useSmoothStreaming();
  return (
    <>
      {toBlocks(parts).map((block) => {
        if (block.kind === 'tools') {
          return (
            <div key={block.key} className="my-2 ml-[9px] border-l border-divider pl-3">
              {block.parts.map((p) => (
                <ToolStep key={`${p.id}:${verbose}`} part={p} messageId={messageId} defaultOpen={verbose || (p.status === 'running' && p.name === 'run_command')} />
              ))}
            </div>
          );
        }
        const part = block.part;
        switch (part.type) {
          case 'text':
            return <Markdown key={block.key} content={part.text} streaming={streaming && part === tail} smooth={smooth} conversationId={conversationId} className="my-2" />;
          case 'reasoning':
            return <ThinkingBlock key={`${block.key}:${verbose}`} reasoning={part.text} active={streaming && part === tail} durationMs={part.durationMs} defaultOpen={verbose} />;
          case 'tool':
            return <ApprovalCard key={block.key} part={part} messageId={messageId} />;
          case 'compaction':
            return <CompactionNote key={block.key} summary={part.summary} wholeTurn={part.wholeTurn} tokensBefore={part.tokensBefore} tokensAfter={part.tokensAfter} />;
          case 'memory':
            return <MemoryNote key={block.key} part={part} />;
        }
      })}
    </>
  );
}
