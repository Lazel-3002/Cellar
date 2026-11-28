import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  ArrowUpRight,
  Circle,
  Download,
  Ellipsis,
  ImagePlus,
  Images,
  Paintbrush,
  Pencil,
  Plus,
  RectangleHorizontal,
  Sparkles,
  Square,
  Trash,
  Undo2,
  Wand2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { DEFAULT_IMAGE_SETTINGS, IMAGE_ASPECTS, type ImageAspect, type ImageDownloadProgress, type ImageFileRole, type ImageJob, type ImageProject, type ImageProjectSummary, type ImageSettings, type ImageStatus, type ImageVersion } from '@shared/types/image';
import { CellarMark } from '@/components/brand/Logo';
import { compositeMarked, MARK_COLORS, MarkupCanvas, type Mark, type MarkTool } from '@/components/image/Markup';
import { Button, IconButton } from '@/components/ui/button';
import { Segmented, Select, Slider, Switch, Textarea } from '@/components/ui/form';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { Progress, Spinner, Tip } from '@/components/ui/misc';
import { isChatCapable, useSelectedModel } from '@/lib/hooks';
import { invoke, onEvent } from '@/lib/ipc';
import { useSettings, useUpdateSettings } from '@/lib/queries';
import { cn, formatBytes, relativeTime } from '@/lib/utils';
import { useUi } from '@/stores/ui';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const attachmentUrl = (id: string) => `cellar-attachment://image/${id}`;
const FINISHED: ImageJob['stage'][] = ['done', 'error', 'cancelled'];

// ---------------------------------------------------------------------------
// Shared state: status, jobs, download progress

function useImageStatus() {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ['image-status'], queryFn: () => invoke('image:status'), staleTime: 10_000 });
  const [progress, setProgress] = useState<Record<string, ImageDownloadProgress>>({});
  useEffect(
    () =>
      onEvent('image:progress', (p) => {
        setProgress((all) => ({ ...all, [p.id]: p }));
        if (p.stage === 'done' || p.stage === 'error') void queryClient.invalidateQueries({ queryKey: ['image-status'] });
      }),
    [queryClient],
  );
  return { status: status.data, loading: status.isLoading, progress };
}

function useImageJobs(projectId?: string) {
  const [jobs, setJobs] = useState<ImageJob[]>([]);
  useEffect(() => {
    void invoke('image:jobs').then(setJobs);
    return onEvent('image:job', (job) => setJobs((all) => [...all.filter((j) => j.id !== job.id), job].sort((a, b) => a.startedAt - b.startedAt)));
  }, []);
  return useMemo(() => (projectId ? jobs.filter((j) => j.projectId === projectId) : jobs), [jobs, projectId]);
}

const STAGE_LABEL: Record<ImageJob['stage'], string> = {
  queued: 'Waiting',
  freeing: 'Making room on the GPU',
  loading: 'Loading the model',
  encoding: 'Reading the prompt',
  sampling: 'Painting',
  decoding: 'Finishing',
  done: 'Done',
  error: 'Failed',
  cancelled: 'Stopped',
};

// ---------------------------------------------------------------------------
// Setup: the engine and the model files

function SetupPanel({ status, progress, compact }: { status: ImageStatus; progress: Record<string, ImageDownloadProgress>; compact?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await action();
    } catch (err) {
      toast.error("Couldn't finish the download", { description: errorText(err) });
    } finally {
      setBusy(null);
    }
  };
  const runtimeKey = `runtime:${status.recommendedVariant}`;
  const rows: Array<{ key: string; label: string; detail: string; done: boolean; action?: () => Promise<unknown>; optional?: boolean }> = [
    {
      key: runtimeKey,
      label: 'Image engine (stable-diffusion.cpp)',
      detail: status.runtime ? `${status.runtime.tag} · ${status.runtime.variant}` : `${status.recommendedVariant === 'cuda-12' ? 'CUDA build for your NVIDIA card' : status.recommendedVariant === 'vulkan' ? 'Vulkan build' : 'CPU build'} · about ${status.recommendedVariant === 'cuda-12' ? '730 MB' : '30 MB'}`,
      done: !!status.runtime,
      action: () => invoke('image:installRuntime', status.recommendedVariant),
    },
    ...status.files.map((file) => ({
      key: `file:${file.role}`,
      label: file.role === 'denoiser' ? (file.path ? `Model · ${file.label}` : 'Model · Qwen Image 2.1') : file.label,
      detail: file.path ? formatBytes(file.sizeBytes) : `${formatBytes(file.sizeBytes)} download${file.editOnly ? ' · needed for edits and reference pictures' : ''}`,
      done: !!file.path,
      optional: file.editOnly,
      action: () => invoke('image:download', file.role as ImageFileRole),
    })),
  ];
  const missing = rows.filter((r) => !r.done);
  if (compact && missing.length === 0) return null;
  return (
    <div className={cn('rounded-2xl border border-composer-border bg-composer/60', compact ? 'px-4 py-3' : 'px-5 py-4')} data-testid="image-setup">
      <div className="mb-2 text-[13.5px] font-medium text-foreground">{status.ready ? 'Almost there' : 'Set up Image'}</div>
      <div className="mb-3 text-[12.5px] leading-relaxed text-muted-foreground">
        Pictures are made on this computer with Qwen Image 2.1. Everything below is downloaded once and stays in your models folder.
      </div>
      <div className="flex flex-col gap-2">
        {rows.map((row) => {
          const p = progress[row.key];
          const active = busy === row.key || (p && p.stage !== 'done' && p.stage !== 'error');
          return (
            <div key={row.key} className="flex items-center gap-3">
              <div className={cn('size-2 shrink-0 rounded-full', row.done ? 'bg-success' : row.optional ? 'bg-track-active' : 'bg-warning')} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] text-foreground">{row.label}</div>
                {active && p && p.totalBytes > 0 ? (
                  <div className="mt-1 flex items-center gap-2">
                    <Progress value={(p.receivedBytes / p.totalBytes) * 100} className="h-1 flex-1" />
                    <span className="text-[11.5px] text-muted-foreground tabular-nums">
                      {p.stage === 'extracting' ? 'Unpacking…' : `${formatBytes(p.receivedBytes)} / ${formatBytes(p.totalBytes)}`}
                    </span>
                  </div>
                ) : (
                  <div className="truncate text-[12px] text-muted-foreground">{row.detail}</div>
                )}
              </div>
              {!row.done && row.action && (
                <Button size="sm" variant={row.optional ? 'outline' : 'primary'} disabled={!!active} onClick={() => void run(row.key, row.action!)}>
                  {active ? <Spinner className="size-3.5" /> : 'Download'}
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Home

export function ImageHomePage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setIncognito = useUi((s) => s.setIncognito);
  const { status, progress } = useImageStatus();
  const projects = useQuery({ queryKey: ['image-projects'], queryFn: () => invoke('image:list'), staleTime: 0 });
  const [prompt, setPrompt] = useState('');

  useEffect(() => setIncognito(false), [setIncognito]);
  useEffect(() => onEvent('image:changed', () => void queryClient.invalidateQueries({ queryKey: ['image-projects'] })), [queryClient]);

  const start = async (options: { prompt?: string; files?: string[] } = {}) => {
    try {
      const project = await invoke('image:create');
      if (options.files?.length) {
        const refs = await invoke('attachments:fromPaths', options.files.slice(0, 1));
        if (refs[0]) await invoke('image:import', project.id, refs[0].id);
      }
      if (options.prompt?.trim()) await invoke('image:generate', { projectId: project.id, prompt: options.prompt, settings: project.settings });
      void navigate({ to: '/image/$projectId', params: { projectId: project.id } });
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    const files = [...event.dataTransfer.files].map((f) => window.cellar.getPathForFile(f)).filter((p) => /\.(png|jpe?g|webp|bmp|gif)$/i.test(p));
    if (files.length) void start({ files });
  };

  return (
    <div className="h-full overflow-y-auto px-6 pt-9" data-testid="image-home" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      <div className="mx-auto w-full max-w-[860px] pt-[calc(12vh-36px)] pb-16">
        <h1 className="mb-3 flex items-center justify-center gap-3 text-center font-serif text-[38px] leading-none tracking-[-0.01em] text-foreground">
          <CellarMark className="size-[32px]" />
          <span>Make a picture</span>
        </h1>
        <p className="mx-auto mb-7 max-w-[580px] text-center text-[14.5px] leading-relaxed text-muted-foreground">
          Describe it, or bring a photo and circle what to change. Pictures are made on your own graphics card and never leave this computer.
        </p>

        {status && !status.ready && (
          <div className="mb-6">
            <SetupPanel status={status} progress={progress} />
          </div>
        )}

        <div className="rounded-2xl border border-composer-border bg-composer p-3 shadow-sm">
          <Textarea
            data-testid="image-home-prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && prompt.trim() && status?.ready) {
                e.preventDefault();
                void start({ prompt });
              }
            }}
            placeholder='A cozy wine cellar lit by a lantern, a chalkboard that says "OPEN"…'
            className="min-h-[72px] resize-none border-0 bg-transparent px-1 text-[15px] shadow-none focus-visible:ring-0"
          />
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => void invoke('system:pickFiles', 'attachments').then((files) => (files.length ? start({ files }) : undefined))}>
              <ImagePlus className="size-4" /> Edit a photo
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void start()}>
              <Plus className="size-4" /> Empty project
            </Button>
            <div className="flex-1" />
            <Button size="sm" variant="brand" disabled={!prompt.trim() || !status?.ready} onClick={() => void start({ prompt })} data-testid="image-home-generate">
              <Sparkles className="size-4" /> Generate
            </Button>
          </div>
        </div>

        {(projects.data?.length ?? 0) > 0 && (
          <>
            <div className="mt-9 px-1 text-[12.5px] text-muted-foreground">Your pictures</div>
            <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-4 px-1" data-testid="image-project-list">
              {projects.data!.map((project) => (
                <ProjectCard key={project.id} project={project} />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function ProjectCard({ project }: { project: ImageProjectSummary }) {
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(project.title);
  const open = () => void navigate({ to: '/image/$projectId', params: { projectId: project.id } });
  const commit = () => {
    setRenaming(false);
    if (title.trim() && title !== project.title) void invoke('image:rename', project.id, title).catch((err) => toast.error(errorText(err)));
  };
  return (
    <div className="group relative overflow-hidden rounded-xl border border-divider bg-card transition-colors hover:border-composer-border" data-testid="image-project-card">
      <button onClick={open} className="block w-full">
        <div className="flex h-[180px] items-center justify-center overflow-hidden border-b border-divider bg-[var(--study-desk)]">
          {project.cover ? <img src={attachmentUrl(project.cover)} alt="" className="size-full object-cover" /> : <Images className="size-8 text-muted-foreground" strokeWidth={1.2} />}
        </div>
      </button>
      <div className="px-3 py-2.5">
        {renaming ? (
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit();
              if (e.key === 'Escape') setRenaming(false);
            }}
            className="h-7 w-full rounded-md border border-brand/50 bg-composer px-2 text-[13.5px] outline-none"
          />
        ) : (
          <button onClick={open} className="block w-full truncate text-left text-[13.5px] font-medium text-foreground">
            {project.title}
          </button>
        )}
        <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
          {project.versionCount} version{project.versionCount === 1 ? '' : 's'} · {relativeTime(project.updatedAt)}
        </div>
      </div>
      <Menu>
        <MenuTrigger asChild>
          <button aria-label="Project options" className="absolute top-2 right-2 flex size-7 items-center justify-center rounded-md bg-background/85 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground data-[state=open]:opacity-100">
            <Ellipsis className="size-4" />
          </button>
        </MenuTrigger>
        <MenuContent align="end">
          <MenuItem icon={<Pencil />} onSelect={() => setRenaming(true)}>
            Rename
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={<Trash />} destructive onSelect={() => void invoke('image:delete', project.id).catch((err) => toast.error(errorText(err)))}>
            Delete
          </MenuItem>
        </MenuContent>
      </Menu>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Editor

/** A picture's bytes as a same-origin blob URL, so the markup layer can be combined with it on a canvas. */
function useBlobUrl(attachmentId: string | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!attachmentId) {
      setUrl(null);
      return;
    }
    let cancelled = false;
    let created: string | null = null;
    void invoke('image:bytes', attachmentId)
      .then((bytes) => {
        if (cancelled) return;
        created = URL.createObjectURL(new Blob([bytes as BlobPart]));
        setUrl(created);
      })
      .catch(() => setUrl(null));
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [attachmentId]);
  return url;
}

function useNaturalSize(src: string | null): { width: number; height: number } | null {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    if (!src) return setSize(null);
    const img = new Image();
    img.onload = () => setSize({ width: img.naturalWidth, height: img.naturalHeight });
    img.src = src;
  }, [src]);
  return size;
}

/** The space an element has, kept current as the window and panels change. */
function useElementSize<T extends HTMLElement>(): [(node: T | null) => void, { width: number; height: number }] {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((node: T | null) => {
    observer.current?.disconnect();
    if (!node) return;
    observer.current = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.current.observe(node);
  }, []);
  return [ref, size];
}

/** The largest size with the picture's shape that fits the space. */
function fit(natural: { width: number; height: number }, space: { width: number; height: number }): { width: number; height: number } {
  const scale = Math.min(space.width / natural.width, space.height / natural.height, 2);
  return { width: Math.max(1, Math.floor(natural.width * scale)), height: Math.max(1, Math.floor(natural.height * scale)) };
}

const PROMPT_MODEL_KEY = 'cellar-image-prompt-model';

export function ImageEditorPage() {
  const { projectId } = useParams({ from: '/image/$projectId' });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setIncognito = useUi((s) => s.setIncognito);
  const { status, progress } = useImageStatus();
  const project = useQuery({ queryKey: ['image-project', projectId], queryFn: () => invoke('image:get', projectId), staleTime: 0 });
  const jobs = useImageJobs(projectId);
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'edit' | 'new'>('edit');
  const [tool, setTool] = useState<MarkTool | null>(null);
  const [color, setColor] = useState(MARK_COLORS[0].value);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [improving, setImproving] = useState(false);
  const [settings, setSettings] = useState<ImageSettings>(DEFAULT_IMAGE_SETTINGS);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [stageRef, stage] = useElementSize<HTMLDivElement>();

  useEffect(() => setIncognito(false), [setIncognito]);
  useEffect(() => onEvent('image:changed', (e) => e.projectId === projectId && void queryClient.invalidateQueries({ queryKey: ['image-project', projectId] })), [projectId, queryClient]);
  useEffect(() => {
    if (project.data) setSettings(project.data.settings);
  }, [project.data?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const data = project.data;
  const current = data?.versions.find((v) => v.id === data.currentId) ?? data?.versions.at(-1);
  const blobUrl = useBlobUrl(current?.attachmentId);
  const natural = useNaturalSize(blobUrl);
  useEffect(() => setMarks([]), [current?.id]);

  const editing = mode === 'edit' && !!current;
  const running = jobs.find((j) => !FINISHED.includes(j.stage) && j.stage !== 'queued');
  const queued = jobs.filter((j) => j.stage === 'queued').length;
  const lastError = jobs.filter((j) => j.stage === 'error').at(-1);

  const saveSettings = useCallback(
    (patch: Partial<ImageSettings>) => {
      setSettings((s) => {
        const next = { ...s, ...patch };
        void invoke('image:saveSettings', projectId, next).catch(() => undefined);
        return next;
      });
    },
    [projectId],
  );

  const generate = async () => {
    if (!data || !prompt.trim()) return;
    try {
      const markedPng = editing && marks.length && blobUrl && natural ? await compositeMarked(blobUrl, natural.width, natural.height, marks) : undefined;
      await invoke('image:generate', { projectId, prompt, baseVersionId: editing ? current!.id : undefined, markedPng, settings });
      setMarks([]);
      setTool(null);
    } catch (err) {
      toast.error("Couldn't start", { description: errorText(err) });
    }
  };

  const { models } = useSelectedModel();
  const chatModels = models.filter(isChatCapable);
  const [promptModel, setPromptModel] = useState<string>(() => {
    try {
      return localStorage.getItem(PROMPT_MODEL_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const promptModelRef = chatModels.find((m) => `${m.ref.providerId}::${m.ref.modelId}` === promptModel)?.ref;

  const improve = async () => {
    if (!prompt.trim()) return;
    setImproving(true);
    try {
      const better = await invoke('image:improve', { prompt, edit: editing, refs: data?.refs.length ?? 0, marked: marks.length > 0, model: promptModelRef });
      setPrompt(better);
    } catch (err) {
      toast.error("Couldn't improve the prompt", { description: errorText(err) });
    } finally {
      setImproving(false);
    }
  };

  const addRefs = async (paths: string[]) => {
    if (!data) return;
    const images = paths.filter((p) => /\.(png|jpe?g|webp|bmp|gif)$/i.test(p));
    if (!images.length) return;
    try {
      const refs = await invoke('attachments:fromPaths', images);
      await invoke('image:setRefs', projectId, [...data.refs, ...refs.map((r) => r.id)].slice(0, 9));
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const importPicture = async () => {
    const files = await invoke('system:pickFiles', 'attachments');
    const picture = files.find((p) => /\.(png|jpe?g|webp|bmp|gif)$/i.test(p));
    if (!picture) return;
    const [ref] = await invoke('attachments:fromPaths', [picture]);
    if (ref) await invoke('image:import', projectId, ref.id);
    setMode('edit');
  };

  if (project.isError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <div>This project no longer exists.</div>
        <Button onClick={() => void navigate({ to: '/image' })}>Back to Image</Button>
      </div>
    );
  }
  if (!data || !status) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner className="size-5" />
      </div>
    );
  }

  const imageCount = (editing ? 1 : 0) + data.refs.length;

  return (
    <div className="flex h-full min-h-0 pt-9" data-testid="image-editor">
      {/* Left: references */}
      <aside
        className="flex w-[216px] shrink-0 flex-col border-r border-divider"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          void addRefs([...e.dataTransfer.files].map((f) => window.cellar.getPathForFile(f)).filter(Boolean));
        }}
      >
        <div className="flex h-11 items-center justify-between px-3">
          <span className="text-[13px] font-medium text-foreground">References</span>
          <IconButton label="Add pictures" onClick={() => void invoke('system:pickFiles', 'attachments').then(addRefs)} disabled={data.refs.length >= 9}>
            <Plus className="size-4" />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          <div className="grid grid-cols-2 gap-2" data-testid="image-refs">
            {data.refs.map((ref, i) => {
              const n = i + 1 + (editing ? 1 : 0);
              return (
                <div key={ref} className="group relative aspect-square overflow-hidden rounded-lg border border-divider bg-[var(--study-desk)]">
                  <img src={attachmentUrl(ref)} alt="" className="size-full object-cover" />
                  <Tip label={`Put <image${n}> in the prompt`}>
                    <button
                      className="absolute top-1 left-1 rounded bg-background/85 px-1.5 text-[11px] font-medium text-foreground tabular-nums"
                      onClick={() => {
                        setPrompt((p) => `${p}${p && !p.endsWith(' ') ? ' ' : ''}<image${n}>`);
                        promptRef.current?.focus();
                      }}
                    >
                      {n}
                    </button>
                  </Tip>
                  <button
                    aria-label="Remove reference"
                    className="absolute top-1 right-1 flex size-5 items-center justify-center rounded bg-background/85 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground"
                    onClick={() => void invoke('image:setRefs', projectId, data.refs.filter((r) => r !== ref))}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              );
            })}
            {data.refs.length < 9 && (
              <button
                onClick={() => void invoke('system:pickFiles', 'attachments').then(addRefs)}
                className="flex aspect-square flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-composer-border text-[11.5px] text-muted-foreground hover:bg-hover hover:text-foreground"
              >
                <ImagePlus className="size-4" />
                Add
              </button>
            )}
          </div>
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted-foreground">
            {editing ? (
              <>
                The picture you are editing is <b className="font-medium text-fg-2">&lt;image1&gt;</b>; references follow it. Say what each is for: “put the jacket from &lt;image2&gt; on the person in &lt;image1&gt;”.
              </>
            ) : (
              <>Name references in the prompt by number: “the cat from &lt;image1&gt; wearing the hat from &lt;image2&gt;”.</>
            )}
          </p>
        </div>
      </aside>

      {/* Middle: the picture, the marks, versions and the prompt */}
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-1 border-b border-divider px-3">
          <div className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-foreground">{data.title}</div>
          {current && (
            <>
              <Tip label="Pick a tool, then draw on the picture to show where to change it">
                <span className="mr-1 text-[12px] text-muted-foreground">Mark</span>
              </Tip>
              {(
                [
                  ['brush', Paintbrush, 'Brush'],
                  ['circle', Circle, 'Circle'],
                  ['box', Square, 'Box'],
                  ['arrow', ArrowUpRight, 'Arrow'],
                ] as const
              ).map(([value, Icon, label]) => (
                <IconButton
                  key={value}
                  label={label}
                  active={tool === value}
                  onClick={() => {
                    setTool(tool === value ? null : value);
                    setMode('edit');
                  }}
                >
                  <Icon className="size-4" />
                </IconButton>
              ))}
              <div className="mx-1 flex items-center gap-1">
                {MARK_COLORS.map((c) => (
                  <button
                    key={c.value}
                    aria-label={c.name}
                    onClick={() => setColor(c.value)}
                    className={cn('size-4 rounded-full border-2', color === c.value ? 'border-foreground' : 'border-transparent')}
                    style={{ background: c.value }}
                  />
                ))}
              </div>
              <IconButton label="Undo mark" disabled={!marks.length} onClick={() => setMarks((m) => m.slice(0, -1))}>
                <Undo2 className="size-4" />
              </IconButton>
              <IconButton label="Clear marks" disabled={!marks.length} onClick={() => setMarks([])}>
                <Trash className="size-4" />
              </IconButton>
              <div className="mx-1 h-5 w-px bg-divider" />
              <IconButton label="Use as a reference" disabled={data.refs.length >= 9} onClick={() => void invoke('image:setRefs', projectId, [...data.refs, current.attachmentId])}>
                <RectangleHorizontal className="size-4" />
              </IconButton>
              <IconButton label="Save picture" onClick={() => void invoke('image:save', current.attachmentId, data.title).then((path) => path && toast.success('Saved', { description: path }))}>
                <Download className="size-4" />
              </IconButton>
            </>
          )}
        </div>

        <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--study-desk)]">
          <div ref={stageRef} className="absolute inset-6" />
          {!status.ready && (
            <div className="absolute inset-x-6 top-4 z-10 mx-auto max-w-[560px]">
              <SetupPanel status={status} progress={progress} compact />
            </div>
          )}
          {current && blobUrl && natural && stage.width > 0 ? (
            <MarkupCanvas
              src={blobUrl}
              width={natural.width}
              height={natural.height}
              marks={marks}
              onChange={setMarks}
              tool={editing ? tool : null}
              color={color}
              className="shadow-lg"
              style={fit(natural, stage)}
            />
          ) : current ? (
            <Spinner className="size-5" />
          ) : (
            <div className="flex flex-col items-center gap-3 text-center text-muted-foreground">
              <Images className="size-9" strokeWidth={1.2} />
              <div className="text-[14px]">Describe a picture below, or start from one of yours.</div>
              <Button size="sm" variant="outline" onClick={() => void importPicture()}>
                <ImagePlus className="size-4" /> Open a picture
              </Button>
            </div>
          )}
          {running && <JobOverlay job={running} queued={queued} />}
        </div>

        <VersionStrip project={data} currentId={current?.id} jobs={jobs} onImport={() => void importPicture()} />

        <div className="shrink-0 border-t border-divider p-3">
          {lastError && !running && (
            <div className="mb-2 rounded-lg bg-danger/10 px-3 py-2 text-[12.5px] text-danger" data-testid="image-error">
              {lastError.message}
            </div>
          )}
          <div className="rounded-2xl border border-composer-border bg-composer p-2.5">
            <Textarea
              ref={promptRef}
              data-testid="image-prompt"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (status.ready) void generate();
                }
              }}
              placeholder={editing ? (marks.length ? 'What should change where you marked? e.g. "remove what is circled in red"' : 'What should change? Draw on the picture to point at things.') : 'Describe the picture…'}
              className="max-h-[160px] min-h-[52px] resize-none border-0 bg-transparent px-1 text-[14.5px] shadow-none focus-visible:ring-0"
            />
            <div className="flex items-center gap-2">
              {current && (
                <Segmented
                  size="sm"
                  value={editing ? 'edit' : 'new'}
                  onChange={(v) => setMode(v)}
                  options={[
                    { value: 'edit', label: 'Edit this picture' },
                    { value: 'new', label: 'New picture' },
                  ]}
                />
              )}
              {marks.length > 0 && editing && <span className="text-[12px] text-muted-foreground">{marks.length} mark{marks.length === 1 ? '' : 's'}</span>}
              <div className="flex-1" />
              <Tip label={promptModelRef ? `Rewrite with ${chatModels.find((m) => m.ref === promptModelRef)?.displayName} on the CPU` : 'Rewrite the prompt with your chat model, on the CPU'}>
                <Button size="sm" variant="ghost" disabled={!prompt.trim() || improving} onClick={() => void improve()} data-testid="image-improve">
                  {improving ? <Spinner className="size-3.5" /> : <Wand2 className="size-4" />} Improve prompt
                </Button>
              </Tip>
              <Button size="sm" variant="brand" disabled={!prompt.trim() || !status.ready || (editing || data.refs.length > 0 ? !status.canEdit : false)} onClick={() => void generate()} data-testid="image-generate">
                <Sparkles className="size-4" /> {editing ? 'Edit' : 'Generate'}
                {settings.variations > 1 ? ` ×${settings.variations}` : ''}
              </Button>
            </div>
          </div>
          {imageCount > 10 && <div className="mt-1.5 text-[12px] text-warning">The model takes 10 pictures at most; the last references will be left out.</div>}
        </div>
      </main>

      {/* Right: settings */}
      <aside className="flex w-[264px] shrink-0 flex-col overflow-y-auto border-l border-divider">
        <div className="flex h-11 items-center px-4 text-[13px] font-medium text-foreground">Settings</div>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <SettingBlock label="Shape" hint={editing ? 'Edits keep the shape of the picture.' : undefined}>
            <div className="grid grid-cols-4 gap-1">
              {IMAGE_ASPECTS.map((a) => (
                <AspectButton key={a} aspect={a} active={settings.aspect === a} disabled={editing} onClick={() => saveSettings({ aspect: a })} />
              ))}
            </div>
          </SettingBlock>
          <SettingBlock label="Size" hint={`${settings.longSide}px on the long side. Bigger takes longer.`}>
            <Segmented
              size="sm"
              value={String(settings.longSide)}
              onChange={(v) => saveSettings({ longSide: Number(v) })}
              options={['768', '1024', '1328', '1664'].map((v) => ({ value: v, label: v }))}
            />
          </SettingBlock>
          <SettingBlock label="Variations" hint="Pictures per click, each with its own seed.">
            <Segmented size="sm" value={String(settings.variations)} onChange={(v) => saveSettings({ variations: Number(v) })} options={['1', '2', '3', '4'].map((v) => ({ value: v, label: v }))} />
          </SettingBlock>
          <SettingBlock label="Transparent background">
            <Switch checked={settings.transparent} onCheckedChange={(v) => saveSettings({ transparent: v })} />
          </SettingBlock>
          <SettingBlock label="Seed" hint={settings.seed === null ? 'A new one each time.' : 'The same seed and prompt give the same picture.'}>
            <div className="flex items-center gap-2">
              <Switch checked={settings.seed !== null} onCheckedChange={(v) => saveSettings({ seed: v ? (current?.seed ?? 42) : null })} label="Fixed" />
              {settings.seed !== null && (
                <input
                  type="number"
                  value={settings.seed}
                  min={0}
                  onChange={(e) => saveSettings({ seed: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                  className="h-7 w-full min-w-0 rounded-md border border-composer-border bg-composer px-2 text-[13px] tabular-nums outline-none"
                />
              )}
            </div>
          </SettingBlock>

          <div className="mt-1 border-t border-divider pt-4 text-[12px] font-medium text-muted-foreground">Advanced</div>
          <SettingBlock label={`Steps · ${settings.steps}`} hint="More steps, more detail, slower.">
            <Slider value={settings.steps} min={8} max={50} onChange={(v) => saveSettings({ steps: v })} />
          </SettingBlock>
          <SettingBlock label={`Guidance · ${settings.cfg.toFixed(1)}`} hint="1.0 is fastest and follows the prompt well; higher values run twice as long.">
            <Slider value={settings.cfg} min={1} max={8} step={0.5} onChange={(v) => saveSettings({ cfg: v })} />
          </SettingBlock>
          <SettingBlock label="Clean decode" hint="Finishes on the CPU (slower). Only needed on engine builds older than master-914, where a very bright spot can come out as a white block.">
            <Switch checked={settings.cleanDecode} onCheckedChange={(v) => saveSettings({ cleanDecode: v })} />
          </SettingBlock>
          <GlobalImageSettings status={status} chatModels={chatModels.map((m) => ({ value: `${m.ref.providerId}::${m.ref.modelId}`, label: m.displayName }))} promptModel={promptModel} onPromptModel={(v) => {
            setPromptModel(v);
            try {
              localStorage.setItem(PROMPT_MODEL_KEY, v);
            } catch {
              // Not remembered.
            }
          }} />
        </div>
      </aside>
    </div>
  );
}

function SettingBlock({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-[12.5px] text-foreground">{label}</div>
      {children}
      {hint && <div className="mt-1 text-[11.5px] leading-snug text-muted-foreground">{hint}</div>}
    </div>
  );
}

function AspectButton({ aspect, active, disabled, onClick }: { aspect: ImageAspect; active: boolean; disabled?: boolean; onClick: () => void }) {
  const [w, h] = aspect.split(':').map(Number);
  const scale = 18 / Math.max(w, h);
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cn('flex h-12 flex-col items-center justify-center gap-1 rounded-md border text-[10.5px] disabled:opacity-40', active ? 'border-brand bg-brand/10 text-foreground' : 'border-divider text-muted-foreground hover:bg-hover')}
    >
      <span className="rounded-[2px] border-[1.5px] border-current" style={{ width: w * scale, height: h * scale }} />
      {aspect}
    </button>
  );
}

function GlobalImageSettings({ status, chatModels, promptModel, onPromptModel }: { status: ImageStatus; chatModels: Array<{ value: string; label: string }>; promptModel: string; onPromptModel: (v: string) => void }) {
  const { data: app } = useSettings();
  const update = useUpdateSettings();
  const queryClient = useQueryClient();
  const { data: newerEngine } = useQuery({ queryKey: ['image-update'], queryFn: () => invoke('image:checkUpdate'), enabled: !!status.runtime, staleTime: 60 * 60_000 });
  const [updating, setUpdating] = useState(false);
  const updateEngine = async () => {
    if (!status.runtime) return;
    setUpdating(true);
    try {
      const runtime = await invoke('image:installRuntime', status.runtime.variant);
      toast.success(`Updated stable-diffusion.cpp to ${runtime.tag}`);
      await Promise.all([queryClient.invalidateQueries({ queryKey: ['image-status'] }), queryClient.invalidateQueries({ queryKey: ['image-update'] })]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdating(false);
    }
  };
  return (
    <>
      <SettingBlock label="Free the GPU first" hint="Unloads chat models before a picture, so the image model has the graphics memory. Chats wait while a picture is being made, and the models load again when it is done.">
        <Switch checked={app?.imageFreeVram ?? true} onCheckedChange={(v) => update.mutate({ imageFreeVram: v })} />
      </SettingBlock>
      <SettingBlock label="Prompt helper" hint="The chat model Improve prompt uses. It runs on the CPU; a small one like Gemma 4 E2B is quick.">
        <Select value={promptModel || '__default'} onChange={(v) => onPromptModel(v === '__default' ? '' : v)} options={[{ value: '__default', label: 'Your default model' }, ...chatModels]} />
      </SettingBlock>
      {status.denoisers.length > 1 && (
        <SettingBlock label="Image model">
          <Select
            value={status.model ?? ''}
            onChange={(v) => void invoke('image:setModel', v).then(() => queryClient.invalidateQueries({ queryKey: ['image-status'] }))}
            options={status.denoisers.map((d) => ({ value: d.path, label: `${d.name} · ${formatBytes(d.sizeBytes)}` }))}
          />
        </SettingBlock>
      )}
      {status.encoders.length > 1 && (
        <SettingBlock label="Text encoder" hint="Reads the prompt and the reference pictures. Edits use the vision part from the same folder.">
          <Select
            value={status.encoder ?? ''}
            onChange={(v) => void invoke('image:setEncoder', v).then(() => queryClient.invalidateQueries({ queryKey: ['image-status'] }))}
            options={status.encoders.map((e) => ({ value: e.path, label: `${e.name} · ${formatBytes(e.sizeBytes)}` }))}
          />
        </SettingBlock>
      )}
      <div className="text-[11.5px] leading-snug text-muted-foreground">
        {status.runtime ? `stable-diffusion.cpp ${status.runtime.tag} (${status.runtime.variant})` : 'Engine not installed'}
        {status.model ? ` · ${status.model.split(/[\\/]/).pop()}` : ''}
        {newerEngine && (
          <div className="mt-1">
            <button className="text-brand hover:underline disabled:opacity-60" disabled={updating} onClick={() => void updateEngine()} data-testid="image-update-engine">
              {updating ? 'Updating the engine…' : `Update to ${newerEngine}`}
            </button>
          </div>
        )}
      </div>
    </>
  );
}

function JobOverlay({ job, queued }: { job: ImageJob; queued: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const pct = job.stage === 'sampling' && job.step ? (job.step / job.steps) * 100 : job.stage === 'decoding' ? 100 : 0;
  const left = job.stage === 'sampling' && job.step && job.secondsPerStep ? Math.round((job.steps - job.step) * job.secondsPerStep) : null;
  return (
    <div className="absolute bottom-5 left-1/2 w-[340px] -translate-x-1/2 rounded-xl border border-divider bg-background/95 px-4 py-3 shadow-lg" data-testid="image-job">
      <div className="flex items-center gap-2 text-[13px] text-foreground">
        <Spinner className="size-3.5 text-brand" />
        <span className="flex-1">
          {STAGE_LABEL[job.stage]}
          {job.stage === 'sampling' && job.step ? ` · step ${job.step} of ${job.steps}` : ''}
        </span>
        <span className="text-[12px] text-muted-foreground tabular-nums">{Math.round((now - job.startedAt) / 1000)}s</span>
        <IconButton label="Stop" size="sm" onClick={() => void invoke('image:cancel', job.id)}>
          <X className="size-3.5" />
        </IconButton>
      </div>
      <Progress value={pct} className="mt-2 h-1" />
      <div className="mt-1.5 text-[11.5px] text-muted-foreground">
        {left !== null ? `About ${left}s left` : job.stage === 'freeing' ? (job.message ?? 'Unloading chat models…') : ' '}
        {queued > 0 ? ` · ${queued} more waiting` : ''}
      </div>
    </div>
  );
}

function VersionStrip({ project, currentId, jobs, onImport }: { project: ImageProject; currentId?: string; jobs: ImageJob[]; onImport: () => void }) {
  const pending = jobs.filter((j) => !FINISHED.includes(j.stage));
  if (project.versions.length === 0 && pending.length === 0) return null;
  return (
    <div className="flex h-[76px] shrink-0 items-center gap-2 overflow-x-auto border-t border-divider px-3" data-testid="image-versions">
      {project.versions.map((v: ImageVersion, i) => (
        <div key={v.id} className="group relative shrink-0">
          <Tip label={v.prompt ? `${v.mode === 'edit' ? 'Edit' : 'New'} · ${v.prompt.slice(0, 120)}${v.prompt.length > 120 ? '…' : ''} · seed ${v.seed} · ${Math.round(v.durationMs / 1000)}s` : 'Your picture'}>
            <button
              onClick={() => void invoke('image:setCurrent', project.id, v.id)}
              className={cn('block size-14 overflow-hidden rounded-md border-2', v.id === currentId ? 'border-brand' : 'border-transparent opacity-80 hover:opacity-100')}
            >
              <img src={attachmentUrl(v.attachmentId)} alt={`Version ${i + 1}`} className="size-full object-cover" />
            </button>
          </Tip>
          <button
            aria-label="Delete version"
            onClick={() => void invoke('image:deleteVersion', project.id, v.id)}
            className="absolute -top-1 -right-1 hidden size-4 items-center justify-center rounded-full bg-foreground text-background group-hover:flex"
          >
            <X className="size-3" />
          </button>
        </div>
      ))}
      {pending.map((j) => (
        <div key={j.id} className="flex size-14 shrink-0 items-center justify-center rounded-md border border-dashed border-composer-border">
          <Spinner className="size-4 text-muted-foreground" />
        </div>
      ))}
      <Tip label="Add a picture of yours">
        <button onClick={onImport} className="flex size-14 shrink-0 items-center justify-center rounded-md border border-dashed border-composer-border text-muted-foreground hover:bg-hover hover:text-foreground">
          <ImagePlus className="size-4" />
        </button>
      </Tip>
    </div>
  );
}

