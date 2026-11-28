import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { ChevronRight, FlaskConical, FolderOpen, Square, Trash } from 'lucide-react';
import { toast } from 'sonner';
import type { ModelEntry } from '@shared/types/models';
import type { TrainDatasetCheck, TrainPreset, TrainRun, TrainStatus } from '@shared/types/train';
import { Button, IconButton } from '@/components/ui/button';
import { Input, Segmented, Select, Switch } from '@/components/ui/form';
import { Badge, Progress, Spinner } from '@/components/ui/misc';
import { invoke, onEvent } from '@/lib/ipc';
import { useModels } from '@/lib/queries';
import { cn, formatBytes, relativeTime } from '@/lib/utils';
import { useUi } from '@/stores/ui';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const ACTIVE: TrainRun['state'][] = ['queued', 'preparing', 'downloading', 'training', 'converting'];
const STATE_LABEL: Record<TrainRun['state'], string> = {
  queued: 'Queued',
  preparing: 'Preparing',
  downloading: 'Downloading',
  training: 'Training',
  converting: 'Converting',
  done: 'Done',
  error: 'Failed',
  cancelled: 'Stopped',
};
const PRESET_INFO: Record<TrainPreset, string> = {
  quick: '1 pass over the data, small adapter (rank 8). For a first try.',
  balanced: '2 passes, rank 16. Good for most datasets of a few hundred examples.',
  careful: '3 passes at a lower learning rate. For small or subtle datasets; takes longest.',
};

/** Keeps the Train queries current from main's events. */
function useTrainEvents(): void {
  const qc = useQueryClient();
  useEffect(() => {
    const offStatus = onEvent('train:status', () => void qc.invalidateQueries({ queryKey: ['train', 'status'] }));
    const offRun = onEvent('train:run', (run) => {
      qc.setQueryData(['train', 'runs'], (runs: TrainRun[] | undefined) => (runs ? (runs.some((r) => r.id === run.id) ? runs.map((r) => (r.id === run.id ? run : r)) : [run, ...runs]) : runs));
      void qc.invalidateQueries({ queryKey: ['train', 'run', run.id] });
    });
    return () => {
      offStatus();
      offRun();
    };
  }, [qc]);
}

function StateBadge({ state }: { state: TrainRun['state'] }) {
  const tone = state === 'done' ? 'success' : state === 'error' ? 'danger' : ACTIVE.includes(state) ? 'brand' : 'default';
  return <Badge tone={tone}>{STATE_LABEL[state]}</Badge>;
}

function Setup({ status }: { status: TrainStatus }) {
  const installing = status.state === 'installing';
  const step = status.step ?? 0;
  const steps = status.steps ?? 6;
  return (
    <div className="rounded-xl border border-divider p-5" data-testid="train-setup">
      <div className="mb-1 text-[15px] font-medium text-foreground">Set up training</div>
      <p className="mb-4 max-w-[640px] text-[13.5px] leading-relaxed text-muted-foreground">
        Training needs its own Python with PyTorch and Unsloth. Nothing is downloaded until you press the button. It all goes into one folder, and <span className="text-foreground">Remove training</span> deletes it again.
      </p>
      <ul className="mb-4 space-y-1 text-[13px] text-muted-foreground">
        <li>· About <span className="text-foreground">5 GB</span> on disk (PyTorch with CUDA is most of it), plus each model you train on: a 4B model adds about 3.5 GB.</li>
        <li>· Needs an NVIDIA graphics card{status.gpu ? <> (found: <span className="text-foreground">{status.gpu}</span>)</> : null}. 8 GB trains models up to about 8B.</li>
        <li>· Setting up takes 5–15 minutes, mostly downloading.</li>
      </ul>
      {status.unsupported ? (
        <p className="text-[13px] text-danger">{status.unsupported}</p>
      ) : installing ? (
        <div>
          <div className="mb-1.5 flex items-center justify-between text-[13px]">
            <span className="flex items-center gap-2 text-foreground">
              <Spinner className="size-3.5" />
              {status.stage}
            </span>
            <span className="text-muted-foreground tabular-nums">
              {step}/{steps}
            </span>
          </div>
          <Progress value={(step / steps) * 100} />
          {!!status.log?.length && (
            <pre className="mt-3 max-h-[180px] overflow-y-auto rounded-lg bg-muted/50 p-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-muted-foreground">{status.log.slice(-12).join('\n')}</pre>
          )}
        </div>
      ) : (
        <>
          {status.state === 'error' && <p className="mb-3 text-[13px] whitespace-pre-wrap text-danger">{status.error}</p>}
          <Button variant="primary" onClick={() => void invoke('train:install').catch((e) => toast.error(errorText(e)))} data-testid="train-install">
            {status.state === 'error' ? 'Try again' : 'Set up training (about 5 GB)'}
          </Button>
        </>
      )}
    </div>
  );
}

const trainable = (m: ModelEntry) => m.providerKind === 'llamacpp' && !m.capabilities.embedding;
/** Rough parameter count in billions from the label ("4B", "8.2B", "26B-A4B"). */
const billions = (m: ModelEntry) => {
  const n = parseFloat((m.paramsLabel ?? '').replace(/[^0-9.]/g, ' ').trim().split(' ')[0] ?? '');
  return Number.isFinite(n) ? n : undefined;
};

function NewRun() {
  const navigate = useNavigate();
  const { data: models = [] } = useModels();
  const candidates = useMemo(() => models.filter(trainable), [models]);
  const [modelId, setModelId] = useState('');
  const [datasetPath, setDatasetPath] = useState('');
  const [check, setCheck] = useState<TrainDatasetCheck | null>(null);
  const [name, setName] = useState('');
  const [preset, setPreset] = useState<TrainPreset>('balanced');
  const [keepSkills, setKeepSkills] = useState(true);
  const [advanced, setAdvanced] = useState(false);
  const [trainRepo, setTrainRepo] = useState('');
  const [maxLength, setMaxLength] = useState('2048');
  const [busy, setBusy] = useState(false);
  const model = candidates.find((m) => m.ref.modelId === modelId);
  const size = model ? billions(model) : undefined;

  const pick = async () => {
    const path = await invoke('train:pickDataset');
    if (!path) return;
    setDatasetPath(path);
    setCheck(null);
    try {
      setCheck(await invoke('train:checkDataset', path));
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const start = async () => {
    if (!model || !datasetPath) return;
    setBusy(true);
    try {
      const run = await invoke('train:start', { name, modelId: model.ref.modelId, datasetPath, preset, keepSkills, trainRepo: trainRepo.trim() || undefined, maxLength: Number(maxLength) || 2048 });
      void navigate({ to: '/train/$runId', params: { runId: run.id } });
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-divider p-4" data-testid="train-new-run">
      <div className="mb-3 text-[14px] font-medium text-foreground">New adapter</div>
      <div className="grid gap-5 md:grid-cols-2">
        <div className="space-y-4">
          <div>
            <div className="mb-1.5 text-[12.5px] text-muted-foreground">Model to teach</div>
            <Select
              value={modelId}
              onChange={setModelId}
              placeholder="Choose a model"
              className="w-full"
              options={candidates.map((m) => ({ value: m.ref.modelId, label: `${m.displayName}${m.paramsLabel ? ` · ${m.paramsLabel}` : ''}${m.quant ? ` · ${m.quant}` : ''}` }))}
            />
            {size !== undefined && size > 9 && (
              <p className="mt-1.5 text-[12px] leading-relaxed text-warning">At about {size}B this model is likely too big to train on an 8 GB card. Models up to ~8B fit.</p>
            )}
          </div>
          <div>
            <div className="mb-1.5 text-[12.5px] text-muted-foreground">Examples (JSONL, one chat per line)</div>
            <div className="flex items-center gap-2">
              <Button variant="outline" onClick={() => void pick()}>
                <FolderOpen className="size-3.5" />
                Choose file…
              </Button>
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-muted-foreground">{datasetPath ? datasetPath.split(/[\\/]/).pop() : 'No file chosen'}</span>
            </div>
            {check && (
              <div className="mt-2 rounded-lg border border-divider p-2.5 text-[12.5px]">
                <div className="text-foreground">
                  {check.examples.toLocaleString('en-US')} examples · longest ≈ {check.longestTokens.toLocaleString('en-US')} tokens
                </div>
                {check.problems.map((p) => (
                  <div key={p} className="mt-1 text-warning">
                    {p}
                  </div>
                ))}
                {check.sample && (
                  <div className="mt-2 space-y-1 text-muted-foreground">
                    <div className="truncate">
                      <span className="text-foreground">User:</span> {check.sample.user}
                    </div>
                    <div className="line-clamp-2">
                      <span className="text-foreground">Answer:</span> {check.sample.assistant}
                    </div>
                  </div>
                )}
              </div>
            )}
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted-foreground">
              Each line: <code className="font-mono">{'{"messages":[{"role":"user","content":"…"},{"role":"assistant","content":"…"}]}'}</code>, or <code className="font-mono">{'{"prompt":"…","response":"…"}'}</code>.
            </p>
          </div>
        </div>
        <div className="space-y-4">
          <div>
            <div className="mb-1.5 text-[12.5px] text-muted-foreground">Name</div>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={model ? `${model.displayName} adapter` : 'My adapter'} />
          </div>
          <div>
            <div className="mb-1.5 text-[12.5px] text-muted-foreground">How hard to train</div>
            <Segmented value={preset} onChange={setPreset} options={[{ value: 'quick', label: 'Quick' }, { value: 'balanced', label: 'Balanced' }, { value: 'careful', label: 'Careful' }]} />
            <p className="mt-1.5 text-[12px] text-muted-foreground">{PRESET_INFO[preset]}</p>
          </div>
          <label className="flex items-start gap-3 text-[13px]">
            <Switch checked={keepSkills} onCheckedChange={setKeepSkills} />
            <span>
              <span className="text-foreground">Keep the model’s other skills</span>
              <span className="block text-[12px] leading-relaxed text-muted-foreground">
                The model first answers about 90 everyday questions, and those answers are trained on too. Without them, an adapter tends to use its new skill everywhere.
              </span>
            </span>
          </label>
          <button className="flex items-center gap-1 text-[12.5px] text-muted-foreground hover:text-foreground" onClick={() => setAdvanced((a) => !a)}>
            <ChevronRight className={cn('size-3.5 transition-transform', advanced && 'rotate-90')} />
            Advanced
          </button>
          {advanced && (
            <div className="space-y-3">
              <div>
                <div className="mb-1 text-[12.5px] text-muted-foreground">Original model on Hugging Face</div>
                <Input value={trainRepo} onChange={(e) => setTrainRepo(e.target.value)} placeholder="Found automatically, e.g. Qwen/Qwen3-4B-Instruct-2507" />
              </div>
              <div>
                <div className="mb-1 text-[12.5px] text-muted-foreground">Longest example, in tokens (longer ones are cut)</div>
                <Select value={maxLength} onChange={setMaxLength} options={['1024', '2048', '4096', '8192'].map((v) => ({ value: v, label: v }))} />
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="mt-4 flex items-center justify-end gap-3">
        <span className="text-[12px] text-muted-foreground">Chat models are unloaded while training runs.</span>
        <Button variant="primary" disabled={!model || !check || check.examples < 20 || busy} onClick={() => void start()} data-testid="train-start">
          {busy && <Spinner className="size-3.5 text-background" />}
          Start training
        </Button>
      </div>
    </div>
  );
}

function RunRow({ run }: { run: TrainRun }) {
  return (
    <Link to="/train/$runId" params={{ runId: run.id }} className="flex items-center gap-3 border-t border-divider px-3 py-2.5 text-[13px] first:border-t-0 hover:bg-hover">
      <span className="min-w-0 flex-1 truncate text-foreground">{run.name}</span>
      <span className="hidden truncate text-muted-foreground sm:inline">{run.modelName}</span>
      {ACTIVE.includes(run.state) && run.steps > 0 && <span className="text-muted-foreground tabular-nums">{Math.round((run.step / run.steps) * 100)}%</span>}
      <StateBadge state={run.state} />
      <span className="w-20 text-right text-[12px] text-muted-foreground">{relativeTime(run.createdAt)}</span>
    </Link>
  );
}

export function TrainHomePage() {
  useTrainEvents();
  const qc = useQueryClient();
  const setIncognito = useUi((s) => s.setIncognito);
  useEffect(() => setIncognito(false), [setIncognito]);
  const { data: status } = useQuery({ queryKey: ['train', 'status'], queryFn: () => invoke('train:status') });
  const { data: runs = [] } = useQuery({ queryKey: ['train', 'runs'], queryFn: () => invoke('train:runs') });
  const busy = runs.some((r) => ACTIVE.includes(r.state));

  const remove = async () => {
    if (!window.confirm(`Remove training? This deletes ${status?.sizeBytes ? formatBytes(status.sizeBytes) : 'the training folder'} (Python, PyTorch and downloaded training weights). Your adapters stay.`)) return;
    try {
      await invoke('train:remove');
      await qc.invalidateQueries({ queryKey: ['train', 'status'] });
      toast.success('Training removed');
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  return (
    <div className="h-full overflow-y-auto px-6 pt-9" data-testid="train-home">
      <div className="mx-auto w-full max-w-[980px] pt-6 pb-16">
        <h1 className="mb-1.5 font-serif text-[30px] leading-tight text-foreground">Train</h1>
        <p className="mb-6 max-w-[660px] text-[14px] leading-relaxed text-muted-foreground">
          Teach a local model something new from your own examples: a format, a style, a narrow task. Cellar trains a small LoRA adapter on your graphics card; the model stays as it is, and you switch the adapter on in its load settings.
        </p>
        {!status ? (
          <Spinner />
        ) : status.state !== 'ready' ? (
          <Setup status={status} />
        ) : (
          <>
            <NewRun />
            {runs.length > 0 && (
              <div className="mt-6">
                <div className="mb-2 text-[13px] font-medium text-foreground">Adapters</div>
                <div className="rounded-xl border border-divider">
                  {runs.map((run) => (
                    <RunRow key={run.id} run={run} />
                  ))}
                </div>
              </div>
            )}
            <div className="mt-6 flex items-center gap-3 text-[12px] text-muted-foreground">
              <span>
                Training is set up: Python {status.runtime?.python}, PyTorch {status.runtime?.torch}, Unsloth {status.runtime?.unsloth}
                {status.sizeBytes ? ` · ${formatBytes(status.sizeBytes)} on disk` : ''}.
              </span>
              <button className="text-muted-foreground underline underline-offset-2 hover:text-danger disabled:opacity-50" disabled={busy} onClick={() => void remove()} data-testid="train-remove">
                Remove training
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Training and validation loss over the steps, as two lines. */
function LossChart({ run }: { run: TrainRun }) {
  const train = run.losses.filter((p) => p.loss !== undefined);
  const val = run.losses.filter((p) => p.evalLoss !== undefined);
  if (train.length + val.length < 2) return <div className="flex h-[160px] items-center justify-center text-[12.5px] text-muted-foreground">The loss shows here once training has run a few steps.</div>;
  const W = 600;
  const H = 160;
  const maxStep = Math.max(run.steps, ...run.losses.map((p) => p.step), 1);
  const values = [...train.map((p) => p.loss!), ...val.map((p) => p.evalLoss!)];
  const top = Math.max(...values) * 1.05;
  const x = (s: number) => (s / maxStep) * (W - 8) + 4;
  const y = (v: number) => H - 6 - (v / top) * (H - 16);
  const path = (pts: Array<[number, number]>) => pts.map(([s, v], i) => `${i ? 'L' : 'M'}${x(s).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[160px] w-full" preserveAspectRatio="none" role="img" aria-label="Loss over training steps">
        <line x1={4} x2={W - 4} y1={H - 6} y2={H - 6} stroke="currentColor" className="text-divider" />
        {train.length > 1 && <path d={path(train.map((p) => [p.step, p.loss!]))} fill="none" stroke="var(--brand)" strokeWidth={2} vectorEffect="non-scaling-stroke" />}
        {val.length > 1 && <path d={path(val.map((p) => [p.step, p.evalLoss!]))} fill="none" stroke="currentColor" className="text-muted-foreground" strokeWidth={2} strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />}
      </svg>
      <div className="mt-1 flex gap-4 text-[11.5px] text-muted-foreground">
        <span>
          <span className="mr-1 inline-block h-0.5 w-3 bg-brand align-middle" />
          Training loss {train.length ? train[train.length - 1].loss!.toFixed(3) : ''}
        </span>
        {val.length > 0 && <span>- - Held-out loss {val[val.length - 1].evalLoss!.toFixed(3)} (lower is better; if it rises while training loss falls, the model is memorising)</span>}
      </div>
    </div>
  );
}

function eta(run: TrainRun): string | null {
  if (run.state !== 'training' || !run.steps || run.step < 3 || !run.trainingStartedAt) return null;
  const elapsed = (Date.now() - run.trainingStartedAt) / 1000;
  const perStep = elapsed / run.step;
  const left = Math.max(0, (run.steps - run.step) * perStep);
  return left < 60 ? 'under a minute left' : `about ${Math.round(left / 60)} min left`;
}

export function TrainRunPage() {
  useTrainEvents();
  const { runId } = useParams({ strict: false }) as { runId: string };
  const navigate = useNavigate();
  const openLoadSettings = useUi((s) => s.openLoadSettings);
  const { data } = useQuery({ queryKey: ['train', 'run', runId], queryFn: () => invoke('train:run', runId), refetchInterval: (q) => (q.state.data && ACTIVE.includes(q.state.data.run.state) ? 4000 : false) });
  const [showLog, setShowLog] = useState(false);
  if (!data) return <div className="flex h-full items-center justify-center"><Spinner /></div>;
  const { run, log } = data;
  const active = ACTIVE.includes(run.state);
  const percent = run.steps ? (run.step / run.steps) * 100 : 0;

  return (
    <div className="h-full overflow-y-auto px-6 pt-9" data-testid="train-run">
      <div className="mx-auto w-full max-w-[880px] pt-6 pb-16">
        <Link to="/train" className="mb-3 inline-flex items-center gap-1 text-[12.5px] text-muted-foreground hover:text-foreground">
          <FlaskConical className="size-3.5" /> Train
        </Link>
        <div className="mb-1 flex items-center gap-3">
          <h1 className="min-w-0 flex-1 truncate font-serif text-[26px] leading-tight text-foreground">{run.name}</h1>
          <StateBadge state={run.state} />
          {active ? (
            <Button variant="outline" onClick={() => void invoke('train:cancel', run.id)} data-testid="train-stop">
              <Square className="size-3.5" /> Stop
            </Button>
          ) : (
            <IconButton
              label="Delete this run"
              onClick={() => {
                if (!window.confirm('Delete this run? The adapter file in your models folder stays.')) return;
                void invoke('train:delete', run.id).then(() => navigate({ to: '/train' }), (e) => toast.error(errorText(e)));
              }}
            >
              <Trash className="size-4" />
            </IconButton>
          )}
        </div>
        <p className="mb-5 text-[13px] text-muted-foreground">
          {run.modelName} · {run.examples.toLocaleString('en-US')} examples{run.replayExamples ? ` + ${run.replayExamples} general answers` : ''} · {run.preset}
          {run.trainRepo ? ` · trained on ${run.trainRepo}` : ''}
        </p>

        {active && (
          <div className="mb-5 rounded-xl border border-divider p-4">
            <div className="mb-1.5 flex items-center justify-between text-[13px]">
              <span className="flex items-center gap-2 text-foreground">
                <Spinner className="size-3.5" />
                {run.message ?? STATE_LABEL[run.state]}
              </span>
              <span className="text-muted-foreground tabular-nums">
                {run.steps ? `step ${run.step}/${run.steps}` : ''}
                {eta(run) ? ` · ${eta(run)}` : ''}
              </span>
            </div>
            <Progress value={run.state === 'training' ? percent : run.state === 'converting' ? 100 : 3} />
          </div>
        )}

        {run.state === 'done' && run.adapterPath && (
          <div className="mb-5 rounded-xl border border-success/40 bg-success/5 p-4" data-testid="train-done">
            <div className="mb-1 text-[14px] font-medium text-foreground">Your adapter is ready</div>
            <p className="mb-3 text-[13px] leading-relaxed text-muted-foreground">
              {run.adapterPath.split(/[\\/]/).pop()} ({formatBytes(run.adapterBytes ?? 0)}) is in your models folder. Turn it on in {run.modelName}’s load settings, under Adapters.
            </p>
            <div className="flex gap-2">
              <Button variant="primary" onClick={() => openLoadSettings({ providerId: 'llamacpp', modelId: run.modelId })}>
                Open load settings
              </Button>
              <Button variant="outline" onClick={() => void invoke('system:showInFolder', run.adapterPath!)}>
                Show in folder
              </Button>
            </div>
          </div>
        )}
        {run.state === 'error' && <div className="mb-5 rounded-xl border border-danger/40 bg-danger/5 p-4 text-[13px] whitespace-pre-wrap text-foreground">{run.error}</div>}

        <div className="rounded-xl border border-divider p-4">
          <LossChart run={run} />
          <div className="mt-3 grid grid-cols-2 gap-3 text-[12.5px] sm:grid-cols-4">
            <Stat label="Steps" value={run.steps ? `${run.step}/${run.steps}` : '—'} />
            <Stat label="Pass over the data" value={run.epoch !== undefined ? run.epoch.toFixed(2) : '—'} />
            <Stat label="Graphics memory (peak)" value={run.peakGb ? `${run.peakGb.toFixed(2)} GB` : '—'} />
            <Stat label="Training time" value={run.trainSeconds ? `${Math.round(run.trainSeconds)} s` : run.startedAt && active ? relativeTime(run.startedAt) : '—'} />
          </div>
        </div>

        <button className="mt-4 flex items-center gap-1 text-[12.5px] text-muted-foreground hover:text-foreground" onClick={() => setShowLog((s) => !s)}>
          <ChevronRight className={cn('size-3.5 transition-transform', showLog && 'rotate-90')} />
          Log
        </button>
        {showLog && <pre className="mt-2 max-h-[360px] overflow-y-auto rounded-lg bg-muted/50 p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-muted-foreground">{log.join('\n') || 'Nothing yet.'}</pre>}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-muted-foreground">{label}</div>
      <div className="text-foreground tabular-nums">{value}</div>
    </div>
  );
}
