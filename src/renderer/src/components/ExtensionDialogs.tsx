/** Connector extensions: the confirm step every install goes through, and browsing the public MCP registry. */
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { ExtensionPlan, RegistryServer } from '@shared/types/customize';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, Input } from '@/components/ui/form';
import { Badge, Spinner } from '@/components/ui/misc';
import { invoke } from '@/lib/ipc';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const SOURCE_LABEL = { file: 'Extension file', 'claude-desktop': 'From Claude Desktop', registry: 'MCP registry' } as const;

/**
 * Shows exactly what will run and waits for a click. Nothing is saved or started before "Install" is pressed,
 * and Cancel (or closing) throws the prepared install away.
 */
export function ExtensionConfirmDialog({ plan, onClose }: { plan: ExtensionPlan | null; onClose: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setValues(Object.fromEntries((plan?.fields ?? []).map((f) => [f.key, f.default ?? ''])));
    setBusy(false);
  }, [plan]);
  if (!plan) return null;
  const missing = plan.fields.some((f) => f.required && !(values[f.key] ?? '').trim());
  const close = () => {
    void invoke('extensions:cancel', plan.token).catch(() => undefined);
    onClose();
  };
  const run = plan.transport === 'stdio' ? [plan.command, ...plan.args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ') : plan.url;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !busy && close()}
      title={`Add ${plan.name}`}
      description={plan.description || undefined}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || missing}
            data-testid="extension-confirm"
            onClick={async () => {
              setBusy(true);
              try {
                await invoke('extensions:confirm', plan.token, values);
                toast.success(`Added ${plan.name}`);
                onClose();
              } catch (err) {
                toast.error(errorText(err));
                setBusy(false);
              }
            }}
          >
            {busy ? 'Adding…' : 'Confirm and add'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <Badge tone="outline">{SOURCE_LABEL[plan.source]}</Badge>
          {plan.version && <span>version {plan.version}</span>}
        </div>
        <div>
          <div className="mb-1 font-medium">{plan.transport === 'stdio' ? 'Cellar will run this program on your computer' : 'Cellar will connect to this server'}</div>
          <pre className="max-h-40 overflow-auto rounded-md bg-track px-2.5 py-2 font-mono text-[11.5px] break-all whitespace-pre-wrap">{run}</pre>
          {plan.env.length > 0 && <div className="mt-1.5 text-[12px] text-muted-foreground">Sets environment variables: {plan.env.join(', ')}</div>}
          {plan.dir && (
            <div className="mt-1 text-[12px] text-muted-foreground">
              {plan.owned ? 'Unpacked into' : 'Uses the folder'} <span className="font-mono">{plan.dir}</span>
              {plan.owned ? ' (removed with the connector).' : ' (stays where it is when you remove the connector).'}
            </div>
          )}
        </div>
        <div className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-[12.5px]">This runs third-party code with your permissions. Only continue if you trust where it came from. Nothing is installed or started until you confirm.</div>
        {plan.fields.length > 0 && (
          <div className="divide-y divide-divider">
            {plan.fields.map((f) => (
              <Field key={f.key} label={`${f.title}${f.required ? ' *' : ''}`} description={f.description} stacked>
                <Input
                  type={f.sensitive ? 'password' : f.type === 'number' ? 'number' : 'text'}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  placeholder={f.default ?? ''}
                  autoComplete="off"
                />
              </Field>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Search the public MCP registry and start an install (which ends in the confirm dialog). */
export function RegistryDialog({ open, onOpenChange, onPlan }: { open: boolean; onOpenChange: (open: boolean) => void; onPlan: (plan: ExtensionPlan) => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<RegistryServer[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [preparing, setPreparing] = useState<string | null>(null);
  const search = async () => {
    setLoading(true);
    try {
      setResults(await invoke('extensions:registrySearch', query));
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (open && results === null) void search();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Browse the MCP registry" description="Servers published to registry.modelcontextprotocol.io. Adding one shows what will run, and waits for your confirmation." className="w-[min(640px,calc(100vw-40px))]">
      <form
        className="mb-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search, for example blender, github, postgres" className="flex-1" data-testid="registry-search" />
        <Button type="submit" variant="outline" size="sm">
          Search
        </Button>
      </form>
      {loading ? (
        <Spinner />
      ) : results && results.length === 0 ? (
        <div className="py-6 text-center text-[13px] text-muted-foreground">Nothing matched.</div>
      ) : (
        <div className="max-h-[50vh] space-y-2 overflow-auto">
          {(results ?? []).map((r) => {
            const index = r.options.findIndex((o) => o.supported);
            return (
              <div key={r.name} className="flex items-start gap-3 rounded-lg border border-divider px-3 py-2" data-testid="registry-result">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium">{r.title}</div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                    {r.name} {r.version}
                  </div>
                  <div className="mt-0.5 line-clamp-2 text-[12.5px] text-muted-foreground">{r.description}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {r.options.map((o) => (
                      <span key={o.label} title={o.reason ?? o.label}>
                        <Badge tone={o.supported ? 'outline' : undefined}>{o.kind === 'other' ? 'unsupported' : o.kind === 'remote' ? 'remote' : o.kind}</Badge>
                      </span>
                    ))}
                  </div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={index < 0 || preparing !== null}
                  title={index < 0 ? (r.options[0]?.reason ?? 'Nothing to install') : undefined}
                  onClick={async () => {
                    setPreparing(r.name);
                    try {
                      onPlan(await invoke('extensions:prepareRegistry', r.name, index));
                      onOpenChange(false);
                    } catch (err) {
                      toast.error(errorText(err));
                    } finally {
                      setPreparing(null);
                    }
                  }}
                >
                  {preparing === r.name ? 'Preparing…' : 'Install'}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}
