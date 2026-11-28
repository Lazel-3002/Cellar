import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, ExternalLink, FolderOpen, Pin, PinOff, Plus, RefreshCw, Search, Trash, X } from 'lucide-react';
import { toast } from 'sonner';
import type { ComputerTestResult } from '@shared/types/computer';
import type { KvCacheSummary } from '@shared/types/kvcache';
import type { ProviderConfig, ProviderStatus } from '@shared/types/providers';
import type { AppSettings, AppSettingsPatch } from '@shared/types/settings';
import type { UsageRange, UsageStats } from '@shared/types/stats';
import type { RuntimeInstallProgress, RuntimeVariant } from '@shared/types/system';
import type { VoiceCleanup, VoiceProgress, WhisperVariant } from '@shared/types/voice';
import { parseDictionary } from '@shared/voice-anywhere';
import { Usage } from '@/components/shell/UsagePanel';
import { CellarMark } from '@/components/brand/Logo';
import { ProviderStatusDot } from '@/components/models/bits';
import { Button } from '@/components/ui/button';
import { Field, Input, NumberInput, Segmented, Select, Slider, Switch, Textarea } from '@/components/ui/form';
import { Markdown, SMOOTH_DEFAULTS, type SmoothStreaming } from '@/components/chat/Markdown';
import { Badge, Kbd, Progress, Spinner, Tip } from '@/components/ui/misc';
import { useDictation } from '@/lib/dictation';
import { invoke, onEvent } from '@/lib/ipc';
import {
  keys,
  useApiServerStatus,
  useAppInfo,
  useBackground,
  useCheckForUpdates,
  useHardware,
  useInstallUpdate,
  useModels,
  useProviderConfigs,
  useProviders,
  useRuntimes,
  useSettings,
  useTts,
  useUpdateSettings,
  useUpdateState,
  useUsageStats,
  useVoice,
  useVoiceAnywhere,
  useVoiceHistory,
} from '@/lib/queries';
import { useSpeechVoices } from '@/lib/tts';
import { SETTINGS_INDEX } from '@shared/settings-index';
import { prepare, searchSettings, type SettingsHit, type SettingsIndexEntry } from '@shared/settings-search';
import { cn, formatBytes, formatCompact, parseLocalDate, relativeTime } from '@/lib/utils';

const SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'usage', label: 'Usage' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'cowork', label: 'Cowork' },
  { id: 'code', label: 'Code' },
  { id: 'voice', label: 'Voice' },
  { id: 'models', label: 'Models' },
  { id: 'engines', label: 'Engines & runtimes' },
  { id: 'connections', label: 'Connections' },
  { id: 'hardware', label: 'Hardware' },
  { id: 'data', label: 'Data & privacy' },
  { id: 'shortcuts', label: 'Shortcuts' },
  { id: 'about', label: 'About' },
] as const;

function Card({ title, description, children, actions }: { title?: string; description?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section data-card={title} className="mb-5 rounded-xl border border-divider bg-card px-5 py-2">
      {title && (
        <div className="flex items-center justify-between gap-4 border-b border-divider py-3">
          <div>
            <h2 className="text-[14px] font-medium">{title}</h2>
            {description && <p className="mt-0.5 text-[12.5px] text-muted-foreground">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      <div className="divide-y divide-divider">{children}</div>
    </section>
  );
}

/** One-click looks for Smooth streaming; picking one fills every slider below. */
const SMOOTH_PRESETS: { name: string; hint: string; v: SmoothStreaming }[] = [
  { name: 'Smooth', hint: 'Soft fade, keeps up with the model', v: SMOOTH_DEFAULTS },
  { name: 'Subtle', hint: 'Barely there, almost instant', v: { fadeMs: 350, staggerMs: 15, blurPx: 2, risePx: 1, unit: 'word', pace: 0, startColor: '#737373' } },
  { name: 'Ember', hint: 'Words glow orange, then cool down', v: { fadeMs: 1000, staggerMs: 40, blurPx: 3, risePx: 2, unit: 'word', pace: 0, startColor: '#e8763a' } },
  { name: 'Dreamy', hint: 'Slow violet haze, gently paced', v: { fadeMs: 1500, staggerMs: 60, blurPx: 12, risePx: 8, unit: 'word', pace: 18, startColor: '#8b7fd1' } },
  { name: 'Cinematic', hint: 'Out of the dark, like film credits', v: { fadeMs: 1200, staggerMs: 90, blurPx: 16, risePx: 12, unit: 'word', pace: 12, startColor: '#2a2a2e' } },
  { name: 'Matrix', hint: 'Green letters lock into place', v: { fadeMs: 600, staggerMs: 20, blurPx: 1, risePx: 0, unit: 'char', pace: 0, startColor: '#22c55e' } },
  { name: 'Typewriter', hint: 'Crisp letter by letter, no blur', v: { fadeMs: 150, staggerMs: 25, blurPx: 0, risePx: 0, unit: 'char', pace: 25, startColor: '#a3a3a3' } },
];

const sameSmooth = (a: SmoothStreaming, b: SmoothStreaming) => (Object.keys(a) as (keyof SmoothStreaming)[]).every((k) => String(a[k]).toLowerCase() === String(b[k]).toLowerCase());

const SMOOTH_PREVIEW ='New words drift in faint and soft, then settle into place — no more instant pop-in. Drag the sliders and watch this line replay with the new feel.';

/** Sliders for how streamed text fades in, with a live preview that replays on every change. */
function SmoothStreamingControls({ s }: { s: AppSettings }) {
  const update = useUpdateSettings();
  const [v, setV] = useState<SmoothStreaming>({ fadeMs: s.smoothFadeMs, staggerMs: s.smoothStaggerMs, blurPx: s.smoothBlurPx, risePx: s.smoothRisePx, unit: s.smoothUnit, pace: s.smoothPace, startColor: s.smoothFadeStartColor ?? '#737373' });
  const [shown, setShown] = useState(0);
  const [run, setRun] = useState(0);

  // Save a moment after the last drag instead of on every pixel.
  useEffect(() => {
    const t = setTimeout(() => update.mutate({ smoothFadeMs: v.fadeMs, smoothStaggerMs: v.staggerMs, smoothBlurPx: v.blurPx, smoothRisePx: v.risePx, smoothUnit: v.unit, smoothPace: v.pace, smoothFadeStartColor: v.startColor }), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v]);

  // Replay the preview like a model streaming a few characters at a time.
  useEffect(() => {
    setShown(0);
    const start = setTimeout(() => {
      const t = setInterval(() => setShown((n) => (n >= SMOOTH_PREVIEW.length ? (clearInterval(t), n) : n + 3)), 30);
      timer = t;
    }, 250);
    let timer: ReturnType<typeof setInterval> | undefined;
    return () => {
      clearTimeout(start);
      if (timer) clearInterval(timer);
    };
  }, [v, run]);

  const row = (label: string, value: number, min: number, max: number, step: number, unit: string, key: keyof SmoothStreaming) => (
    <div className="flex items-center gap-3">
      <span className="w-28 shrink-0 text-[13px] text-muted-foreground">{label}</span>
      <Slider value={value} min={min} max={max} step={step} onChange={(n) => setV((o) => ({ ...o, [key]: n }))} />
      <span className="w-14 shrink-0 text-right text-[12px] tabular-nums text-muted-foreground">
        {value}
        {unit}
      </span>
    </div>
  );

  return (
    <div className="space-y-3 rounded-lg border border-border/60 bg-muted/30 p-4" data-testid="smooth-streaming-controls">
      <div className="flex items-start gap-3">
        <span className="w-28 shrink-0 pt-1 text-[13px] text-muted-foreground">Presets</span>
        <div className="flex flex-wrap gap-1.5">
          {SMOOTH_PRESETS.map((p) => {
            const active = sameSmooth(p.v, v);
            return (
              <Tip key={p.name} label={p.hint}>
                <button
                  type="button"
                  onClick={() => setV(p.v)}
                  className={cn(
                    'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12.5px] transition-colors',
                    active ? 'border-brand/60 bg-brand/15 text-foreground' : 'border-border/60 text-muted-foreground hover:border-border hover:text-foreground',
                  )}
                >
                  <span className="size-2 rounded-full" style={{ background: p.v.startColor }} />
                  {p.name}
                </button>
              </Tip>
            );
          })}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <span className="w-28 shrink-0 text-[13px] text-muted-foreground">Pace</span>
        <Slider value={v.pace} min={0} max={60} step={1} onChange={(n) => setV((o) => ({ ...o, pace: n }))} />
        <span className="w-14 shrink-0 text-right text-[12px] tabular-nums text-muted-foreground">{v.pace ? `${v.pace} w/s` : 'Model'}</span>
      </div>
      {row('Fade in', v.fadeMs, 100, 2500, 50, 'ms', 'fadeMs')}
      {row('Blur', v.blurPx, 0, 24, 1, 'px', 'blurPx')}
      {row('Rise', v.risePx, 0, 20, 1, 'px', 'risePx')}
      <div className="flex items-center gap-3">
        <span className="w-28 shrink-0 text-[13px] text-muted-foreground">Start color</span>
        <input type="color" value={v.startColor} onChange={(e) => setV((o) => ({ ...o, startColor: e.target.value }))} className="size-7 rounded border border-border/60 bg-transparent p-0.5 cursor-pointer" />
        <span className="w-20 shrink-0 text-[12px] tabular-nums text-muted-foreground">{v.startColor}</span>
      </div>
      <div className="flex items-center gap-3">
        <span className="w-28 shrink-0 text-[13px] text-muted-foreground">Reveal by</span>
        <Segmented size="sm" value={v.unit} onChange={(unit) => setV((o) => ({ ...o, unit }))} options={[{ value: 'word', label: 'Word' }, { value: 'char', label: 'Letter' }]} />
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => setV(SMOOTH_DEFAULTS)}>
            Reset
          </Button>
          <Button size="sm" variant="outline" onClick={() => setRun((n) => n + 1)}>
            <RefreshCw className="size-3.5" /> Replay
          </Button>
        </div>
      </div>
      <div className="min-h-[4.5rem] rounded-md bg-background px-4 py-3" key={run + JSON.stringify(v)}>
        <Markdown content={SMOOTH_PREVIEW.slice(0, shown)} streaming={shown < SMOOTH_PREVIEW.length} smooth={v} />
      </div>
    </div>
  );
}

function General() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const [name, setName] = useState(s?.userName ?? '');
  const [prefs, setPrefs] = useState(s?.personalPreferences ?? '');
  useEffect(() => {
    setName(s?.userName ?? '');
    setPrefs(s?.personalPreferences ?? '');
  }, [s?.userName, s?.personalPreferences]);
  if (!s) return null;
  return (
    <>
      <Card title="Profile">
        <Field label="What should Cellar call you?">
          <Input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name !== s.userName && update.mutate({ userName: name })} className="w-64" />
        </Field>
        <Field stacked label="Personal preferences" description="Shared with every model in every chat — how you like answers, your background, languages you speak.">
          <Textarea rows={5} value={prefs} onChange={(e) => setPrefs(e.target.value)} placeholder="e.g. I'm a game developer on Windows. Keep answers short and show code first." />
          <div className="mt-2 flex justify-end">
            <Button size="sm" variant="primary" disabled={prefs === s.personalPreferences} onClick={() => update.mutate({ personalPreferences: prefs }, { onSuccess: () => toast.success('Preferences saved') })}>
              Save preferences
            </Button>
          </div>
        </Field>
      </Card>
      <Card title="Chat">
        <Field label="Send with Enter" description="When off, use Ctrl+Enter to send and Enter for new lines.">
          <Switch checked={s.sendWithEnter} onCheckedChange={(v) => update.mutate({ sendWithEnter: v })} />
        </Field>
        <Field label="Name chats automatically" description="Ask the model for a short title after the first reply.">
          <Switch checked={s.autoTitle} onCheckedChange={(v) => update.mutate({ autoTitle: v })} />
        </Field>
        <Field label="Follow-up suggestions" description="After a reply, ask the model for up to three questions you might ask next, shown under it. Costs one short extra generation.">
          <Switch checked={s.followUps} onCheckedChange={(v) => update.mutate({ followUps: v })} />
        </Field>
        <Field label="Show generation stats" description="Tokens per second, token counts and time to first token under each reply.">
          <Switch checked={s.showGenerationStats} onCheckedChange={(v) => update.mutate({ showGenerationStats: v })} />
        </Field>
        <Field label="Smooth streaming" description="New words fade in softly as the reply streams, instead of popping onto the page.">
          <Switch checked={s.smoothStreaming} onCheckedChange={(v) => update.mutate({ smoothStreaming: v })} />
        </Field>
        {s.smoothStreaming && <SmoothStreamingControls s={s} />}
      </Card>
      <Card title="Capabilities" description="What models are told they may do in chat, and how it's shown.">
        <Field label="Artifacts" description="Ask models to put web pages, SVGs, React components, diagrams and long documents in a side panel. Skipped automatically for models under 3B parameters.">
          <Switch checked={s.artifacts} onCheckedChange={(v) => update.mutate({ artifacts: v })} />
        </Field>
        <Field label="Web search in chats" description="Models with native tool calling can search the web and read pages while they answer. Search queries go to the provider set in Cowork settings.">
          <Switch checked={s.chatWebSearch} onCheckedChange={(v) => update.mutate({ chatWebSearch: v })} />
        </Field>
        <Field label="Run commands in chats" description="Let ordinary chats run terminal/PowerShell commands with run_command, sandboxed to their own folder (~/.cellar/chat). Cowork and Code already have this; off by default here since a chat is easy to open by accident.">
          <Switch checked={s.chatCommands} onCheckedChange={(v) => update.mutate({ chatCommands: v })} />
        </Field>
        <Field label="Inline visualizations" description="Let models draw charts, diagrams and small interactive widgets straight into the conversation, themed to match it. Charts and diagrams are drawn by Cellar; anything interactive runs sandboxed. Skipped automatically for models under 3B parameters.">
          <Switch checked={s.inlineVisualizations} onCheckedChange={(v) => update.mutate({ inlineVisualizations: v })} />
        </Field>
        <Field label="Inline images" description="Let models search for and insert a relevant photo inline (up to 2 per reply) when a picture genuinely helps. Uses DuckDuckGo image search — no API key needed.">
          <Switch checked={s.inlineImages} onCheckedChange={(v) => update.mutate({ inlineImages: v })} />
        </Field>
        <Field
          label="Built-in browser"
          description="Let models open, read, click and fill pages in Cellar's own Chromium panel, which shares the app's session so sites you are signed in to stay signed in. Opening a new site asks you first. You can open the panel yourself from the tools menu whether or not this is on."
        >
          <Switch checked={s.browserEnabled} onCheckedChange={(v) => update.mutate({ browserEnabled: v })} />
        </Field>
        {s.browserEnabled && (
          <Field label="Built-in-browser steps" description="Browser tool calls per task turn before Cellar pauses the agent — a separate, usually lower cap than the overall step limit in Cowork settings.">
            <NumberInput value={s.browserMaxSteps} min={5} max={200} onChange={(v) => v && update.mutate({ browserMaxSteps: v })} />
          </Field>
        )}
        <Field
          label="Action approval"
          description={
            s.approvalMode === 'auto'
              ? 'Any tool call that would normally ask first (opening a page, editing a file, running a command, calling a connector, …) instead gets reviewed by a quick, separate model call with no memory of the rest of the task, which allows or denies it on its own. Questions for you and risky computer steps (sending, paying, deleting, closing a window) still ask you.'
              : s.approvalMode === 'bypass'
                ? 'Every tool call that would normally ask first runs without asking. Only turn this on for tasks you trust.'
                : 'You approve every tool call that would normally ask first, as usual.'
          }
        >
          <Segmented
            value={s.approvalMode}
            onChange={(approvalMode) => update.mutate({ approvalMode })}
            options={[
              { value: 'manual', label: 'Manual' },
              { value: 'auto', label: 'Auto' },
              { value: 'bypass', label: 'Bypass' },
            ]}
          />
        </Field>
        <Field
          label="Pause on repeated tool calls"
          description="Stop a run when the model calls the exact same tool with the exact same arguments 4 times in a row (for example, taking the same screenshot repeatedly). It already gets a warning on the 2nd and 3rd try. Turn this off to let it keep retrying unattended — useful for a model that's slow to notice a page hasn't changed, at the cost of it being able to loop until you stop it yourself."
        >
          <Switch checked={s.pauseOnRepeatedCalls} onCheckedChange={(v) => update.mutate({ pauseOnRepeatedCalls: v })} />
        </Field>
        <Field
          label="Delegate to other modules"
          description="Give chats a use_module(module, task) tool so they can hand work to Code, Math, Design, Cowork or Voice instead of redoing it. Work that needs a model runs in its own conversation you can watch, and anything that changes files asks you first."
        >
          <Switch checked={s.moduleCalls} onCheckedChange={(v) => update.mutate({ moduleCalls: v })} />
        </Field>
        {s.moduleCalls && (
          <Field label="Module calls per minute" description="Per module. Keeps a model that decides to poll from starting work faster than you can read it.">
            <NumberInput value={s.moduleCallsPerMinute} min={1} max={60} onChange={(v) => v && update.mutate({ moduleCallsPerMinute: v })} />
          </Field>
        )}
        <Field
          label="Reminders models set themselves"
          description="Let a model come back to a chat later with create_reminder — to check on something that takes a while, or to remind you. A reminder fires even if the chat is closed or Cellar is quit, waits until the chat is idle, and disappears once delivered. Waiting ones are listed under Scheduled, where you can cancel them. Anything that runs work asks you first."
        >
          <Switch checked={s.selfScheduling} onCheckedChange={(v) => update.mutate({ selfScheduling: v })} />
        </Field>
      </Card>
      <ExpertCard />
      <ComputerUseCard />
      <DesktopCard />
    </>
  );
}

/** Ask a bigger model: off by default. The user picks the model, and whether each call shows what it sends first. */
function ExpertCard() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const { data: models = [] } = useModels();
  if (!s) return null;
  const chatModels = models.filter((m) => !m.capabilities.embedding);
  const value = s.expertModel ? `${s.expertModel.providerId}::${s.expertModel.modelId}` : 'none';
  const known = chatModels.some((m) => `${m.ref.providerId}::${m.ref.modelId}` === value);
  const options = [
    { value: 'none', label: 'Choose a model…' },
    ...chatModels.map((m) => ({ value: `${m.ref.providerId}::${m.ref.modelId}`, label: `${m.displayName} · ${m.providerName}` })),
    ...(!known && s.expertModel ? [{ value, label: `${s.expertModel.modelId} (not available right now)` }] : []),
  ];
  return (
    <Card
      title="Ask a bigger model"
      description="When a local model is stuck, for example on a bug it cannot find, it can ask a stronger model for help and use the answer. Off by default, because what it asks leaves your computer."
    >
      <Field
        label="Let models ask a bigger model for help"
        description="Gives models an ask_expert tool. The question and the code the model pastes into it are sent to the model you choose below, and the answer comes back into the conversation, where you can read both. Never available in incognito chats."
      >
        <Switch checked={s.expertEnabled} onCheckedChange={(v) => update.mutate({ expertEnabled: v })} />
      </Field>
      {s.expertEnabled && (
        <>
          <Field
            label="Expert model"
            description="Any model from any connection. For a cloud model, add an OpenAI-compatible server (for example OpenAI or OpenRouter) with your API key under Connections, then pick its model here."
          >
            <Select
              value={value}
              onChange={(next) => {
                if (next === 'none') return update.mutate({ expertModel: null });
                const [providerId, ...rest] = next.split('::');
                update.mutate({ expertModel: { providerId, modelId: rest.join('::') } });
              }}
              options={options}
              className="w-72"
            />
          </Field>
          <Field
            label="Ask me before each call"
            description="Shows exactly what would be sent and waits for a yes. You can allow the rest of a task from that card. Turn this off only if you trust the model to decide what leaves your computer."
          >
            <Switch checked={s.expertAskEachTime} onCheckedChange={(v) => update.mutate({ expertAskEachTime: v })} />
          </Field>
          <Field label="Most calls per task" description="Keeps a model that keeps asking from running up a bill. Each call can cost money on a cloud model.">
            <NumberInput value={s.expertMaxCalls} min={1} max={20} onChange={(v) => v && update.mutate({ expertMaxCalls: v })} />
          </Field>
        </>
      )}
    </Card>
  );
}

/** Computer use: who picks each click, and the decision model that can do it. */
function DecisionFields() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const { data: found = [] } = useQuery({ queryKey: ['computer', 'decisionModels'], queryFn: () => invoke('computer:decisionModels') });
  if (!s) return null;
  const mode = s.computerDecisionMode;
  const chosen = found.some((m) => m.id === s.computerDecisionModel);
  return (
    <>
      <Field
        stacked
        label="Who picks each click (experimental)"
        description="A decision model is a small model that only picks from the controls on screen, which takes much less work than a chat model writing a reply. Chat model: as before. Both: the chat model plans and types, and hands plain clicking to the decision model. Decision model only: no chat model; every message where computer use is on is treated as a computer task, it types only text you put in quotes, and it cannot plan. The decision model stops before a click that looks like it sends, pays or deletes."
      >
        <Segmented
          value={mode}
          onChange={(computerDecisionMode) => update.mutate({ computerDecisionMode })}
          options={[
            { value: 'llm', label: 'Chat model' },
            { value: 'hybrid', label: 'Both' },
            { value: 'decision', label: 'Decision model only' },
          ]}
        />
      </Field>
      {mode !== 'llm' && (
        <>
          <Field
            label="Decision model"
            description={
              found.length
                ? chosen
                  ? 'Needs llama.cpp b11429 or newer.'
                  : 'Choose one. Until then the chat model does everything.'
                : 'None in your library yet. Download one in Discover (for example ggml-org/Kev-4B-GGUF). Until then the chat model does everything.'
            }
          >
            <Select
              value={chosen ? s.computerDecisionModel! : 'none'}
              onChange={(v) => update.mutate({ computerDecisionModel: v === 'none' ? null : v })}
              options={[{ value: 'none', label: 'None' }, ...found.map((m) => ({ value: m.id, label: `${m.name}${m.quant ? ` · ${m.quant}` : ''}` }))]}
              className="w-72"
            />
          </Field>
          <Field label="Run it on the graphics card" description="Fast, but it takes video memory next to the chat model. Off runs it on the processor, which is much slower.">
            <Switch checked={s.computerDecisionGpu} onCheckedChange={(v) => update.mutate({ computerDecisionGpu: v })} />
          </Field>
          <Field label="How sure before it acts (%)" description="Below this it stops and leaves the step to the chat model, or to you. Raise it if it clicks wrong things, lower it if it keeps stopping.">
            <NumberInput value={s.computerDecisionConfidence} min={0} max={90} onChange={(v) => v != null && update.mutate({ computerDecisionConfidence: v })} />
          </Field>
        </>
      )}
    </>
  );
}

/** Computer use: the switch, how it looks and asks, and a look at the screen the way the model gets it. */
function ComputerUseCard() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const [blocked, setBlocked] = useState('');
  const [test, setTest] = useState<ComputerTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [showText, setShowText] = useState(false);
  const { data: displays = [] } = useQuery({ queryKey: ['computer', 'displays'], queryFn: () => invoke('computer:displays'), enabled: !!s?.computerUse, staleTime: 60_000 });
  useEffect(() => setBlocked((s?.computerBlockedApps ?? []).join(', ')), [s?.computerBlockedApps]);
  if (!s) return null;
  const tryIt = async () => {
    setTesting(true);
    try {
      setTest(await invoke('computer:test'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };
  return (
    <Card
      title="Computer use"
      description="Let models see your screen and use the mouse and keyboard to do things in your apps. Works best with a vision model that calls tools, such as Qwen 3.5 or Gemma 4."
      actions={<Switch checked={s.computerUse} onCheckedChange={(v) => update.mutate({ computerUse: v })} />}
    >
      {s.computerUse ? (
        <>
          <div className="py-3 text-[12.5px] leading-relaxed text-muted-foreground">
            The first step of each task asks you once. After that, anything that sends, buys, deletes, publishes or confirms still asks every time, and Cellar never types into password fields: it hands you the mouse for sign-ins. While it works, a bar at the top of the screen shows what it is doing. Move the mouse to pause it; press Stop there or <Kbd>Ctrl+Alt+Esc</Kbd> to end it.
          </div>
          <Field label="What the model gets" description="Screenshot and controls sends the picture with a numbered list of buttons, fields and links, plus text found on screen. Screenshot only sends a clean picture for the model to read itself: much less context, but small models may misread tiny text or miss clicks. Models without vision always get the list.">
            <Segmented
              value={s.computerScreenMode}
              onChange={(computerScreenMode) => update.mutate({ computerScreenMode })}
              options={[
                { value: 'controls', label: 'Screenshot and controls' },
                { value: 'image', label: 'Screenshot only' },
              ]}
            />
          </Field>
          {s.computerScreenMode === 'controls' && (
            <Field label="Number the controls on screenshots" description="Cellar finds buttons, fields and links with Windows UI Automation and draws a numbered box on each, so the model can say “click 12” instead of guessing coordinates. Small models depend on this.">
              <Switch checked={s.computerMarks} onCheckedChange={(v) => update.mutate({ computerMarks: v })} />
            </Field>
          )}
          <Field label="Screenshot size" description="The longest side of the screenshot the model sees. Larger reads small text better and uses more of the context window (about 900 tokens at 1280).">
            <Segmented
              value={String(s.computerScreenshotWidth)}
              onChange={(v) => update.mutate({ computerScreenshotWidth: Number(v) })}
              options={[
                { value: '1024', label: '1024' },
                { value: '1280', label: '1280' },
                { value: '1600', label: '1600' },
              ]}
            />
          </Field>
          <Field label="How the model points" description="When there is no numbered control to use. Qwen3-VL and the Qwen 3.5/3.6 models built on it point on a 0–1000 grid; most others point in the screenshot's pixels. Auto picks by model.">
            <Segmented
              value={s.computerCoordinates}
              onChange={(computerCoordinates) => update.mutate({ computerCoordinates })}
              options={[
                { value: 'auto', label: 'Auto' },
                { value: 'pixels', label: 'Pixels' },
                { value: 'normalized', label: '0–1000' },
              ]}
            />
          </Field>
          {displays.length > 1 && (
            <Field label="Screen" description="The display the model sees and works on.">
              <Select
                value={String(Math.min(s.computerDisplay, displays.length - 1))}
                onChange={(v) => update.mutate({ computerDisplay: Number(v) })}
                options={displays.map((d) => ({ value: String(d.index), label: `Display ${d.index + 1}${d.primary ? ' (main)' : ''} · ${d.bounds.w}×${d.bounds.h}` }))}
              />
            </Field>
          )}
          <Field label="Move Cellar out of the way" description="Minimize Cellar's window while the model works, and bring it back when the reply is done.">
            <Switch checked={s.computerHideWindow} onCheckedChange={(v) => update.mutate({ computerHideWindow: v })} />
          </Field>
          <Field label="Pause when I move the mouse" description="Taking the mouse pauses the model until you press Resume on the bar.">
            <Switch checked={s.computerPauseOnMouse} onCheckedChange={(v) => update.mutate({ computerPauseOnMouse: v })} />
          </Field>
          <Field label="Computer-use steps" description="Actions per turn before Cellar pauses the model and asks you to say “continue”.">
            <NumberInput value={s.computerMaxSteps} min={5} max={300} onChange={(v) => v && update.mutate({ computerMaxSteps: v })} />
          </Field>
          <DecisionFields />
          <Field stacked label="Apps Cellar never sees or touches" description="App or process names, or words from their window titles, separated by commas. Password managers are on the list to begin with.">
            <Input
              value={blocked}
              onChange={(e) => setBlocked(e.target.value)}
              onBlur={() => {
                const list = blocked.split(',').map((a) => a.trim()).filter(Boolean);
                if (list.join('\n') !== s.computerBlockedApps.join('\n')) update.mutate({ computerBlockedApps: list });
              }}
              placeholder="KeePass, 1Password, Bitwarden"
            />
          </Field>
          <Field stacked label="What the model sees" description="Takes one screenshot now, with the numbered controls, exactly as a vision model would get it. Nothing is clicked.">
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" disabled={testing} onClick={() => void tryIt()} data-testid="computer-test">
                  {testing ? <Spinner className="size-3.5" /> : null} Take a look
                </Button>
                {test && (
                  <span className="text-[12px] text-muted-foreground tabular-nums">
                    {test.imageWidth}×{test.imageHeight} · {test.elements} controls · {test.windows} windows · {test.ms} ms
                  </span>
                )}
              </div>
              {test?.imageDataUrl && <img src={test.imageDataUrl} alt="What the model sees" className="w-full rounded-lg border border-divider" />}
              {test && (
                <button className="self-start text-[12.5px] text-brand hover:underline" onClick={() => setShowText((v) => !v)}>
                  {showText ? 'Hide the description' : 'Show the description the model reads'}
                </button>
              )}
              {test && showText && <pre className="selectable max-h-72 overflow-auto rounded-lg border border-divider bg-code px-3 py-2 font-mono text-[11.5px] whitespace-pre-wrap text-fg-2">{test.text}</pre>}
            </div>
          </Field>
        </>
      ) : (
        <div className="py-3 text-[12.5px] leading-relaxed text-muted-foreground">Off. Turn it on here or with “Use the computer” in the composer's tools menu.</div>
      )}
    </Card>
  );
}

function DesktopCard() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const { data: background, refetch } = useBackground();
  const [shortcut, setShortcut] = useState(s?.quickEntryShortcut ?? '');
  useEffect(() => setShortcut(s?.quickEntryShortcut ?? ''), [s?.quickEntryShortcut]);
  if (!s) return null;
  return (
    <Card title="Desktop">
      <Field label="Keep running in the notification area" description="Closing the window keeps Cellar running so scheduled tasks still run. Quit from the icon in the notification area.">
        <Switch checked={s.runInBackground} onCheckedChange={(v) => update.mutate({ runInBackground: v })} />
      </Field>
      <Field
        label="Quick entry shortcut"
        description={
          s.quickEntryShortcut
            ? background?.quickEntryActive
              ? 'Press it anywhere to ask a quick question. Leave empty to turn it off.'
              : 'This shortcut is not active: another app may be using it. Try a different one.'
            : 'Off. Enter a shortcut such as Alt+Shift+Space.'
        }
      >
        <Input
          value={shortcut}
          onChange={(e) => setShortcut(e.target.value)}
          onBlur={() => shortcut !== s.quickEntryShortcut && update.mutate({ quickEntryShortcut: shortcut }, { onSuccess: () => setTimeout(() => void refetch(), 300) })}
          placeholder="Alt+Shift+Space"
          className="w-44 font-mono"
        />
      </Field>
    </Card>
  );
}

const LANGUAGES: Array<{ value: string; label: string }> = [
  { value: 'auto', label: 'Detect automatically' },
  { value: 'en', label: 'English' },
  { value: 'tr', label: 'Turkish' },
  { value: 'de', label: 'German' },
  { value: 'fr', label: 'French' },
  { value: 'es', label: 'Spanish' },
  { value: 'it', label: 'Italian' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'nl', label: 'Dutch' },
  { value: 'ru', label: 'Russian' },
  { value: 'uk', label: 'Ukrainian' },
  { value: 'pl', label: 'Polish' },
  { value: 'ar', label: 'Arabic' },
  { value: 'hi', label: 'Hindi' },
  { value: 'ja', label: 'Japanese' },
  { value: 'ko', label: 'Korean' },
  { value: 'zh', label: 'Chinese' },
];

function Voice() {
  const qc = useQueryClient();
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const { data: voice, isLoading } = useVoice();
  const [progress, setProgress] = useState<Record<string, VoiceProgress>>({});
  useEffect(
    () =>
      onEvent('voice:progress', (p) => {
        setProgress((prev) => ({ ...prev, [`${p.kind}:${p.id}`]: p }));
        if (p.stage === 'done' || p.stage === 'error') void qc.invalidateQueries({ queryKey: p.kind === 'tts' ? keys.tts : keys.voice });
      }),
    [qc],
  );
  if (!s || isLoading || !voice) return <Spinner />;
  const busy = (key: string) => {
    const p = progress[key];
    return !!p && (p.stage === 'downloading' || p.stage === 'extracting');
  };
  const run = async (fn: () => Promise<unknown>, success: string) => {
    try {
      await fn();
      toast.success(success);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      void qc.invalidateQueries({ queryKey: keys.voice });
      void qc.invalidateQueries({ queryKey: keys.tts });
    }
  };
  const bar = (key: string) => {
    const p = progress[key];
    if (!p || !busy(key)) return null;
    return (
      <div className="mt-1.5">
        <Progress value={p.totalBytes ? (p.receivedBytes / p.totalBytes) * 100 : 0} />
        <div className="mt-0.5 text-[11.5px] text-muted-foreground tabular-nums">
          {p.stage === 'extracting' ? 'Extracting…' : `${formatBytes(p.receivedBytes)} / ${formatBytes(p.totalBytes)}`}
        </div>
      </div>
    );
  };
  return (
    <>
      <VoiceAnywhereCard s={s} update={update} whisperReady={voice.ready} />
      {s.voiceAnywhere && <VoiceHistoryCard s={s} update={update} />}
      <Card title="Voice dictation" description="The mic button in the composer turns speech into text on this computer with whisper.cpp. Nothing is sent anywhere.">
        <Field label="Status">
          {voice.ready ? <Badge tone="success">Ready</Badge> : <Badge tone="warning">{voice.runtime ? 'Download a voice model' : 'Install whisper.cpp'}</Badge>}
        </Field>
        <Field label="Language" description="Detecting automatically works for most speech; choosing your language is a little faster and more reliable.">
          <Select value={s.voiceLanguage} onChange={(voiceLanguage) => update.mutate({ voiceLanguage })} options={LANGUAGES} className="w-52" />
        </Field>
        <Field
          label="Transcribe while you talk"
          description="Text appears as you speak instead of only when you stop: the tail of the recording is re-transcribed every second or so, and whatever is settled gets frozen at each natural pause, so a long dictation does not get slower and slower. Turn it off to transcribe the whole clip once, at the end."
        >
          <Switch checked={s.voiceStreaming} onCheckedChange={(voiceStreaming) => update.mutate({ voiceStreaming })} />
        </Field>
      </Card>
      <SpokenReplies s={s} update={update} bar={bar} run={run} busy={busy} />
      <Card
        title="whisper.cpp"
        description={
          voice.runtime
            ? `Installed: ${voice.runtime.variant.toUpperCase()} build ${voice.runtime.tag}${voice.runtime.updateAvailable ? ` — ${voice.runtime.updateAvailable} is available` : ''}`
            : `Official Windows builds from ggml-org/whisper.cpp on GitHub${voice.latestTag ? ` (latest: ${voice.latestTag})` : ''}.`
        }
      >
        {WHISPER_BUILDS.filter((b) => voice.availableVariants.includes(b.variant)).map((b) => (
          <div key={b.variant} className="py-3">
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13.5px]">
                  {b.label}
                  {voice.recommendedVariant === b.variant && <Badge tone="brand">Recommended for your GPU</Badge>}
                  {voice.runtime?.variant === b.variant && <Badge tone="success">Installed</Badge>}
                  {voice.runtime?.variant === b.variant && voice.runtime.updateAvailable && <Badge tone="warning">Update available</Badge>}
                </div>
                <div className="text-[12px] text-muted-foreground">{b.description}</div>
              </div>
              <Button size="sm" variant={voice.runtime ? 'outline' : voice.recommendedVariant === b.variant ? 'primary' : 'outline'} disabled={busy(`runtime:${b.variant}`)} onClick={() => void run(() => invoke('voice:installRuntime', b.variant), 'whisper.cpp installed')}>
                {voice.runtime?.variant === b.variant ? (voice.runtime.updateAvailable ? 'Update' : 'Reinstall') : 'Install'}
              </Button>
            </div>
            {bar(`runtime:${b.variant}`)}
          </div>
        ))}
      </Card>
      <Card title="Voice models" description="Downloaded from huggingface.co/ggerganov/whisper.cpp. The one you pick is used for dictation.">
        {voice.models.map((m) => (
          <div key={m.id} className="py-3">
            <div className="flex items-center gap-3">
              <button
                aria-label={`Use ${m.label}`}
                disabled={!m.installed}
                onClick={() => update.mutate({ voiceModel: m.id }, { onSuccess: () => void qc.invalidateQueries({ queryKey: keys.voice }) })}
                className={cn('flex size-4 shrink-0 items-center justify-center rounded-full border border-composer-border disabled:opacity-40', voice.model === m.id && m.installed && 'border-brand bg-brand')}
              >
                {voice.model === m.id && m.installed && <span className="size-1.5 rounded-full bg-white" />}
              </button>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13.5px]">
                  {m.label}
                  <span className="text-[12px] text-muted-foreground">{formatBytes(m.sizeBytes)}</span>
                </div>
                <div className="text-[12px] text-muted-foreground">{m.description}</div>
              </div>
              {m.installed ? (
                <Button size="sm" variant="ghost" onClick={() => void run(() => invoke('voice:deleteModel', m.id), `${m.label} removed`)}>
                  <Trash className="size-3.5" />
                </Button>
              ) : (
                <Button size="sm" variant={m.id === 'ggml-base.bin' ? 'primary' : 'outline'} disabled={busy(`model:${m.id}`)} onClick={() => void run(() => invoke('voice:downloadModel', m.id), `${m.label} downloaded`)}>
                  Download
                </Button>
              )}
            </div>
            {bar(`model:${m.id}`)}
          </div>
        ))}
      </Card>
    </>
  );
}

const WHISPER_BUILDS: Array<{ variant: WhisperVariant; label: string; description: string }> = [
  { variant: 'cpu', label: 'CPU', description: 'About 9 MB. Fast enough for dictation with the Tiny, Base and Small models.' },
  { variant: 'blas', label: 'CPU with OpenBLAS', description: 'About 21 MB. Faster on long recordings.' },
  {
    variant: 'cuda-12',
    label: 'NVIDIA CUDA 12',
    description: 'About 675 MB including the CUDA runtime. For NVIDIA GPUs up to the RTX 40 series — on an RTX 50 series card this build falls back to slow JIT compilation and ends up slower than the CPU build.',
  },
  {
    variant: 'cuda-13',
    label: 'NVIDIA CUDA 13',
    description: 'For the RTX 50 series (Blackwell), which the CUDA 12 build has no compiled kernels for. Needs an R580 or newer driver. Shown only while whisper.cpp is publishing a Windows x64 build of it.',
  },
];

const CLEANUP_HELP: Record<VoiceCleanup, string> = {
  off: 'What whisper heard goes in exactly as it heard it.',
  rules: 'Instant, no model: filler sounds (um, ııı) go, and spacing, capitals and full stops are fixed.',
  ai: 'A model removes fillers, applies your own corrections ("at three, no wait, four"), fixes grammar and matches the app. If it is slow or gets it wrong, the rules are used instead.',
};

function KeysLabel({ keys: combo }: { keys: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-0.5">
      {combo.split('+').map((k, i) => (
        <Kbd key={i}>{k}</Kbd>
      ))}
    </span>
  );
}

/** A key combination typed as text ("Ctrl+Win"), saved when the field loses focus; a refusal puts the old one back. */
function KeysField({ label, description, value, onSave }: { label: string; description: ReactNode; value: string; onSave: (keys: string, undo: () => void) => void }) {
  const [keys, setKeys] = useState(value);
  useEffect(() => setKeys(value), [value]);
  return (
    <Field label={label} description={description}>
      <Input
        value={keys}
        onChange={(e) => setKeys(e.target.value)}
        onBlur={() => keys !== value && onSave(keys, () => setKeys(value))}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        className="w-44 font-mono"
        aria-label={`${label} keys`}
      />
    </Field>
  );
}

function VoiceAnywhereCard({ s, update, whisperReady }: { s: AppSettings; update: ReturnType<typeof useUpdateSettings>; whisperReady: boolean }) {
  const qc = useQueryClient();
  const { data: status } = useVoiceAnywhere();
  const { data: models = [] } = useModels();
  const [dictionary, setDictionary] = useState(s.voiceDictionary.join('\n'));
  const [instructions, setInstructions] = useState(s.voiceInstructions);
  const [mics, setMics] = useState<Array<{ value: string; label: string }>>([]);
  const [trial, setTrial] = useState<{ heard: string; out?: string; model?: string; ms?: number } | null>(null);
  useEffect(() => setDictionary(s.voiceDictionary.join('\n')), [s.voiceDictionary]);
  useEffect(() => setInstructions(s.voiceInstructions), [s.voiceInstructions]);
  useEffect(() => onEvent('voiceAnywhere:changed', () => void qc.invalidateQueries({ queryKey: keys.voiceAnywhere })), [qc]);
  useEffect(() => {
    if (!s.voiceAnywhere) return;
    void navigator.mediaDevices
      ?.enumerateDevices()
      .then((devices) =>
        setMics(
          devices
            .filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
            .map((d, i) => ({ value: d.deviceId, label: d.label || `Microphone ${i + 1}` })),
        ),
      )
      .catch(() => undefined);
  }, [s.voiceAnywhere]);
  const save = (patch: AppSettingsPatch, onError?: () => void) =>
    update.mutate(patch, {
      onSuccess: () => void qc.invalidateQueries({ queryKey: keys.voiceAnywhere }),
      onError: (err) => {
        toast.error(err instanceof Error ? err.message : String(err));
        onError?.();
      },
    });
  const tryIt = useDictation(
    (heard) => {
      setTrial({ heard });
      invoke('voiceAnywhere:cleanup', heard)
        .then((r) => setTrial({ heard, out: r.text, model: r.model, ms: r.ms }))
        .catch((err) => {
          setTrial(null);
          toast.error(err instanceof Error ? err.message : String(err));
        });
    },
    (message) => toast.error(message),
    { streaming: false },
  );
  const chatModels = models.filter((m) => !m.capabilities.embedding);
  const cleanupValue = s.voiceCleanupModel ? `${s.voiceCleanupModel.providerId}::${s.voiceCleanupModel.modelId}` : 'auto';
  const automatic = status?.cleanupModel?.automatic ? status.cleanupModel.name : null;

  const badge = !status ? null : !status.supported ? (
    <Badge tone="warning">Windows only</Badge>
  ) : !s.voiceAnywhere ? null : !whisperReady ? (
    <Badge tone="warning">Set up dictation below first</Badge>
  ) : status.listening ? (
    <Badge tone="success">Listening for the keys</Badge>
  ) : (
    <Badge tone="warning">{status.problem ?? 'Not listening'}</Badge>
  );

  return (
    <Card
      title="Voice anywhere"
      description={
        <>
          Talk into any app. Hold <KeysLabel keys={s.voiceDictateKeys} /> and speak: when you let go, the words appear where your cursor is. Hold <KeysLabel keys={s.voiceAskKeys} /> to ask about what is on your screen or under the mouse (with text selected, to rewrite it), and <KeysLabel keys={s.voiceComputerKeys} /> to have it done on your computer. Speech, models and history all stay on this computer.
        </>
      }
      actions={badge}
    >
      <Field label="Voice anywhere" description={status && !status.supported ? 'Works on Windows only for now.' : 'Cellar keeps running in the notification area while this is on.'}>
        <Switch checked={s.voiceAnywhere} disabled={!!status && !status.supported} onCheckedChange={(voiceAnywhere) => save({ voiceAnywhere })} label="Voice anywhere" />
      </Field>
      {s.voiceAnywhere && (
        <>
          <KeysField
            label="Dictate"
            description="Hold, talk, let go: the words go where the cursor is. Examples: Ctrl+Win, Right Ctrl, F13, Pause."
            value={s.voiceDictateKeys}
            onSave={(voiceDictateKeys, undo) => save({ voiceDictateKeys }, undo)}
          />
          <KeysField
            label="Ask"
            description="Ask about the window or whatever the mouse is on (“what is this video about?”). With text selected, say how to rewrite it instead."
            value={s.voiceAskKeys}
            onSave={(voiceAskKeys, undo) => save({ voiceAskKeys }, undo)}
          />
          <KeysField
            label="Computer use"
            description="Have it done on your computer (“open YouTube in Firefox”). Computer use is on for that request only, and it still asks before anything that sends, buys or deletes."
            value={s.voiceComputerKeys}
            onSave={(voiceComputerKeys, undo) => save({ voiceComputerKeys }, undo)}
          />
          <Field
            stacked
            label="Instructions"
            description="Your own rules for dictation, Edit, Ask and Computer use. Pressing Enter after a dictation needs the AI clean-up."
          >
            <Textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              onBlur={() => instructions !== s.voiceInstructions && save({ voiceInstructions: instructions })}
              rows={3}
              placeholder={'When you type a web address or a search, press Enter after it.\nReply to messages in the language they were written in.'}
              className="text-[12.5px]"
            />
          </Field>
          <Field label="Tap for hands-free" description="A quick tap of the keys keeps listening until you tap them again, so you do not have to hold them for a long dictation.">
            <Switch checked={s.voiceTapToLock} onCheckedChange={(voiceTapToLock) => save({ voiceTapToLock })} />
          </Field>
          <Field label="Clean-up" description={CLEANUP_HELP[s.voiceCleanup]}>
            <Segmented
              size="sm"
              value={s.voiceCleanup}
              onChange={(voiceCleanup) => save({ voiceCleanup })}
              options={[
                { value: 'off', label: 'Off' },
                { value: 'rules', label: 'Rules' },
                { value: 'ai', label: 'AI' },
              ]}
            />
          </Field>
          {s.voiceCleanup === 'ai' && (
            <>
              <Field
                label="Clean-up model"
                description={
                  status?.cleanupModel === null && !s.voiceCleanupModel
                    ? 'No small chat model is installed (1–6 GB works best, e.g. gemma-4-E2B or qwen3:1.7b), so the rules are used. Download one, or pick any model here.'
                    : 'Small models are quick and good enough; a bigger one follows "no wait, I mean…" corrections better.'
                }
              >
                <Select
                  value={cleanupValue}
                  onChange={(value) => {
                    if (value === 'auto') return save({ voiceCleanupModel: null });
                    const [providerId, ...rest] = value.split('::');
                    save({ voiceCleanupModel: { providerId, modelId: rest.join('::') } });
                  }}
                  options={[
                    { value: 'auto', label: automatic ? `Automatic — ${automatic}` : 'Automatic' },
                    ...chatModels.map((m) => ({ value: `${m.ref.providerId}::${m.ref.modelId}`, label: `${m.displayName} · ${m.providerName}` })),
                  ]}
                  className="w-64"
                />
              </Field>
              <Field label="Run it on the processor" description="Keeps the graphics memory for your chat model and Image; a small model needs about 1–3 seconds there. A model that is already loaded, and the one you chat with, run as they are loaded.">
                <Switch checked={s.voiceCleanupOnCpu} onCheckedChange={(voiceCleanupOnCpu) => save({ voiceCleanupOnCpu })} />
              </Field>
            </>
          )}
          {s.voiceCleanup !== 'off' && (
            <Field label="Match the app" description="Casual in chat apps, full sentences in email, word for word in code editors and terminals.">
              <Switch checked={s.voiceAppTone} onCheckedChange={(voiceAppTone) => save({ voiceAppTone })} />
            </Field>
          )}
          <Field stacked label="Words to spell right" description="Names, brands and terms, one per line. whisper hears them better and the clean-up keeps them as written.">
            <Textarea
              value={dictionary}
              onChange={(e) => setDictionary(e.target.value)}
              onBlur={() => save({ voiceDictionary: parseDictionary(dictionary) })}
              rows={3}
              placeholder={'Cellar\nQwen\nllama.cpp'}
              className="font-mono text-[12.5px]"
            />
          </Field>
          <Field label="Put the words in by" description={s.voiceInsertMethod === 'paste' ? 'Pasting is instant; whatever was on your clipboard is put back right after.' : 'Typing key by key works where pasting is blocked, but is slower for long text.'}>
            <Segmented
              size="sm"
              value={s.voiceInsertMethod}
              onChange={(voiceInsertMethod) => save({ voiceInsertMethod })}
              options={[
                { value: 'paste', label: 'Pasting' },
                { value: 'type', label: 'Typing' },
              ]}
            />
          </Field>
          <Field label="Microphone">
            <Select value={s.voiceMicDeviceId || 'default'} onChange={(id) => save({ voiceMicDeviceId: id === 'default' ? '' : id })} options={[{ value: 'default', label: 'System default' }, ...mics]} className="w-64" />
          </Field>
          <Field label="Sounds" description="A short note when the microphone opens and closes.">
            <Switch checked={s.voiceSounds} onCheckedChange={(voiceSounds) => save({ voiceSounds })} />
          </Field>
          <Field label="Read answers aloud" description="Answers to questions are spoken with the voice chosen under Spoken replies.">
            <Switch checked={s.voiceSpeakAnswers} onCheckedChange={(voiceSpeakAnswers) => save({ voiceSpeakAnswers })} />
          </Field>
          <Field label="Not during full-screen games" description="The keys do nothing while a full-screen game, video or presentation is in front.">
            <Switch checked={s.voiceIgnoreFullscreen} onCheckedChange={(voiceIgnoreFullscreen) => save({ voiceIgnoreFullscreen })} />
          </Field>
          <Field
            stacked
            label="Try it"
            description="Say something and see what dictation would put in, with the clean-up above. Nothing is inserted."
          >
            <div className="flex flex-col gap-2">
              <div>
                <Button
                  size="sm"
                  variant={tryIt.state === 'recording' ? 'primary' : 'outline'}
                  disabled={!whisperReady || tryIt.state === 'transcribing'}
                  onClick={() => (tryIt.state === 'recording' ? void tryIt.stop() : void tryIt.start())}
                >
                  {tryIt.state === 'recording' ? 'Stop' : tryIt.state === 'transcribing' ? 'Transcribing…' : 'Start talking'}
                </Button>
              </div>
              {trial && (
                <div className="rounded-lg bg-muted px-3 py-2 text-[12.5px] leading-relaxed" data-testid="voice-try">
                  <div className="text-muted-foreground">Heard: {trial.heard}</div>
                  {trial.out === undefined ? (
                    <div className="mt-1 flex items-center gap-2 text-muted-foreground">
                      <Spinner className="size-3" /> Cleaning up…
                    </div>
                  ) : (
                    <div className="mt-1">
                      Inserts: <span className="text-foreground">{trial.out}</span>
                      <span className="ml-2 text-[11.5px] text-muted-foreground">
                        {trial.model ? `${trial.model}, ` : ''}
                        {((trial.ms ?? 0) / 1000).toFixed(1)} s
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </Field>
        </>
      )}
    </Card>
  );
}

function VoiceHistoryCard({ s, update }: { s: AppSettings; update: ReturnType<typeof useUpdateSettings> }) {
  const qc = useQueryClient();
  const { data: items = [] } = useVoiceHistory();
  useEffect(() => onEvent('voiceAnywhere:changed', () => void qc.invalidateQueries({ queryKey: keys.voiceHistory })), [qc]);
  const refresh = () => void qc.invalidateQueries({ queryKey: keys.voiceHistory });
  return (
    <Card
      title="History"
      description="What Voice anywhere put in and answered, newest first. It stays on this computer; the last 500 are kept."
      actions={
        items.length > 0 ? (
          <Button size="sm" variant="ghost" onClick={() => void invoke('voiceAnywhere:clearHistory').then(refresh)}>
            Clear all
          </Button>
        ) : undefined
      }
    >
      <Field label="Keep a history">
        <Switch checked={s.voiceHistory} onCheckedChange={(voiceHistory) => update.mutate({ voiceHistory })} />
      </Field>
      {items.length === 0 ? (
        <div className="py-3 text-[12.5px] text-muted-foreground">Nothing yet.</div>
      ) : (
        items.map((item) => (
          <div key={item.id} className="group flex items-start gap-3 py-2.5" data-testid="voice-history-item">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
                <Badge tone={item.mode === 'ask' ? 'brand' : 'default'}>{item.mode === 'dictate' ? 'Dictated' : item.mode === 'edit' ? 'Edited' : 'Asked'}</Badge>
                <span className="truncate">{item.app}</span>
                <span>· {relativeTime(item.createdAt)}</span>
              </div>
              {item.mode !== 'dictate' && <div className="mt-1 line-clamp-1 text-[12px] text-muted-foreground">“{item.raw}”</div>}
              <div className="mt-0.5 line-clamp-3 text-[13px] whitespace-pre-wrap">{item.text}</div>
            </div>
            <div className="flex shrink-0 items-center gap-1 opacity-0 transition group-hover:opacity-100">
              <Tip label="Copy">
                <Button size="sm" variant="ghost" aria-label="Copy" onClick={() => void navigator.clipboard.writeText(item.text).then(() => toast.success('Copied'))}>
                  <Copy className="size-3.5" />
                </Button>
              </Tip>
              {item.conversationId && (
                <Tip label="Open the chat">
                  <Button size="sm" variant="ghost" aria-label="Open the chat" onClick={() => void invoke('app:openConversation', item.conversationId!, 'chat')}>
                    <ExternalLink className="size-3.5" />
                  </Button>
                </Tip>
              )}
              <Tip label="Delete">
                <Button size="sm" variant="ghost" aria-label="Delete" onClick={() => void invoke('voiceAnywhere:deleteHistory', item.id).then(refresh)}>
                  <Trash className="size-3.5" />
                </Button>
              </Tip>
            </div>
          </div>
        ))
      )}
    </Card>
  );
}

function SpokenReplies({ s, update, bar, run, busy }: {
  s: AppSettings;
  update: ReturnType<typeof useUpdateSettings>;
  /** Download progress bar for a `kind:id` key, shared with the whisper.cpp cards. */
  bar: (key: string) => ReactNode;
  run: (fn: () => Promise<unknown>, success: string) => Promise<void>;
  busy: (key: string) => boolean;
}) {
  const voices = useSpeechVoices();
  const { data: tts } = useTts();
  const options: Array<{ value: string; label: string }> = [{ value: '', label: 'System default' }, ...voices.map((v) => ({ value: v.name, label: `${v.name} (${v.lang})` }))];
  return (
    <Card title="Spoken replies" description="Cellar reads finished replies aloud on this computer — offline, nothing sent anywhere. The system voices need no download; piper sounds better but is a ~20 MB program plus a voice of its own.">
      <Field label="Speak replies">
        <Switch checked={s.voiceReplies} onCheckedChange={(voiceReplies) => update.mutate({ voiceReplies })} />
      </Field>
      <Field label="Engine">
        <Segmented
          value={s.ttsEngine}
          onChange={(ttsEngine) => update.mutate({ ttsEngine })}
          options={[
            { value: 'system', label: 'System voices' },
            { value: 'piper', label: 'Piper' },
          ]}
        />
      </Field>
      {s.ttsEngine === 'system' ? (
        <Field label="Voice" description={voices.length === 0 ? 'No system voices were found.' : undefined}>
          <Select value={s.voiceReplyVoice} onChange={(voiceReplyVoice) => update.mutate({ voiceReplyVoice })} options={options} className="w-64" disabled={voices.length === 0} />
        </Field>
      ) : (
        <>
          <Field label="Piper" description={tts?.piperInstalled ? 'Installed.' : 'A small offline neural voice engine from rhasspy/piper.'}>
            <Button size="sm" variant={tts?.piperInstalled ? 'outline' : 'primary'} disabled={busy('tts:piper')} onClick={() => void run(() => invoke('tts:installPiper'), 'Piper installed')}>
              {tts?.piperInstalled ? 'Reinstall' : 'Install'}
            </Button>
          </Field>
          {bar('tts:piper')}
          {(tts?.voices ?? []).map((v) => (
            <div key={v.id} className="py-2">
              <div className="flex items-center gap-3">
                <button
                  aria-label={`Use ${v.label}`}
                  disabled={!v.installed}
                  onClick={() => update.mutate({ piperVoice: v.id })}
                  className={cn('flex size-4 shrink-0 items-center justify-center rounded-full border border-composer-border disabled:opacity-40', s.piperVoice === v.id && v.installed && 'border-brand bg-brand')}
                >
                  {s.piperVoice === v.id && v.installed && <span className="size-1.5 rounded-full bg-white" />}
                </button>
                <div className="min-w-0 flex-1 text-[13.5px]">
                  {v.label} <span className="text-[12px] text-muted-foreground">≈ {formatBytes(v.sizeBytes)}</span>
                </div>
                {v.installed ? (
                  <Button size="sm" variant="ghost" onClick={() => void run(() => invoke('tts:deleteVoice', v.id), `${v.label} removed`)}>
                    <Trash className="size-3.5" />
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" disabled={busy(`tts:${v.id}`)} onClick={() => void run(() => invoke('tts:downloadVoice', v.id), `${v.label} downloaded`)}>
                    Download
                  </Button>
                )}
              </div>
              {bar(`tts:${v.id}`)}
            </div>
          ))}
        </>
      )}
    </Card>
  );
}

const ACCENTS = ['#D97757', '#C2410C', '#B45309', '#65A30D', '#0D9488', '#2563EB', '#7C3AED', '#DB2777'];

function Appearance() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  if (!s) return null;
  return (
    <Card title="Appearance">
      <Field label="Theme">
        <Segmented value={s.theme} onChange={(theme) => update.mutate({ theme })} options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }, { value: 'system', label: 'System' }]} />
      </Field>
      <Field label="Accent color">
        <div className="flex items-center gap-1.5">
          {ACCENTS.map((c) => (
            <button key={c} aria-label={c} onClick={() => update.mutate({ accent: c })} className="flex size-6 items-center justify-center rounded-full" style={{ background: c }}>
              {s.accent.toLowerCase() === c.toLowerCase() && <Check className="size-3.5 text-white" />}
            </button>
          ))}
        </div>
      </Field>
      <Field label="Chat font" description="Font used for model responses.">
        <Segmented value={s.chatFont} onChange={(chatFont) => update.mutate({ chatFont })} options={[{ value: 'default', label: 'Default' }, { value: 'sans', label: 'Sans' }, { value: 'system', label: 'System' }]} />
      </Field>
    </Card>
  );
}

function Cowork() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const [searxng, setSearxng] = useState(s?.searxngUrl ?? '');
  useEffect(() => setSearxng(s?.searxngUrl ?? ''), [s?.searxngUrl]);
  if (!s) return null;
  return (
    <>
      <Card title="Tasks" description="Cowork runs an agent that works through a task with tools, inside a folder you choose.">
        <Field label="Permissions for new tasks" description="You can switch this at any time from the task's composer.">
          <Segmented
            value={s.coworkPermissionMode}
            onChange={(coworkPermissionMode) => update.mutate({ coworkPermissionMode })}
            options={[
              { value: 'ask', label: 'Ask' },
              { value: 'auto-edits', label: 'Auto-accept edits' },
              { value: 'plan', label: 'Plan only' },
            ]}
          />
        </Field>
        <Field label="Step limit" description="Model calls per turn before a task pauses. Reply “continue” to let it keep going.">
          <NumberInput value={s.coworkMaxSteps} min={5} max={500} onChange={(v) => v && update.mutate({ coworkMaxSteps: v })} />
        </Field>
        <Field label="Notifications" description="Let me know when a task finishes, fails or needs approval while Cellar is in the background.">
          <Switch checked={s.coworkNotifications} onCheckedChange={(v) => update.mutate({ coworkNotifications: v })} />
        </Field>
        {s.recentFolders.length > 0 && (
          <Field label="Recent folders" description={s.recentFolders.join(' · ')}>
            <Button size="sm" variant="ghost" onClick={() => update.mutate({ recentFolders: [] })}>
              Clear
            </Button>
          </Field>
        )}
      </Card>
      <Card title="Web access" description="Search queries go to the provider below; pages are fetched directly from this computer. Chats use the same provider.">
        <Field label="Let tasks search the web and read pages">
          <Switch checked={s.coworkWebAccess} onCheckedChange={(v) => update.mutate({ coworkWebAccess: v })} />
        </Field>
        <Field label="Search provider" description={s.webSearchProvider === 'duckduckgo' ? 'When DuckDuckGo refuses automated searches, Cellar asks Brave Search instead.' : undefined}>
          <Segmented
            value={s.webSearchProvider}
            onChange={(webSearchProvider) => update.mutate({ webSearchProvider })}
            options={[
              { value: 'duckduckgo', label: 'DuckDuckGo' },
              { value: 'brave', label: 'Brave' },
              { value: 'searxng', label: 'SearXNG' },
            ]}
          />
        </Field>
        {s.webSearchProvider === 'searxng' && (
          <Field stacked label="SearXNG server" description='Your own instance, for example http://127.0.0.1:8080. Add "json" to search.formats in its settings.yml.'>
            <Input value={searxng} onChange={(e) => setSearxng(e.target.value)} onBlur={() => searxng !== s.searxngUrl && update.mutate({ searxngUrl: searxng })} placeholder="http://127.0.0.1:8080" />
          </Field>
        )}
      </Card>
      <Card title="How Cellar keeps tasks contained">
        <ul className="space-y-2 py-3 text-[13px] leading-relaxed text-fg-2">
          <li>File tools only reach the folder you picked. Paths outside it, including through links and junctions, are refused.</li>
          <li>Commands run in Windows PowerShell and always ask first, unless you choose “Always allow commands” for a task.</li>
          <li>A page that did not come from a web search or your own message needs your OK before it opens. Local and private network addresses are blocked.</li>
          <li>Plan only mode never changes files or runs commands.</li>
        </ul>
      </Card>
    </>
  );
}

function Code() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  if (!s) return null;
  return (
    <>
      <Card title="Sessions" description="Code runs a coding agent in a repository, usually on its own branch in a git worktree.">
        <Field label="Mode for new sessions" description="Switch any time from the composer, or press Shift+Tab.">
          <Segmented
            value={s.codeMode === 'code' && s.codeAutoAcceptEdits ? 'code-auto' : s.codeMode}
            onChange={(value) => update.mutate(value === 'code-auto' ? { codeMode: 'code', codeAutoAcceptEdits: true } : { codeMode: value, codeAutoAcceptEdits: false })}
            options={[
              { value: 'ask', label: 'Ask' },
              { value: 'plan', label: 'Plan' },
              { value: 'code', label: 'Code' },
              { value: 'code-auto', label: 'Auto-accept edits' },
            ]}
          />
        </Field>
        <Field label="Use a worktree for new sessions" description="Each session gets a cellar/… branch in ~/.cellar/worktrees, so your checkout stays untouched. List ignored files a worktree needs (like .env) in a .worktreeinclude file.">
          <Switch checked={s.codeUseWorktrees} onCheckedChange={(v) => update.mutate({ codeUseWorktrees: v })} />
        </Field>
        <Field label="Step limit" description="Model calls per turn before a session pauses. Reply “continue” to let it keep going.">
          <NumberInput value={s.codeMaxSteps} min={5} max={500} onChange={(v) => v && update.mutate({ codeMaxSteps: v })} />
        </Field>
        <Field label="Shell" description="Used by the Terminal tab and the agent's commands (the agent always uses PowerShell; Automatic picks PowerShell 7 when it is installed).">
          <Segmented
            value={s.terminalShell}
            onChange={(terminalShell) => update.mutate({ terminalShell })}
            options={[
              { value: 'auto', label: 'Automatic' },
              { value: 'pwsh', label: 'PowerShell 7' },
              { value: 'powershell', label: 'Windows PowerShell' },
              { value: 'cmd', label: 'Command Prompt' },
            ]}
          />
        </Field>
        {s.recentRepos.length > 0 && (
          <Field label="Recent repositories" description={s.recentRepos.join(' · ')}>
            <Button size="sm" variant="ghost" onClick={() => update.mutate({ recentRepos: [] })}>
              Clear
            </Button>
          </Field>
        )}
      </Card>
      <Card title="Project memory">
        <ul className="space-y-2 py-3 text-[13px] leading-relaxed text-fg-2">
          <li>CELLAR.md at the top of a repository is included in every session there (AGENTS.md or CLAUDE.md are used when there is no CELLAR.md). Type /init to have the agent write one, or /memory to edit it.</li>
          <li>~/.cellar/CELLAR.md holds notes for all your repositories.</li>
          <li>Web access and notifications follow the Cowork settings.</li>
        </ul>
      </Card>
    </>
  );
}

/** Saved conversation context (llama.cpp's KV cache): the switch, the limits, and a list to delete from. */
function KvCacheCard() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const qc = useQueryClient();
  const { data: kv } = useQuery({ queryKey: ['kv'], queryFn: () => invoke('kv:list'), staleTime: 5_000 });
  const [confirmAll, setConfirmAll] = useState(false);
  if (!s) return null;
  const run = async (action: () => Promise<KvCacheSummary>) => {
    try {
      qc.setQueryData(['kv'], await action());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  // Changing a limit applies it right away, so the list shows what is left.
  const setLimit = (patch: { kvCacheDays?: number; kvCacheMaxGB?: number }) => void update.mutateAsync(patch).then(() => run(() => invoke('kv:cleanup')));
  const entries = kv?.entries ?? [];
  return (
    <Card
      title="Saved conversation context"
      description="llama.cpp reads a conversation from the start whenever its model has been unloaded, or another request took its place. Saving the context (the KV cache) to disk lets it pick up where it left off instead. The files are only a cache: deleting one never loses anything, it just means that conversation is read again."
    >
      <Field
        label="Keep conversation context on disk"
        description="Saves a conversation's context when its model unloads or something else needs the model, and loads it back on your next message. Short conversations are not saved. The files hold your conversations in a form the model reads, so treat the folder like your chat history. Never used in incognito chats."
      >
        <Switch checked={s.kvCacheSave} onCheckedChange={(v) => update.mutate({ kvCacheSave: v })} />
      </Field>
      <Field label="Delete after (days)" description="Saved contexts not used for this long are deleted automatically. 0 keeps them until you delete them. Pinned ones are always kept.">
        <NumberInput value={s.kvCacheDays} min={0} max={365} onChange={(v) => setLimit({ kvCacheDays: v ?? 0 })} />
      </Field>
      <Field label="Size limit (GB)" description="When the saved contexts take more room than this, the least recently used are deleted first. 0 means no limit. Pinned ones are never deleted for size.">
        <NumberInput value={s.kvCacheMaxGB} min={0} max={500} onChange={(v) => setLimit({ kvCacheMaxGB: v ?? 0 })} />
      </Field>
      <Field
        stacked
        label={entries.length ? `On disk: ${formatBytes(kv?.totalBytes)} in ${entries.length} file${entries.length === 1 ? '' : 's'}` : 'On disk: nothing saved'}
        description={entries.length ? undefined : 'Saved contexts will appear here once saving is on and a long conversation has been unloaded.'}
      >
        {entries.length > 0 && (
          <div className="space-y-1">
            {entries.map((e) => (
              <div key={`${e.conversationId}:${e.modelId}`} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px]">{e.title || 'Deleted conversation'}</div>
                  <div className="truncate text-[12px] text-muted-foreground">
                    {formatCompact(e.tokens)} tokens · {formatBytes(e.bytes)} · used {relativeTime(e.lastUsedAt)}
                    {e.restoredMs !== undefined ? ` · last restore ${e.restoredMs < 1000 ? `${e.restoredMs} ms` : `${(e.restoredMs / 1000).toFixed(1)} s`}` : ''}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={e.pinned ? 'Unpin' : 'Pin: keep this one'}
                  title={e.pinned ? 'Pinned: kept whatever its age. Click to unpin.' : 'Pin: keep this one whatever its age'}
                  onClick={() => void run(() => invoke('kv:pin', e.conversationId, !e.pinned))}
                >
                  {e.pinned ? <PinOff className="size-4" /> : <Pin className="size-4 opacity-60" />}
                </Button>
                <Button size="sm" variant="ghost" aria-label="Delete saved context" title="Delete" onClick={() => void run(() => invoke('kv:remove', e.conversationId))}>
                  <Trash className="size-4" />
                </Button>
              </div>
            ))}
            <div className="pt-2">
              {confirmAll ? (
                <div className="flex items-center gap-2">
                  <span className="text-[12.5px] text-muted-foreground">Delete all {entries.length} saved contexts, pinned ones too?</span>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => {
                      setConfirmAll(false);
                      void run(() => invoke('kv:removeAll'));
                    }}
                  >
                    Delete all
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmAll(false)}>
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button size="sm" variant="outline" onClick={() => setConfirmAll(true)}>
                  <Trash className="size-3.5" /> Delete all
                </Button>
              )}
            </div>
          </div>
        )}
      </Field>
    </Card>
  );
}

function Models() {
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const { data: models = [] } = useModels();
  const [token, setToken] = useState('');
  if (!s) return null;
  const embedders = models.filter((m) => m.capabilities.embedding);
  const embeddingValue = s.embeddingModel ? `${s.embeddingModel.providerId}::${s.embeddingModel.modelId}` : 'none';
  const pickDir = async (onPick: (dir: string) => void) => {
    const dir = await invoke('system:pickDirectory', 'Choose a folder');
    if (dir) onPick(dir);
  };
  return (
    <>
      <Card title="Loading">
        <Field label="Default context length" description="Used when a model has no saved settings. Can be changed per model in Load settings.">
          <NumberInput value={s.defaultContextLength} min={512} onChange={(v) => v && update.mutate({ defaultContextLength: v })} />
        </Field>
        <Field label="Load models on demand" description="Start llama.cpp automatically when you send a message to an unloaded model.">
          <Switch checked={s.jitLoad} onCheckedChange={(v) => update.mutate({ jitLoad: v })} />
        </Field>
        <Field label="Unload idle models after (minutes)" description="Frees VRAM for games and other apps. 0 keeps models loaded.">
          <NumberInput value={s.idleUnloadMinutes} min={0} onChange={(v) => update.mutate({ idleUnloadMinutes: v ?? 0 })} />
        </Field>
        <Field label="Models loaded at once" description="Loading another model unloads the least recently used one.">
          <NumberInput value={s.maxLoadedModels} min={1} max={8} onChange={(v) => v && update.mutate({ maxLoadedModels: v })} />
        </Field>
      </Card>
      <Card title="Context window" description="What happens as a conversation or task approaches the model's context length. Applies to chats, Cowork, Code, Design, Math and Study.">
        <Field
          label="Auto-compact"
          description="Summarize the older part of the conversation before the window fills, so work carries on instead of stopping with a context-size error. Cellar also corrects its token estimates from what the model reports, and if a request is still refused as too big it compacts and sends it again. Off: summarizing only happens once a request would no longer fit. You can always run /compact yourself."
        >
          <Switch checked={s.autoCompact} onCheckedChange={(v) => update.mutate({ autoCompact: v })} />
        </Field>
        {s.autoCompact && (
          <Field label="Compact at (% of context)" description="Lower compacts earlier (more room, more summarizing); higher waits longer. Small context windows are limited by the space kept for the reply anyway.">
            <NumberInput value={s.autoCompactThreshold} min={40} max={95} onChange={(v) => v && update.mutate({ autoCompactThreshold: v })} />
          </Field>
        )}
      </Card>
      <KvCacheCard />
      <Card title="Project knowledge search" description="With an embedding model, large project files are searched by meaning as well as by keywords.">
        <Field
          label="Embedding model"
          description={
            embedders.length === 0
              ? 'No embedding models found. Pull nomic-embed-text in Ollama, or download a GGUF embedding model such as nomic-embed-text-v1.5 from Discover.'
              : 'Embedding models are small; llama.cpp runs them next to your chat model without unloading it.'
          }
        >
          <Select
            value={embeddingValue}
            onChange={(value) => {
              if (value === 'none') return update.mutate({ embeddingModel: null });
              const [providerId, ...rest] = value.split('::');
              update.mutate({ embeddingModel: { providerId, modelId: rest.join('::') } });
            }}
            options={[{ value: 'none', label: 'Keyword search only' }, ...embedders.map((m) => ({ value: `${m.ref.providerId}::${m.ref.modelId}`, label: `${m.displayName} · ${m.providerName}` }))]}
            className="w-64"
          />
        </Field>
      </Card>
      <Card title="Model folders" description="Cellar finds GGUF files in these locations.">
        <Field stacked label="Download folder" description="New downloads go to <folder>/<publisher>/<repo>/.">
          <div className="flex gap-2">
            <Input value={s.modelsDir} readOnly />
            <Button variant="outline" onClick={() => void pickDir((dir) => update.mutate({ modelsDir: dir }))}>
              Change
            </Button>
            <Button variant="ghost" onClick={() => void invoke('system:showInFolder', s.modelsDir)}>
              <FolderOpen className="size-4" />
            </Button>
          </div>
        </Field>
        <Field stacked label="Extra folders">
          <div className="space-y-2">
            {s.extraModelDirs.map((dir) => (
              <div key={dir} className="flex items-center gap-2">
                <Input value={dir} readOnly />
                <Button variant="ghost" onClick={() => update.mutate({ extraModelDirs: s.extraModelDirs.filter((d) => d !== dir) })}>
                  <Trash className="size-4" />
                </Button>
              </div>
            ))}
            <Button variant="outline" size="sm" onClick={() => void pickDir((dir) => update.mutate({ extraModelDirs: [...s.extraModelDirs, dir] }))}>
              <Plus className="size-3.5" /> Add folder
            </Button>
          </div>
        </Field>
        <Field label="Include the Hugging Face cache" description="Models downloaded by huggingface-cli, llama.cpp -hf or Unsloth.">
          <Switch checked={s.scanHfCache} onCheckedChange={(v) => update.mutate({ scanHfCache: v })} />
        </Field>
        <Field label="Include LM Studio's models folder">
          <Switch checked={s.scanLmStudio} onCheckedChange={(v) => update.mutate({ scanLmStudio: v })} />
        </Field>
      </Card>
      <Card title="Hugging Face">
        <Field stacked label="Access token" description={s.hasHfToken ? 'A token is saved (encrypted with Windows credentials). Enter a new one to replace it.' : 'Needed only for gated or private repositories.'}>
          <div className="flex gap-2">
            <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={s.hasHfToken ? '••••••••••••' : 'hf_…'} />
            <Button variant="primary" disabled={!token} onClick={() => update.mutate({ hfToken: token }, { onSuccess: () => { setToken(''); toast.success('Token saved'); } })}>
              Save
            </Button>
            {s.hasHfToken && (
              <Button variant="ghost" onClick={() => update.mutate({ hfToken: '' })}>
                Remove
              </Button>
            )}
          </div>
        </Field>
        <Field label="Parallel downloads">
          <NumberInput value={s.concurrentDownloads} min={1} max={4} onChange={(v) => v && update.mutate({ concurrentDownloads: v })} />
        </Field>
      </Card>
    </>
  );
}

const VARIANT_LABEL: Record<RuntimeVariant, string> = { 'cuda-13': 'CUDA 13', 'cuda-12': 'CUDA 12', vulkan: 'Vulkan', cpu: 'CPU', sycl: 'SYCL (Intel)', rocm: 'ROCm (AMD)', unknown: 'Unknown' };

function Engines() {
  const qc = useQueryClient();
  const { data: s } = useSettings();
  const { data: runtimes = [], isFetching } = useRuntimes();
  const { data: release, isLoading: releaseLoading, error: releaseError } = useQuery({ queryKey: keys.release, queryFn: () => invoke('runtimes:latestRelease'), staleTime: 30 * 60_000 });
  const [progress, setProgress] = useState<RuntimeInstallProgress | null>(null);

  useEffect(() => onEvent('runtimes:progress', (p) => setProgress(p.stage === 'done' || p.stage === 'error' ? null : p)), []);

  const refresh = async () => {
    qc.setQueryData(keys.runtimes, await invoke('runtimes:list', true));
  };
  const install = async (variant: RuntimeVariant) => {
    try {
      const info = await invoke('runtimes:install', variant);
      toast.success('llama.cpp installed', { description: info.label });
      await refresh();
      await qc.invalidateQueries({ queryKey: keys.settings });
      await qc.invalidateQueries({ queryKey: keys.providers });
    } catch (err) {
      toast.error('Install failed', { description: err instanceof Error ? err.message : String(err) });
    }
  };
  const activeId = s?.activeRuntimeId ?? runtimes.find((r) => r.ok && r.devices.length)?.id;

  return (
    <>
      <Card
        title="Installed llama.cpp runtimes"
        description="Cellar runs GGUF models with llama-server. It also finds builds bundled with Unsloth Studio or on your PATH."
        actions={
          <Button size="sm" variant="ghost" onClick={() => void refresh()}>
            <RefreshCw className={cn('size-3.5', isFetching && 'animate-spin')} /> Rescan
          </Button>
        }
      >
        {runtimes.length === 0 && <div className="py-4 text-[13px] text-muted-foreground">No runtimes found yet. Install one below.</div>}
        {runtimes.map((r) => (
          <div key={r.id} className="flex items-start gap-3 py-3">
            <button
              aria-label="Use this runtime"
              disabled={!r.ok}
              onClick={() => void invoke('runtimes:setActive', r.id).then(() => qc.invalidateQueries({ queryKey: keys.settings }))}
              className={cn('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-composer-border disabled:opacity-40', activeId === r.id && 'border-brand bg-brand')}
            >
              {activeId === r.id && <span className="size-1.5 rounded-full bg-white" />}
            </button>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[13.5px]">
                {r.label}
                {r.ok ? r.devices.length ? <Badge tone="success">GPU</Badge> : <Badge tone="warning">CPU only</Badge> : <Badge tone="danger">Broken</Badge>}
              </div>
              <div className="truncate text-[12px] text-muted-foreground">{r.dir}</div>
              {r.devices.map((d) => (
                <div key={d.id} className="text-[12px] text-muted-foreground">
                  {d.id}: {d.name} {d.totalMiB ? `· ${formatBytes(d.totalMiB * 1048576)}` : ''}
                </div>
              ))}
              {r.source === 'unsloth' && r.ok && r.devices.length === 0 && (
                <div className="text-[12px] text-warning">This build needs CUDA DLLs that only Unsloth Studio provides, so it runs on the CPU here. Install the official CUDA build below.</div>
              )}
              {r.error && <div className="text-[12px] text-danger">{r.error}</div>}
            </div>
            {(r.source === 'cellar' || r.source === 'custom') && (
              <Button size="sm" variant="ghost" onClick={() => void invoke('runtimes:remove', r.id).then(refresh)}>
                <Trash className="size-3.5" />
              </Button>
            )}
          </div>
        ))}
        <div className="py-3">
          <Button
            size="sm"
            variant="outline"
            onClick={async () => {
              const dir = await invoke('system:pickDirectory', 'Folder containing llama-server');
              if (!dir) return;
              try {
                await invoke('runtimes:addCustom', dir);
                await refresh();
              } catch (err) {
                toast.error(err instanceof Error ? err.message : String(err));
              }
            }}
          >
            <Plus className="size-3.5" /> Add a llama.cpp folder
          </Button>
        </div>
      </Card>

      <Card title="Install from ggml-org/llama.cpp" description={release ? `Latest build ${release.tag} · ${new Date(release.publishedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : 'Official prebuilt Windows binaries from GitHub.'}>
        {releaseLoading && (
          <div className="py-4">
            <Spinner />
          </div>
        )}
        {releaseError && <div className="py-3 text-[13px] text-danger">{releaseError instanceof Error ? releaseError.message : String(releaseError)}</div>}
        {progress && (
          <div className="py-3">
            <div className="mb-1 flex justify-between text-[12.5px] text-muted-foreground">
              <span>
                {progress.stage === 'downloading' ? 'Downloading' : progress.stage === 'extracting' ? 'Extracting' : 'Verifying'} {VARIANT_LABEL[progress.variant]}…
              </span>
              <span className="tabular-nums">
                {formatBytes(progress.receivedBytes)} / {formatBytes(progress.totalBytes)}
              </span>
            </div>
            <Progress value={progress.totalBytes ? (progress.receivedBytes / progress.totalBytes) * 100 : 0} />
          </div>
        )}
        {release?.assets.map((a) => (
          <div key={a.variant} className="flex items-center gap-3 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[13.5px]">
                {VARIANT_LABEL[a.variant]}
                {release.recommended === a.variant && <Badge tone="brand">Recommended for your GPU</Badge>}
              </div>
              <div className="text-[12px] text-muted-foreground">
                {a.name} · {formatBytes(a.sizeBytes + (a.cudartSizeBytes ?? 0))}
                {a.cudartName ? ' (includes CUDA runtime)' : ''}
              </div>
            </div>
            <Button size="sm" variant={release.recommended === a.variant ? 'primary' : 'outline'} disabled={!!progress} onClick={() => void install(a.variant)}>
              Install
            </Button>
          </div>
        ))}
      </Card>
    </>
  );
}

function ConnectionRow({ config, status }: { config: ProviderConfig; status?: ProviderStatus }) {
  const qc = useQueryClient();
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [name, setName] = useState(config.name);
  const [apiKey, setApiKey] = useState('');
  const dirty = baseUrl !== config.baseUrl || apiKey !== '' || name !== config.name;
  const save = async (patch: Partial<{ enabled: boolean }> = {}) => {
    try {
      await invoke('providers:save', { id: config.id, kind: config.kind, name, baseUrl, apiKey: apiKey || undefined, enabled: patch.enabled ?? config.enabled });
      setApiKey('');
      await qc.invalidateQueries({ queryKey: keys.providerConfigs });
      await qc.invalidateQueries({ queryKey: keys.providers });
      await qc.invalidateQueries({ queryKey: keys.models });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };
  const needsKey = config.kind === 'unsloth' || config.kind === 'openai' || config.kind === 'lmstudio';
  return (
    <div className="py-4">
      <div className="flex items-center gap-2">
        <ProviderStatusDot state={status?.state} />
        {config.builtin ? <span className="text-[14px] font-medium">{config.name}</span> : <Input value={name} onChange={(e) => setName(e.target.value)} className="h-7 w-56" />}
        <span className="text-[12px] text-muted-foreground">{status ? (status.state === 'online' ? `Connected${status.version ? ` · ${status.version}` : ''}` : status.message ?? status.state) : ''}</span>
        <div className="flex-1" />
        <Switch checked={config.enabled} onCheckedChange={(enabled) => void save({ enabled })} label="Enabled" />
      </div>
      <div className="mt-2.5 flex gap-2">
        <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} className="flex-1" />
        {needsKey && <Input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={config.hasApiKey ? 'API key saved' : config.kind === 'unsloth' ? 'sk-unsloth-…' : 'API key (optional)'} className="w-56" />}
        <Button variant="primary" disabled={!dirty} onClick={() => void save()}>
          Save
        </Button>
        {!config.builtin && (
          <Button variant="ghost" onClick={() => void invoke('providers:delete', config.id).then(() => qc.invalidateQueries({ queryKey: keys.providerConfigs }))}>
            <Trash className="size-4" />
          </Button>
        )}
      </div>
      {config.kind === 'unsloth' && status?.state !== 'online' && (
        <div className="mt-2 flex items-center gap-2 text-[12.5px] text-muted-foreground">
          {status?.state === 'offline' && (
            <Button size="sm" variant="outline" onClick={() => void invoke('providers:startUnsloth').then(() => toast('Starting Unsloth Studio…', { description: 'This can take a minute the first time.' }))}>
              Start Unsloth Studio
            </Button>
          )}
          <span>Create an API key in Unsloth Studio → Settings → API, then paste it here.</span>
        </div>
      )}
      {config.kind === 'lmstudio' && status?.state === 'offline' && <div className="mt-2 text-[12.5px] text-muted-foreground">In LM Studio open the Developer tab and start the server on port 1234.</div>}
    </div>
  );
}

function ApiServerCard() {
  const qc = useQueryClient();
  const { data: s } = useSettings();
  const update = useUpdateSettings();
  const { data: status } = useApiServerStatus();
  if (!s) return null;
  const refresh = () => void qc.invalidateQueries({ queryKey: ['api-server'] });
  const change = (patch: AppSettingsPatch) => update.mutate(patch, { onSuccess: () => window.setTimeout(refresh, 400) });
  const portState = (port: number) => status?.listeners.find((l) => l.port === port);
  const portNote = (port: number) => {
    if (!s.apiServer || !port) return null;
    const l = portState(port);
    if (!l) return <span className="text-muted-foreground">Starting…</span>;
    return l.state === 'listening' ? <span className="text-success">Listening on 127.0.0.1:{port}</span> : <span className="text-danger">{l.message}</span>;
  };
  return (
    <Card
      title="Local API server"
      description="Let other apps on this computer use the models you have in Cellar. They find it the way they find Ollama or LM Studio, so apps that scan for those (or offer an OpenAI-compatible URL) see your models without setup."
    >
      <Field label="Share my models with other apps" description="Listens on this computer only (never the network) and loads a model on demand when an app asks for it. Only models Cellar runs itself are shared, not ones from a running Ollama or LM Studio.">
        <Switch checked={s.apiServer} onCheckedChange={(v) => change({ apiServer: v })} />
      </Field>
      <Field label="Ollama port" description={<>Apps that look for Ollama use 11434. Set 0 to skip. {portNote(s.apiServerOllamaPort)}</>}>
        <NumberInput value={s.apiServerOllamaPort} min={0} max={65535} onChange={(v) => change({ apiServerOllamaPort: v ?? 0 })} />
      </Field>
      <Field label="LM Studio port" description={<>Apps that look for LM Studio use 1234. Set 0 to skip. {portNote(s.apiServerLmStudioPort)}</>}>
        <NumberInput value={s.apiServerLmStudioPort} min={0} max={65535} onChange={(v) => change({ apiServerLmStudioPort: v ?? 0 })} />
      </Field>
      <div className="py-3 text-[12.5px] text-muted-foreground">
        For an app with an “OpenAI-compatible” setting, use <code className="font-mono">http://127.0.0.1:{s.apiServerOllamaPort || s.apiServerLmStudioPort || 11434}/v1</code> with any API key. If Ollama or LM Studio is running itself, it keeps its port and that port shows as busy here.
      </div>
    </Card>
  );
}

function Connections() {
  const qc = useQueryClient();
  const { data: configs = [] } = useProviderConfigs();
  const { data: statuses = [] } = useProviders();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: '', baseUrl: 'http://127.0.0.1:8000', apiKey: '' });
  return (
    <>
    <ApiServerCard />
    <Card
      title="Connections"
      description="Cellar talks to these apps over their local APIs. Models from every running connection appear in the model picker."
      actions={
        <Button size="sm" variant="ghost" onClick={() => void invoke('providers:status', true).then((s) => qc.setQueryData(keys.providers, s))}>
          <RefreshCw className="size-3.5" /> Check again
        </Button>
      }
    >
      {configs.map((c) => (
        <ConnectionRow key={c.id} config={c} status={statuses.find((s) => s.id === c.id)} />
      ))}
      <div className="py-4">
        {adding ? (
          <div className="space-y-2">
            <div className="text-[13.5px] font-medium">Add an OpenAI-compatible server</div>
            <div className="flex gap-2">
              <Input placeholder="Name (e.g. vLLM)" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className="w-48" />
              <Input placeholder="http://127.0.0.1:8000" value={draft.baseUrl} onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })} className="flex-1" />
              <Input type="password" placeholder="API key (optional)" value={draft.apiKey} onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })} className="w-48" />
            </div>
            <div className="flex gap-2">
              <Button
                variant="primary"
                onClick={async () => {
                  try {
                    await invoke('providers:save', { kind: 'openai', name: draft.name, baseUrl: draft.baseUrl, apiKey: draft.apiKey || undefined, enabled: true });
                    setAdding(false);
                    setDraft({ name: '', baseUrl: 'http://127.0.0.1:8000', apiKey: '' });
                    await qc.invalidateQueries({ queryKey: keys.providerConfigs });
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : String(err));
                  }
                }}
              >
                Add connection
              </Button>
              <Button variant="ghost" onClick={() => setAdding(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            <Plus className="size-3.5" /> Add OpenAI-compatible server
          </Button>
        )}
      </div>
    </Card>
    </>
  );
}

function Hardware() {
  const qc = useQueryClient();
  const { data: hw, isFetching } = useHardware();
  return (
    <Card
      title="This computer"
      actions={
        <Button size="sm" variant="ghost" onClick={() => void invoke('system:hardware', true).then((h) => qc.setQueryData(keys.hardware, h))}>
          <RefreshCw className={cn('size-3.5', isFetching && 'animate-spin')} /> Refresh
        </Button>
      }
    >
      {!hw ? (
        <div className="py-4">
          <Spinner />
        </div>
      ) : (
        <>
          {hw.gpus.length === 0 && <Field label="GPU">No dedicated GPU detected</Field>}
          {hw.gpus.map((g) => (
            <Field key={g.index} label={`GPU ${g.index}`} description={[g.driverVersion && `Driver ${g.driverVersion}`, g.computeCapability && `Compute ${g.computeCapability}`].filter(Boolean).join(' · ')}>
              <div className="text-right text-[13px]">
                <div>{g.name}</div>
                <div className="text-muted-foreground">
                  {formatBytes(g.vramTotalBytes)} VRAM{g.vramFreeBytes !== undefined ? ` · ${formatBytes(g.vramFreeBytes)} free` : ''}
                </div>
              </div>
            </Field>
          ))}
          <Field label="CPU">
            <span className="text-[13px]">
              {hw.cpu.brand} · {hw.cpu.physicalCores} cores / {hw.cpu.threads} threads
            </span>
          </Field>
          <Field label="Memory">
            <span className="text-[13px]">
              {formatBytes(hw.ramTotalBytes)} · {formatBytes(hw.ramFreeBytes)} available
            </span>
          </Field>
          <Field label="System">
            <span className="text-[13px]">{hw.os}</span>
          </Field>
        </>
      )}
    </Card>
  );
}

function DataSection() {
  const { data: info } = useAppInfo();
  const qc = useQueryClient();
  const navigate = useNavigate();
  return (
    <>
      <Card title="Where your data lives" description="Everything stays on this computer. Cellar never sends your chats anywhere.">
        {info && (
          <>
            <Field label="Chats, projects and settings" description={info.userDataDir}>
              <Button size="sm" variant="outline" onClick={() => void invoke('system:showInFolder', info.userDataDir)}>
                Open
              </Button>
            </Field>
            <Field label="Downloaded models" description={info.modelsDir}>
              <Button size="sm" variant="outline" onClick={() => void invoke('system:showInFolder', info.modelsDir)}>
                Open
              </Button>
            </Field>
            <Field label="Logs" description={info.logsDir}>
              <Button size="sm" variant="outline" onClick={() => void invoke('system:showInFolder', info.logsDir)}>
                Open
              </Button>
            </Field>
          </>
        )}
      </Card>
      <Card title="Danger zone">
        <Field label="Delete all chats" description="Removes every conversation and its artifacts. Projects and models are kept.">
          <Button
            variant="danger"
            onClick={async () => {
              if (!window.confirm('Delete all chats? This cannot be undone.')) return;
              const all = await invoke('chat:list', { limit: 100_000 });
              await invoke('chat:delete', all.map((c) => c.id));
              await qc.invalidateQueries();
              toast.success('All chats deleted');
              void navigate({ to: '/' });
            }}
          >
            Delete all chats
          </Button>
        </Field>
      </Card>
    </>
  );
}

const SHORTCUTS: Array<[string, string]> = [
  ['Quick entry (anywhere, changeable in General)', 'Alt+Shift+Space'],
  ['New chat', 'Ctrl+N'],
  ['New incognito chat', 'Ctrl+Shift+N'],
  ['Search', 'Ctrl+K'],
  ['Toggle sidebar', 'Ctrl+B'],
  ['Settings', 'Ctrl+,'],
  ['My models', 'Ctrl+Shift+M'],
  ['Discover models', 'Ctrl+Shift+D'],
  ['Stop generating', 'Esc'],
  ['New line in message', 'Shift+Enter'],
  ['Zoom in / out / reset', 'Ctrl+= / Ctrl+- / Ctrl+0'],
];

function UpdateStatus() {
  const { data: info } = useAppInfo();
  const { data: update } = useUpdateState();
  const check = useCheckForUpdates();
  const install = useInstallUpdate();
  const settings = useSettings();
  const updateSettings = useUpdateSettings();

  if (info?.isDev) {
    return <p className="text-[12.5px] text-muted-foreground">Auto-update only runs in packaged builds.</p>;
  }

  const stage = update?.stage ?? 'idle';
  const busy = stage === 'checking' || check.isPending;

  return (
    <div className="space-y-3">
      <Field label="Check for updates automatically" description="Every few hours, in the background. Manual checks below always run either way.">
        <Switch checked={settings.data?.autoUpdateCheck ?? true} onCheckedChange={(v) => updateSettings.mutate({ autoUpdateCheck: v })} />
      </Field>
      <div className="flex items-center gap-3">
        <Button variant="secondary" size="sm" disabled={busy || stage === 'downloading'} onClick={() => check.mutate()}>
          {busy ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
          Check for updates
        </Button>
        {stage === 'downloaded' && (
          <Button size="sm" onClick={() => install.mutate()}>
            Restart to update to {update?.version}
          </Button>
        )}
      </div>
      {stage === 'downloading' && (
        <div className="space-y-1.5">
          <Progress value={update?.total ? ((update.transferred ?? 0) / update.total) * 100 : 0} />
          <div className="text-[12px] text-muted-foreground">
            Downloading {update?.version ? `version ${update.version}` : 'update'}
            {update?.total ? ` · ${formatBytes(update.transferred ?? 0)} / ${formatBytes(update.total)}` : ''}
          </div>
        </div>
      )}
      {stage === 'not-available' && <p className="text-[12.5px] text-muted-foreground">You're up to date{update?.checkedAt ? ` · checked ${new Date(update.checkedAt).toLocaleTimeString()}` : ''}.</p>}
      {stage === 'error' && <p className="text-[12.5px] text-red-500">Update check failed: {update?.error}</p>}
    </div>
  );
}

function About() {
  const { data: info } = useAppInfo();
  return (
    <>
      <Card>
        <div className="flex items-center gap-4 py-5">
          <CellarMark className="size-12" />
          <div>
            <div className="font-serif text-[24px]">Cellar</div>
            <div className="text-[13px] text-muted-foreground">
              Version {info?.version} {info?.isDev ? '· development build' : ''}
            </div>
          </div>
        </div>
        <p className="py-4 text-[13.5px] leading-relaxed text-muted-foreground">
          A Claude Desktop-style home for local models. Chat, Cowork and Code run on llama.cpp, Ollama, LM Studio, Unsloth Studio or any OpenAI-compatible server, with skills, connectors, plugins, memory, scheduled tasks and voice dictation.
        </p>
      </Card>
      <Card title="Updates">
        <div className="py-3">
          <UpdateStatus />
        </div>
      </Card>
    </>
  );
}

/** Searchable rows beyond the generated index: each section itself, and the shortcut list. */
const SECTION_LABELS: Record<string, string> = Object.fromEntries(SECTIONS.map((s) => [s.id, s.label]));
const PREPARED = prepare(
  [
    ...SECTIONS.map((s): SettingsIndexEntry => ({ section: s.id, kind: 'section', label: s.label })),
    ...SETTINGS_INDEX,
    ...SHORTCUTS.map(([label, keysText]): SettingsIndexEntry => ({ section: 'shortcuts', kind: 'setting', card: 'Keyboard shortcuts', label, description: keysText })),
  ],
  SECTION_LABELS,
);

function Highlighted({ text, ranges }: { text: string; ranges: Array<[number, number]> }) {
  if (!ranges.length) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  ranges.forEach(([a, b], i) => {
    if (a > at) out.push(text.slice(at, a));
    out.push(
      <mark key={i} className="rounded-sm bg-transparent font-medium text-brand">
        {text.slice(a, b)}
      </mark>,
    );
    at = b;
  });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/** Scroll the matching row (or its card) into view and pulse it. Retries briefly while the section mounts and its data loads. */
function revealSetting(root: HTMLElement, hit: SettingsIndexEntry): () => void {
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cards = () => Array.from(root.querySelectorAll<HTMLElement>('[data-card]'));
  const find = (): HTMLElement | null => {
    if (root.dataset.section !== hit.section) return null;
    if (hit.kind === 'section') return root;
    if (hit.kind === 'card') return cards().find((c) => c.dataset.card === hit.label) ?? null;
    const row = Array.from(root.querySelectorAll<HTMLElement>('[data-setting]')).find(
      (el) => el.dataset.setting === hit.label && (!hit.card || el.closest<HTMLElement>('[data-card]')?.dataset.card === hit.card),
    );
    if (row) return row;
    // A conditional row that is not on screen right now (only shown when a switch is on, say) falls back to its card.
    return tries > 12 ? (cards().find((c) => c.dataset.card === hit.card) ?? null) : null;
  };
  const attempt = () => {
    const el = find();
    if (!el) {
      if (++tries < 25) timer = setTimeout(attempt, 60);
      return;
    }
    if (el === root) {
      root.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('settings-flash');
    void el.offsetWidth; // restart the animation when the same row is picked twice
    el.classList.add('settings-flash');
    setTimeout(() => el.classList.remove('settings-flash'), 1900);
  };
  timer = setTimeout(attempt, 40);
  return () => timer && clearTimeout(timer);
}

export function SettingsPage() {
  const { section } = useParams({ from: '/settings/$section' });
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const cancelReveal = useRef<(() => void) | undefined>(undefined);
  const hits = useMemo(() => searchSettings(query, PREPARED), [query]);
  useEffect(() => setActive(0), [query]);
  useEffect(() => () => cancelReveal.current?.(), []);

  // "/" or Ctrl+F anywhere on the page jumps to the search box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      if ((e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pick = (hit: SettingsHit) => {
    setOpen(false);
    void navigate({ to: '/settings/$section', params: { section: hit.entry.section } });
    cancelReveal.current?.();
    if (scrollRef.current) cancelReveal.current = revealSetting(scrollRef.current, hit.entry);
  };

  const showResults = open && query.trim().length > 0;
  const content: Record<string, ReactNode> = {
    general: <General />,
    usage: <Usage />,
    appearance: <Appearance />,
    cowork: <Cowork />,
    code: <Code />,
    voice: <Voice />,
    models: <Models />,
    engines: <Engines />,
    connections: <Connections />,
    hardware: <Hardware />,
    data: <DataSection />,
    shortcuts: (
      <Card title="Keyboard shortcuts">
        {SHORTCUTS.map(([label, keysText]) => (
          <Field key={label} label={label}>
            <span className="flex gap-1">
              {keysText.split(' / ').map((k) => (
                <Kbd key={k}>{k}</Kbd>
              ))}
            </span>
          </Field>
        ))}
      </Card>
    ),
    about: <About />,
  };
  return (
    <div className="flex h-full pt-9">
      <nav className="w-56 shrink-0 px-3 pt-6">
        <h1 className="mb-4 px-2 font-serif text-[26px]">Settings</h1>
        <div className="relative mb-3">
          <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
          <Input
            ref={inputRef}
            value={query}
            role="combobox"
            aria-expanded={showResults}
            aria-controls="settings-results"
            aria-activedescendant={showResults && hits[active] ? `settings-hit-${active}` : undefined}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setOpen(true);
                if (hits.length) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length);
              } else if (e.key === 'Enter' && showResults && hits[active]) {
                e.preventDefault();
                pick(hits[active]!);
              } else if (e.key === 'Escape') {
                if (query) setQuery('');
                else e.currentTarget.blur();
              }
            }}
            placeholder="Search settings…  ( / )"
            className="h-7 pr-7 pl-8 text-[13px]"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              className="absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
          {showResults && (
            <div
              id="settings-results"
              role="listbox"
              // Keep focus in the input while a result is clicked.
              onMouseDown={(e) => e.preventDefault()}
              className="absolute top-9 left-0 z-30 max-h-[min(70vh,520px)] w-[400px] overflow-y-auto rounded-xl border border-menu-border bg-menu p-1 text-foreground shadow-xl shadow-black/30 animate-fade-in"
            >
              {hits.length === 0 && <p className="px-3 py-4 text-[12.5px] text-muted-foreground">Nothing matches “{query.trim()}”. Try a shorter word, or something like “theme”, “gpu” or “shortcut”.</p>}
              {hits.map((h, i) => {
                const e = h.entry;
                const where = e.kind === 'section' ? 'Section' : [SECTION_LABELS[e.section], e.kind === 'setting' && e.card !== SECTION_LABELS[e.section] ? e.card : undefined].filter(Boolean).join(' › ');
                return (
                  <button
                    key={`${e.section}|${e.kind}|${e.card ?? ''}|${e.label}`}
                    id={`settings-hit-${i}`}
                    role="option"
                    aria-selected={i === active}
                    type="button"
                    onMouseEnter={() => setActive(i)}
                    onClick={() => pick(h)}
                    className={cn('block w-full rounded-lg px-3 py-1.5 text-left', i === active && 'bg-hover')}
                  >
                    <div className="truncate text-[13.5px]">
                      <Highlighted text={e.label} ranges={h.ranges} />
                    </div>
                    <div className="truncate text-[11.5px] text-muted-foreground">{where}</div>
                    {h.snippet && <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-muted-foreground/80">{h.snippet}</div>}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {SECTIONS.map((s) => (
          <Link
            key={s.id}
            to="/settings/$section"
            params={{ section: s.id }}
            className={cn('flex h-8 items-center rounded-md px-2.5 text-[14px] text-fg-2 hover:bg-hover hover:text-foreground', section === s.id && 'bg-selected text-foreground hover:bg-selected')}
          >
            {s.label}
          </Link>
        ))}
      </nav>
      <div ref={scrollRef} data-section={content[section] ? section : 'general'} className="min-w-0 flex-1 overflow-y-auto">
        <div className="max-w-[760px] px-8 pt-[70px] pb-16">{content[section] ?? content.general}</div>
      </div>
    </div>
  );
}
