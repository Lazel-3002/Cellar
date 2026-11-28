import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Check, ChevronDown, ChevronRight, Gauge, Square, Trash, X } from 'lucide-react';
import { toast } from 'sonner';
import { QUICK_MAX_TOKENS, type BenchLeaderboardRow, type BenchMode, type BenchResult, type BenchRun, type BenchSuiteId, type BenchSuiteInfo, type BenchSummary } from '@shared/types/bench';
import type { ThinkingLevel } from '@shared/types/chat';
import type { ModelRef } from '@shared/types/models';
import { Button, IconButton } from '@/components/ui/button';
import { Segmented, Switch } from '@/components/ui/form';
import { Progress, Spinner, Tip } from '@/components/ui/misc';
import { isChatCapable } from '@/lib/hooks';
import { invoke, onEvent } from '@/lib/ipc';
import { useModels } from '@/lib/queries';
import { cn, relativeTime } from '@/lib/utils';
import { useUi } from '@/stores/ui';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const refKey = (ref: ModelRef) => `${ref.providerId}::${ref.modelId}`;
const pct = (score: number | null | undefined) => (score === null || score === undefined ? '—' : `${Math.round(score * 100)}%`);
const SUITE_TITLE: Record<BenchSuiteId, string> = { reasoning: 'Reasoning', instructions: 'Instructions', coding: 'Coding', tools: 'Tool use', bugs: 'Bug hunting', speed: 'Speed' };
const GRADED: BenchSuiteId[] = ['reasoning', 'instructions', 'coding', 'tools', 'bugs'];
const LIMIT_CHOICES = [2048, 4096, 8192, 16_384, 32_768, 65_536];
const limitLabel = (n: number) => (n % 1024 === 0 ? `${n / 1024}k` : n.toLocaleString('en-US'));

/** Refetch benchmark queries whenever a run changes. */
function useBenchEvents(): void {
  const queryClient = useQueryClient();
  useEffect(
    () =>
      onEvent('bench:changed', () => {
        void queryClient.invalidateQueries({ queryKey: ['bench'] });
      }),
    [queryClient],
  );
}

function scoreTone(score: number | null | undefined): string {
  if (score === null || score === undefined) return 'text-muted-foreground';
  if (score >= 0.8) return 'text-success';
  if (score >= 0.5) return 'text-warning';
  return 'text-danger';
}

function SpeedCells({ summary }: { summary: BenchSummary }) {
  const s = summary.speed;
  return (
    <>
      <td className="px-3 py-2 text-right tabular-nums">{s.tokensPerSecond ? s.tokensPerSecond.toFixed(1) : '—'}</td>
      <td className="px-3 py-2 text-right tabular-nums">{s.promptTokensPerSecond ? Math.round(s.promptTokensPerSecond) : '—'}</td>
      <td className="px-3 py-2 text-right tabular-nums">{s.loadMs ? `${(s.loadMs / 1000).toFixed(1)} s` : '—'}</td>
      <td className="px-3 py-2 text-right tabular-nums">{s.gpuMiB ? `${(s.gpuMiB / 1024).toFixed(1)} GB` : '—'}</td>
    </>
  );
}

function Leaderboard({ rows }: { rows: BenchLeaderboardRow[] }) {
  if (!rows.length) {
    return <div className="rounded-xl border border-dashed border-divider px-5 py-8 text-center text-[13.5px] text-muted-foreground">No finished runs yet. Start one below — the leaderboard fills in as models finish.</div>;
  }
  return (
    <div className="overflow-x-auto rounded-xl border border-divider">
      <table className="w-full text-[13px]" data-testid="bench-leaderboard">
        <thead className="bg-hover/60 text-[12px] text-muted-foreground">
          <tr>
            <th className="px-3 py-2 text-left font-medium">Model</th>
            <th className="px-3 py-2 text-right font-medium">Overall</th>
            {GRADED.map((s) => (
              <th key={s} className="px-3 py-2 text-right font-medium">
                {SUITE_TITLE[s]}
              </th>
            ))}
            <th className="px-3 py-2 text-right font-medium">
              <Tip label="Tokens written per second (median)">
                <span>Writes</span>
              </Tip>
            </th>
            <th className="px-3 py-2 text-right font-medium">
              <Tip label="Prompt tokens read per second (median)">
                <span>Reads</span>
              </Tip>
            </th>
            <th className="px-3 py-2 text-right font-medium">Load</th>
            <th className="px-3 py-2 text-right font-medium">GPU</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={`${refKey(row.model)}-${row.thinking}-${row.maxTokens ?? ''}`} className="border-t border-divider">
              <td className="px-3 py-2">
                <Link to="/benchmark/$runId" params={{ runId: row.runId }} className="text-foreground hover:underline">
                  <span className="mr-2 text-muted-foreground tabular-nums">{i + 1}.</span>
                  {row.modelName}
                </Link>
                <span className="ml-2 text-[11.5px] text-muted-foreground">
                  thinking {row.thinking}{row.maxTokens ? ` · ${limitLabel(row.maxTokens)} limit` : ''} · ×{row.repeats}
                </span>
              </td>
              <td className={cn('px-3 py-2 text-right font-medium tabular-nums', scoreTone(row.summary.overall))}>{pct(row.summary.overall)}</td>
              {GRADED.map((s) => {
                const suite = row.summary.suites.find((x) => x.suite === s);
                return (
                  <td key={s} className={cn('px-3 py-2 text-right tabular-nums', scoreTone(suite?.score))}>
                    {suite ? (
                      <Tip label={`${suite.passed} of ${suite.total} passed${suite.inconsistent ? ` · ${suite.inconsistent} task${suite.inconsistent === 1 ? '' : 's'} passed only sometimes` : ''}`}>
                        <span>{pct(suite.score)}</span>
                      </Tip>
                    ) : (
                      '—'
                    )}
                  </td>
                );
              })}
              <SpeedCells summary={row.summary} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NewRun({ suites }: { suites: BenchSuiteInfo[] }) {
  const navigate = useNavigate();
  const { data: models = [] } = useModels();
  const chatModels = useMemo(() => models.filter(isChatCapable), [models]);
  const [picked, setPicked] = useState<string[]>([]);
  const [mode, setMode] = useState<BenchMode>('quick');
  const [chosenSuites, setChosenSuites] = useState<BenchSuiteId[]>(['speed', 'reasoning', 'instructions', 'coding', 'tools', 'bugs']);
  const [repeats, setRepeats] = useState('1');
  const [thinkingOn, setThinkingOn] = useState(true);
  const [effort, setEffort] = useState<ThinkingLevel>('medium');
  const thinking: ThinkingLevel = thinkingOn ? effort : 'off';
  const [tokenLimit, setTokenLimit] = useState('default');
  const [fresh, setFresh] = useState(false);
  const [busy, setBusy] = useState(false);

  const count = (s: BenchSuiteInfo) => (mode === 'quick' ? s.quickTaskCount : s.taskCount);
  const taskCount = suites.filter((s) => chosenSuites.includes(s.id)).reduce((sum, s) => sum + count(s) * (s.measureOnly ? 1 : Number(repeats)), 0);
  const toggle = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

  const start = async () => {
    setBusy(true);
    try {
      const refs = picked.map((key) => chatModels.find((m) => refKey(m.ref) === key)!.ref);
      const ids = await invoke('bench:start', { mode, models: refs, suites: chosenSuites, repeats: Number(repeats), thinking, maxTokens: thinkingOn && tokenLimit !== 'default' ? Number(tokenLimit) : null, seed: fresh ? `fresh-${Date.now()}` : null });
      toast.success(ids.length === 1 ? 'Benchmark started' : `${ids.length} runs queued, one model after another`);
      void navigate({ to: '/benchmark/$runId', params: { runId: ids[0] } });
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-divider p-4" data-testid="bench-new-run">
      <div className="mb-3 text-[14px] font-medium text-foreground">New run</div>
      <div className="grid gap-5 md:grid-cols-2">
        <div>
          <div className="mb-1.5 text-[12.5px] text-muted-foreground">Models (each runs on its own, one after another)</div>
          <div className="max-h-[220px] overflow-y-auto rounded-lg border border-divider">
            {chatModels.length === 0 && <div className="px-3 py-2 text-[13px] text-muted-foreground">No chat models found.</div>}
            {chatModels.map((m) => {
              const key = refKey(m.ref);
              const on = picked.includes(key);
              return (
                <button key={key} onClick={() => setPicked((p) => toggle(p, key))} className={cn('flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-hover', on && 'bg-brand/8')}>
                  <span className={cn('flex size-4 items-center justify-center rounded border', on ? 'border-brand bg-brand text-white' : 'border-divider')}>{on && <Check className="size-3" />}</span>
                  <span className="flex-1 truncate text-foreground">{m.displayName}</span>
                  <span className="text-[11.5px] text-muted-foreground">{m.providerName}</span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="space-y-4">
          <div>
            <div className="mb-1.5 text-[12.5px] text-muted-foreground">Suites</div>
            <div className="space-y-1.5">
              {suites.map((s) => (
                <label key={s.id} className="flex cursor-pointer items-start gap-2 text-[13px]">
                  <input type="checkbox" className="mt-0.5 size-4 accent-[var(--brand)]" checked={chosenSuites.includes(s.id)} onChange={() => setChosenSuites((c) => toggle(c, s.id))} />
                  <span>
                    <span className="text-foreground">{s.title}</span>
                    <span className="text-muted-foreground"> · {count(s)} tasks</span>
                    <span className="block text-[11.5px] leading-snug text-muted-foreground">{s.description}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <div>
              <div className="mb-1 text-[12.5px] text-muted-foreground">Length</div>
              <Segmented size="sm" value={mode} onChange={setMode} options={[{ value: 'quick', label: 'Quick' }, { value: 'full', label: 'Full' }]} />
            </div>
            <div>
              <div className="mb-1 text-[12.5px] text-muted-foreground">Repeats</div>
              <Segmented size="sm" value={repeats} onChange={setRepeats} options={['1', '2', '3', '5'].map((v) => ({ value: v, label: `×${v}` }))} />
            </div>
            <div>
              <div className="mb-1 text-[12.5px] text-muted-foreground">Thinking</div>
              <Segmented size="sm" value={thinkingOn ? 'on' : 'off'} onChange={(v) => setThinkingOn(v === 'on')} options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} />
            </div>
            {thinkingOn && (
              <div title="Only models with an effort setting use this; on/off-only models just think.">
                <div className="mb-1 text-[12.5px] text-muted-foreground">Effort</div>
                <Segmented size="sm" value={effort} onChange={(v) => setEffort(v as ThinkingLevel)} options={[{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }]} />
              </div>
            )}
            {thinkingOn && (
              <div title="The most tokens one reply may use, thinking and answer together. A model that thinks past it is cut off and fails the task. Default: each task's usual limit (Quick: 4,096).">
                <div className="mb-1 text-[12.5px] text-muted-foreground">Thinking token limit</div>
                <Segmented size="sm" value={tokenLimit} onChange={setTokenLimit} options={[{ value: 'default', label: 'Default' }, ...LIMIT_CHOICES.map((n) => ({ value: String(n), label: limitLabel(n) }))]} />
              </div>
            )}
            <div>
              <div className="mb-1 text-[12.5px] text-muted-foreground">Fresh tasks</div>
              <Switch checked={fresh} onCheckedChange={setFresh} />
            </div>
          </div>
          <div className="text-[11.5px] leading-snug text-muted-foreground">
            {mode === 'quick' ? `Quick: the first of the Full tasks, answers up to ${QUICK_MAX_TOKENS.toLocaleString('en-US')} tokens — a first look, usually 10–20 minutes. ` : 'Full: every task, answers up to 16,384 tokens — can take an hour or more per model; good overnight. '}
            {fresh ? 'New tasks from a new seed: good for checking a result holds, but not counted on the leaderboard.' : 'The fixed benchmark tasks, so results compare across models on the leaderboard.'} {taskCount} task runs per model.
          </div>
        </div>
      </div>
      <div className="mt-4 flex justify-end">
        <Button variant="primary" onClick={() => void start()} disabled={busy || !picked.length || !chosenSuites.length} data-testid="bench-start">
          {busy ? <Spinner className="size-3.5" /> : <Gauge className="size-4" />}
          Run {picked.length > 1 ? `${picked.length} models` : 'benchmark'}
        </Button>
      </div>
    </div>
  );
}

const STATUS_LABEL: Record<BenchRun['status'], string> = { queued: 'Waiting', running: 'Running', done: 'Done', stopped: 'Stopped', error: 'Failed' };

function RunRow({ run }: { run: BenchRun }) {
  const active = run.status === 'running' || run.status === 'queued';
  return (
    <Link to="/benchmark/$runId" params={{ runId: run.id }} className="flex items-center gap-3 border-t border-divider px-3 py-2 text-[13px] first:border-t-0 hover:bg-hover">
      <span className="flex-1 truncate text-foreground">{run.modelName}</span>
      <span className="w-40 truncate text-[12px] text-muted-foreground">{run.settings.suites.map((s) => SUITE_TITLE[s]).join(', ')}</span>
      {active ? (
        <span className="flex w-36 items-center gap-2">
          <Progress value={run.total ? (run.done / run.total) * 100 : 0} className="h-1 flex-1" />
          <span className="text-[12px] tabular-nums text-muted-foreground">
            {run.done}/{run.total}
          </span>
        </span>
      ) : (
        <span className={cn('w-36 text-right tabular-nums', scoreTone(run.summary?.overall))}>{run.status === 'done' ? pct(run.summary?.overall) : STATUS_LABEL[run.status]}</span>
      )}
      <span className="w-24 text-right text-[12px] text-muted-foreground">{relativeTime(run.createdAt)}</span>
    </Link>
  );
}

export function BenchmarkHomePage() {
  useBenchEvents();
  const setIncognito = useUi((s) => s.setIncognito);
  useEffect(() => setIncognito(false), [setIncognito]);
  const { data: suites = [] } = useQuery({ queryKey: ['bench', 'suites'], queryFn: () => invoke('bench:suites'), staleTime: Infinity });
  const [boardMode, setBoardMode] = useState<BenchMode>('quick');
  const { data: board = [] } = useQuery({ queryKey: ['bench', 'leaderboard', boardMode], queryFn: () => invoke('bench:leaderboard', boardMode) });
  const { data: runs = [] } = useQuery({ queryKey: ['bench', 'runs'], queryFn: () => invoke('bench:runs') });

  return (
    <div className="h-full overflow-y-auto px-6 pt-9" data-testid="bench-home">
      <div className="mx-auto w-full max-w-[980px] pt-6 pb-16">
        <h1 className="mb-1.5 font-serif text-[30px] leading-tight text-foreground">Benchmark</h1>
        <p className="mb-6 max-w-[640px] text-[14px] leading-relaxed text-muted-foreground">
          The models on this computer on the same tasks, graded by code: maths from Cellar’s own solvers, puzzles with exactly one answer, rules a reply must keep — and how fast each one runs on your hardware.
        </p>
        <div className="mb-2 flex items-center justify-between">
          <div className="text-[13px] font-medium text-foreground">Leaderboard</div>
          <Segmented size="sm" value={boardMode} onChange={setBoardMode} options={[{ value: 'quick', label: 'Quick' }, { value: 'full', label: 'Full' }]} />
        </div>
        <Leaderboard rows={board} />
        <div className="mt-6">
          <NewRun suites={suites} />
        </div>
        {runs.length > 0 && (
          <div className="mt-6">
            <div className="mb-2 text-[13px] font-medium text-foreground">Runs</div>
            <div className="rounded-xl border border-divider">
              {runs.map((run) => (
                <RunRow key={run.id} run={run} />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ResultRow({ result }: { result: BenchResult }) {
  const [open, setOpen] = useState(false);
  const measured = result.score === null;
  return (
    <div className="border-t border-divider first:border-t-0">
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] hover:bg-hover" data-testid="bench-result">
        {open ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
        {measured ? <Gauge className="size-3.5 text-muted-foreground" /> : result.passed ? <Check className="size-3.5 text-success" /> : <X className="size-3.5 text-danger" />}
        <span className="flex-1 truncate text-foreground">{result.title}</span>
        {result.repeat > 1 && <span className="text-[11.5px] text-muted-foreground">repeat {result.repeat}</span>}
        <span className="w-16 text-right text-[12px] tabular-nums text-muted-foreground">{result.seconds.toFixed(1)} s</span>
        <span className="w-20 text-right text-[12px] tabular-nums text-muted-foreground">{result.tokensPerSecond ? `${result.tokensPerSecond.toFixed(1)} tok/s` : ''}</span>
      </button>
      {open && (
        <div className="space-y-3 bg-hover/40 px-9 py-3 text-[12.5px]">
          <div className={cn('font-medium', measured ? 'text-foreground' : result.passed ? 'text-success' : 'text-danger')}>{result.detail.verdict}</div>
          {result.detail.error && <div className="text-danger">{result.detail.error}</div>}
          {result.detail.expected && (
            <div>
              <div className="mb-0.5 text-muted-foreground">Expected</div>
              <div className="text-foreground">{result.detail.expected}</div>
            </div>
          )}
          {result.detail.prompt && <Block label="Task" text={result.detail.prompt} />}
          {result.detail.reasoning && <Block label="Thinking" text={result.detail.reasoning} muted />}
          {result.detail.output && <Block label="Reply" text={result.detail.output} />}
        </div>
      )}
    </div>
  );
}

function Block({ label, text, muted }: { label: string; text: string; muted?: boolean }) {
  return (
    <div>
      <div className="mb-0.5 text-muted-foreground">{label}</div>
      <pre className={cn('max-h-[320px] overflow-auto whitespace-pre-wrap rounded-md border border-divider bg-background px-3 py-2 font-sans text-[12.5px] leading-relaxed', muted ? 'text-muted-foreground' : 'text-foreground')}>{text}</pre>
    </div>
  );
}

export function BenchmarkRunPage() {
  useBenchEvents();
  const navigate = useNavigate();
  const { runId } = useParams({ from: '/benchmark/$runId' });
  const { data, error } = useQuery({ queryKey: ['bench', 'run', runId], queryFn: () => invoke('bench:run', runId) });
  if (error) return <div className="px-6 pt-16 text-center text-[13.5px] text-muted-foreground">{errorText(error)}</div>;
  if (!data) return null;
  const { run, results } = data;
  const active = run.status === 'running' || run.status === 'queued';
  const summary = run.summary;

  return (
    <div className="h-full overflow-y-auto px-6 pt-9" data-testid="bench-run">
      <div className="mx-auto w-full max-w-[980px] pt-6 pb-16">
        <Link to="/benchmark" className="text-[12.5px] text-muted-foreground hover:underline">
          ← Benchmark
        </Link>
        <div className="mt-2 mb-1 flex items-center gap-3">
          <h1 className="flex-1 truncate font-serif text-[26px] leading-tight text-foreground">{run.modelName}</h1>
          {active ? (
            <Button variant="outline" size="sm" onClick={() => void invoke('bench:cancel', run.id)}>
              <Square className="size-3.5" /> Stop
            </Button>
          ) : (
            <IconButton
              label="Delete this run"
              onClick={() =>
                void invoke('bench:delete', run.id).then(() => {
                  void navigate({ to: '/benchmark' });
                })
              }
            >
              <Trash className="size-4" />
            </IconButton>
          )}
        </div>
        <div className="mb-5 text-[12.5px] text-muted-foreground">
          {STATUS_LABEL[run.status]} · {(run.settings.mode ?? 'full') === 'quick' ? 'Quick' : 'Full'} · {run.settings.suites.map((s) => SUITE_TITLE[s]).join(', ')} · ×{run.settings.repeats} · thinking {run.settings.thinking}{run.settings.maxTokens ? ` (${limitLabel(run.settings.maxTokens)} tokens)` : ''} · {run.settings.seed ? 'fresh tasks' : `benchmark v${run.version}`} · {relativeTime(run.createdAt)}
          {run.error && <span className="text-danger"> · {run.error}</span>}
        </div>
        {run.settings.sampling && <SamplingLine sampling={run.settings.sampling} />}

        {active && (
          <div className="mb-5 rounded-xl border border-divider px-4 py-3" data-testid="bench-progress">
            <div className="mb-2 flex items-center gap-2 text-[13px] text-foreground">
              <Spinner className="size-3.5 text-brand" />
              <span className="flex-1 truncate">{run.status === 'queued' ? 'Waiting for the run before it…' : (run.current ?? 'Starting…')}</span>
              <span className="text-[12px] tabular-nums text-muted-foreground">
                {run.done} of {run.total}
              </span>
            </div>
            <Progress value={run.total ? (run.done / run.total) * 100 : 0} className="h-1" />
            <TimeLeft run={run} />
          </div>
        )}

        {summary && (
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Overall" value={pct(summary.overall)} tone={scoreTone(summary.overall)} />
            {summary.suites
              .filter((s) => s.score !== null)
              .map((s) => (
                <Stat key={s.suite} label={SUITE_TITLE[s.suite]} value={pct(s.score)} tone={scoreTone(s.score)} note={`${s.passed}/${s.total}${s.inconsistent ? ` · ${s.inconsistent} unsteady` : ''}`} />
              ))}
            <Stat label="Writes" value={summary.speed.tokensPerSecond ? `${summary.speed.tokensPerSecond.toFixed(1)} tok/s` : '—'} note={summary.speed.promptTokensPerSecond ? `reads ${Math.round(summary.speed.promptTokensPerSecond)} tok/s` : undefined} />
          </div>
        )}

        {run.settings.suites.map((suite) => {
          const rows = results.filter((r) => r.suite === suite);
          if (!rows.length) return null;
          return (
            <div key={suite} className="mb-5">
              <div className="mb-1.5 text-[13px] font-medium text-foreground">{SUITE_TITLE[suite]}</div>
              <div className="rounded-xl border border-divider">
                {rows.map((r) => (
                  <ResultRow key={r.id} result={r} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** "About N min left" from the pace so far; tasks vary a lot, so only after a few are done. */
function TimeLeft({ run }: { run: BenchRun }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  if (run.status !== 'running' || !run.startedAt) return null;
  const elapsed = now - run.startedAt;
  const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));
  const left = run.done >= 3 ? ((run.total - run.done) * elapsed) / run.done : null;
  return (
    <div className="mt-1.5 text-[11.5px] text-muted-foreground">
      {minutes(elapsed)} min so far{left !== null ? ` · about ${minutes(left)} min left at this pace` : ''}
    </div>
  );
}

const SAMPLING_LABEL: Record<string, string> = {
  temperature: 'temperature',
  topK: 'top-k',
  topP: 'top-p',
  minP: 'min-p',
  repeatPenalty: 'repeat',
  presencePenalty: 'presence',
  frequencyPenalty: 'frequency',
  dryMultiplier: 'DRY',
  xtcProbability: 'XTC p',
  xtcThreshold: 'XTC threshold',
  seed: 'seed',
};

/** The sampling the run used, from the model's preset — results only compare fairly with the same settings. */
function SamplingLine({ sampling }: { sampling: Record<string, number | string> }) {
  const { contextLength, ...rest } = sampling;
  const parts = Object.entries(rest).map(([k, v]) => `${SAMPLING_LABEL[k] ?? k} ${v}`);
  const context = typeof contextLength === 'number' ? `${Math.round(contextLength / 1024)}K context` : null;
  return (
    <div className="-mt-4 mb-5 text-[12px] text-muted-foreground" data-testid="bench-sampling">
      {parts.length ? `Sampling from this model’s preset: ${parts.join(' · ')}` : 'This model’s preset sets no sampling: the server’s defaults were used'}
      {context ? ` · ${context}` : ''}. Unset values use the server’s defaults.
    </div>
  );
}

function Stat({ label, value, tone, note }: { label: string; value: string; tone?: string; note?: string }) {
  return (
    <div className="rounded-xl border border-divider px-4 py-3">
      <div className="text-[12px] text-muted-foreground">{label}</div>
      <div className={cn('mt-0.5 text-[22px] font-medium tabular-nums', tone ?? 'text-foreground')}>{value}</div>
      {note && <div className="text-[11.5px] text-muted-foreground">{note}</div>}
    </div>
  );
}
