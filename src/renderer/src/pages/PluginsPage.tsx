import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Check, ExternalLink, Puzzle, Search, Star } from 'lucide-react';
import { toast } from 'sonner';
import type { PluginMarketplaceEntry, PluginMarketplaceSearch } from '@shared/types/customize';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/form';
import { Badge, EmptyState, Spinner } from '@/components/ui/misc';
import { invoke } from '@/lib/ipc';
import { useInstallPluginFromMarketplace, usePluginMarketplaces, usePlugins } from '@/lib/queries';
import { cn, formatCompact, relativeTime } from '@/lib/utils';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Browse Claude Code plugins on GitHub (repositories tagged `claude-code-plugin`) and install them. */
export function PluginsPage() {
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<NonNullable<PluginMarketplaceSearch['sort']>>('stars');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Repositories installed this session; plugin folders are named after the manifest, not the repo.
  const [justInstalled, setJustInstalled] = useState<Set<string>>(new Set());

  // GitHub allows about 10 unauthenticated searches a minute, so wait for typing to pause.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchText.trim()), 500);
    return () => clearTimeout(t);
  }, [searchText]);

  const { data: entries = [], isLoading, isFetching, error } = usePluginMarketplaces({ search: search || undefined, sort });
  const { data: installed = [] } = usePlugins();
  const installMutation = useInstallPluginFromMarketplace();
  const installedNames = new Set(installed.map((p) => slug(p.name)));
  const isInstalled = (e: PluginMarketplaceEntry) => justInstalled.has(e.id) || installedNames.has(slug(e.name));
  const selected = entries.find((e) => e.id === selectedId) ?? entries[0];

  const install = async (entry: PluginMarketplaceEntry) => {
    try {
      const plugins = await installMutation.mutateAsync(entry.id);
      setJustInstalled((s) => new Set(s).add(entry.id));
      toast.success(plugins.length === 1 ? `Installed ${plugins[0].name}` : `Installed ${plugins.length} plugins: ${plugins.map((p) => p.name).join(', ')}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex h-full min-w-0 pt-9">
      <div className="flex w-[360px] shrink-0 flex-col border-r border-divider">
        <div className="space-y-2.5 px-4 pt-4 pb-3">
          <div className="flex items-baseline justify-between">
            <h1 className="font-serif text-[26px]">Plugins</h1>
            <Link to="/customize/$section" params={{ section: 'plugins' }} className="text-[12.5px] text-muted-foreground hover:text-foreground">
              Installed ({installed.length})
            </Link>
          </div>
          <div className="relative">
            <Search className="absolute top-2 left-2.5 size-4 text-muted-foreground" />
            <Input value={searchText} onChange={(e) => setSearchText(e.target.value)} placeholder="Search plugins on GitHub" className="pl-8" data-testid="plugin-search" />
            {isFetching && !isLoading && <Spinner className="absolute top-2.5 right-2.5 size-3.5" />}
          </div>
          <Select
            value={sort}
            onChange={(v) => setSort(v as typeof sort)}
            className="w-full"
            options={[
              { value: 'stars', label: 'Most stars' },
              { value: 'updated', label: 'Recently updated' },
            ]}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
          {isLoading && (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          )}
          {error && <div className="px-3 py-4 text-[13px] text-warning">{error instanceof Error ? error.message : String(error)}</div>}
          {!isLoading && !error && entries.length === 0 && <div className="px-3 py-4 text-[13px] text-muted-foreground">No plugins match “{search}”.</div>}
          {entries.map((entry) => (
            <button
              key={entry.id}
              onClick={() => setSelectedId(entry.id)}
              className={cn('block w-full rounded-lg px-3 py-2 text-left hover:bg-hover', selected?.id === entry.id && 'bg-selected')}
              data-testid="plugin-entry"
            >
              <div className="flex items-center gap-2">
                <span className="truncate text-[13.5px] font-medium text-foreground">{entry.name}</span>
                {isInstalled(entry) && <Check className="size-3.5 shrink-0 text-success" />}
              </div>
              <div className="mt-0.5 flex items-center gap-2.5 text-[11.5px] text-muted-foreground">
                <span className="truncate">{entry.author}</span>
                <span className="flex shrink-0 items-center gap-0.5">
                  <Star className="size-3" />
                  {formatCompact(entry.stars)}
                </span>
                {entry.updatedAt && <span className="shrink-0">{relativeTime(entry.updatedAt)}</span>}
              </div>
            </button>
          ))}
        </div>
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto">
        {selected ? (
          <div className="mx-auto max-w-[720px] px-8 py-6" data-testid="plugin-detail">
            <div className="flex items-start gap-3">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-selected text-fg-2">
                <Puzzle className="size-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="truncate font-serif text-[24px] leading-tight">{selected.name}</h2>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[12.5px] text-muted-foreground">
                  <span>by {selected.author}</span>
                  <span className="flex items-center gap-1">
                    <Star className="size-3.5" />
                    {formatCompact(selected.stars)} stars
                  </span>
                  {selected.updatedAt && <span>updated {relativeTime(selected.updatedAt)}</span>}
                </div>
              </div>
            </div>
            {selected.description && <p className="mt-4 text-[14px] leading-relaxed text-fg-2">{selected.description}</p>}
            {selected.topics.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {selected.topics.slice(0, 12).map((t) => (
                  <Badge key={t}>{t}</Badge>
                ))}
              </div>
            )}
            <div className="mt-5 flex gap-2">
              {isInstalled(selected) ? (
                <Button variant="outline" disabled>
                  <Check className="size-3.5" /> Installed
                </Button>
              ) : (
                <Button variant="primary" disabled={installMutation.isPending} onClick={() => void install(selected)} data-testid="plugin-install">
                  {installMutation.isPending && installMutation.variables === selected.id && <Spinner className="size-3.5" />} Install
                </Button>
              )}
              <Button variant="outline" onClick={() => void invoke('system:openExternal', selected.url)}>
                <ExternalLink className="size-3.5" /> View on GitHub
              </Button>
            </div>
            <p className="mt-3 text-[12px] text-muted-foreground">
              Installing clones the repository. If it's a marketplace, every plugin it lists is installed. Turn plugins on or off under{' '}
              <Link to="/customize/$section" params={{ section: 'plugins' }} className="text-brand">
                Customize → Plugins
              </Link>
              . Plugins can run commands and connectors, so install ones you trust.
            </p>
          </div>
        ) : (
          <EmptyState className="h-full" icon={<Search className="size-5" />} title="Browse plugins" description="Search GitHub for Claude Code plugins on the left, then install one to add its skills, commands and connectors to Cellar." />
        )}
      </div>
    </div>
  );
}
