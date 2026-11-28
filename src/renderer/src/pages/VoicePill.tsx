/**
 * Voice anywhere's bar at the bottom of the screen (its own always-on-top window, `#/voice`, which
 * never takes the focus and is left out of screenshots). It owns the microphone: recording starts
 * the moment main says "listening" and the transcript goes back when it says "transcribing". Then it
 * shows what happens — cleaning up, rewriting, the answer to a question with Insert/Copy/Open — and
 * asks for an OK when an Ask chat wants to do something that needs one.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Copy, CornerDownLeft, ExternalLink, Lock, Mic, ShieldAlert, Sparkles, Square, X } from 'lucide-react';
import type { ApprovalAction } from '@shared/types/agent';
import type { VoiceAnywhereAction, VoiceAnywhereState } from '@shared/types/voice';
import { invoke, onEvent } from '@/lib/ipc';
import { useSettings } from '@/lib/queries';
import { StreamingRecorder } from '@/lib/recorder';
import { speakReply } from '@/lib/tts';
import { cn } from '@/lib/utils';

const MODE_LABEL: Record<VoiceAnywhereState['mode'], string> = {
  dictate: 'Dictating',
  ask: 'Ask',
  edit: 'Edit',
  computer: 'Computer use',
};

/** Two soft notes: rising when the microphone opens, falling when it closes, low for a problem. */
function tone(kind: 'start' | 'stop' | 'error'): void {
  try {
    const ctx = new AudioContext();
    const notes = kind === 'start' ? [660, 880] : kind === 'stop' ? [880, 620] : [300, 220];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const at = ctx.currentTime + i * 0.07;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.07, at + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.11);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.12);
    });
    setTimeout(() => void ctx.close(), 600);
  } catch {
    // No audio output: the bar still shows it.
  }
}

function PillButton({ children, onClick, tone: look = 'plain', disabled, title }: { children: React.ReactNode; onClick: () => void; tone?: 'plain' | 'primary' | 'danger'; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition disabled:opacity-50',
        look === 'primary' && 'bg-[#d97757] text-white hover:bg-[#c96a4b]',
        look === 'danger' && 'bg-white/10 text-[#ffb4a8] hover:bg-[#e5484d] hover:text-white',
        look === 'plain' && 'bg-white/10 text-white hover:bg-white/20',
      )}
    >
      {children}
    </button>
  );
}

function Level({ level }: { level: number }) {
  // Five bars that follow the voice, the middle ones most.
  const weights = [0.45, 0.75, 1, 0.75, 0.45];
  return (
    <span className="flex h-5 items-center gap-[3px]" aria-hidden>
      {weights.map((w, i) => (
        <span key={i} className="w-[3px] rounded-full bg-[#d97757] transition-[height] duration-100" style={{ height: `${Math.max(3, Math.round(4 + level * w * 16))}px` }} />
      ))}
    </span>
  );
}

interface Recording {
  session: number;
  recorder: StreamingRecorder;
  started: Promise<boolean>;
}

export function VoicePill() {
  const [state, setState] = useState<VoiceAnywhereState>({ phase: 'idle', session: 0, mode: 'dictate' });
  const [level, setLevel] = useState(0);
  const [partial, setPartial] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [busy, setBusy] = useState(false);
  const { data: settings } = useSettings();
  const recording = useRef<Recording | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.classList.add('voice-pill');
    void invoke('voiceAnywhere:state').then(setState).catch(() => undefined);
    return onEvent('voiceAnywhere:state', (next) => {
      setState(next);
      setBusy(false);
    });
  }, []);

  // The recorder follows main: start on "listening", hand the transcript over on "transcribing", drop it otherwise.
  useEffect(() => {
    const current = recording.current;
    const { phase, session } = state;
    if (phase === 'listening' && current?.session !== session) {
      current?.recorder.cancel();
      setPartial('');
      setLevel(0);
      setElapsed(0);
      const recorder = new StreamingRecorder({ streaming: state.streaming !== false, deviceId: state.micDeviceId, onLevel: setLevel, onPartial: setPartial, onElapsed: setElapsed });
      const started = recorder.start().then(
        () => {
          if (state.sounds) tone('start');
          return true;
        },
        (err: unknown) => {
          if (recording.current?.recorder === recorder) recording.current = null;
          void invoke('voiceAnywhere:recorderError', session, err instanceof Error ? err.message : String(err)).catch(() => undefined);
          return false;
        },
      );
      recording.current = { session, recorder, started };
      return;
    }
    if (phase === 'transcribing' && current?.session === session) {
      recording.current = null;
      void current.started.then(async (ok) => {
        if (!ok) return;
        if (state.sounds) tone('stop');
        try {
          const text = await current.recorder.stop();
          await invoke('voiceAnywhere:transcript', session, text ?? '');
        } catch (err) {
          void invoke('voiceAnywhere:recorderError', session, err instanceof Error ? err.message : String(err)).catch(() => undefined);
        }
      });
      return;
    }
    if (phase !== 'listening' && phase !== 'transcribing' && current) {
      recording.current = null;
      void current.started.then(() => current.recorder.cancel());
    }
    if (phase === 'error' && state.sounds) tone('error');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.phase, state.session]);

  // Read a finished answer aloud, once.
  useEffect(() => {
    if (state.phase === 'result' && !state.answering && state.speak && state.answer && state.messageId) speakReply(state.messageId, state.answer, settings?.voiceReplyVoice ?? '');
  }, [state.phase, state.answering, state.speak, state.answer, state.messageId, settings?.voiceReplyVoice]);

  // The window is exactly as big as the bar, so nothing around it catches clicks.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const report = () => {
      const r = el.getBoundingClientRect();
      void invoke('voiceAnywhere:pillSize', Math.ceil(r.width) + 16, Math.ceil(r.height) + 16).catch(() => undefined);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const act = (action: VoiceAnywhereAction) => {
    if (action === 'insert') setBusy(true);
    void invoke('voiceAnywhere:action', action).catch(() => setBusy(false));
  };
  const decide = (action: ApprovalAction) => {
    setBusy(true);
    void invoke('voiceAnywhere:approve', action).catch(() => setBusy(false));
  };

  const where = state.app ? ` · ${state.app}` : '';
  const tail = partial.length > 70 ? `…${partial.slice(-70)}` : partial;

  return (
    <div className="flex h-screen w-screen items-end justify-center p-2 select-none">
      <div
        ref={root}
        data-testid="voice-pill"
        data-phase={state.phase}
        className={cn(
          // shrink-0: keep its own size and let the window grow to it; squeezed to the window instead, it wrapped into a narrow column and the window followed it.
          'shrink-0 overflow-hidden rounded-2xl border border-white/10 bg-[#1f1e1d]/95 text-white shadow-[0_6px_24px_rgba(0,0,0,0.35)] backdrop-blur',
          state.phase === 'result' ? 'w-[460px]' : 'w-max max-w-[600px]',
        )}
      >
        {state.phase === 'listening' ? (
          <div className="flex items-center gap-2.5 px-3.5 py-2">
            <span className="relative flex size-6 shrink-0 items-center justify-center rounded-full bg-[#d97757]/20">
              <Mic className="size-3.5 text-[#d97757]" />
            </span>
            <Level level={level} />
            <div className="min-w-0 max-w-[420px]">
              <div className="truncate text-[12.5px] font-medium" data-testid="voice-partial">
                {tail || `${MODE_LABEL[state.mode]}${where}`}
              </div>
              <div className="truncate text-[11px] text-white/55">
                {state.locked ? `Hands-free ${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')} · tap the keys again to finish · Esc cancels` : `${tail ? `${MODE_LABEL[state.mode]}${where} · ` : ''}Let go to finish · Esc cancels`}
              </div>
            </div>
            {state.locked && <Lock className="size-3.5 shrink-0 text-white/60" />}
          </div>
        ) : state.phase === 'transcribing' || state.phase === 'working' ? (
          <div className="flex items-center gap-2.5 px-3.5 py-2">
            <span className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-white/25 border-t-[#d97757]" />
            <div className="min-w-0 max-w-[460px]">
              <div className="truncate text-[12.5px] font-medium">{state.status ?? 'Working…'}</div>
              {state.transcript && <div className="truncate text-[11px] text-white/55">“{state.transcript}”</div>}
            </div>
            <button type="button" aria-label="Cancel" title="Cancel (Esc)" onClick={() => act('stop')} className="ml-1 rounded-full p-1 text-white/50 hover:bg-white/10 hover:text-white">
              <X className="size-3.5" />
            </button>
          </div>
        ) : state.phase === 'done' ? (
          <div className="flex items-center gap-2.5 px-3.5 py-2">
            <Check className="size-4 shrink-0 text-[#7fd1a0]" />
            <div className="min-w-0 max-w-[460px]">
              <div className="truncate text-[12.5px] font-medium">{state.status ?? 'Inserted'}</div>
              {state.transcript && <div className="truncate text-[11px] text-white/55">{state.transcript}</div>}
            </div>
          </div>
        ) : state.phase === 'error' ? (
          <div className="flex items-start gap-2.5 px-3.5 py-2">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-[#ffb4a8]" />
            <div className="max-w-[420px] text-[12.5px] leading-snug">{state.error ?? 'Something went wrong.'}</div>
            <button type="button" aria-label="Close" onClick={() => act('close')} className="rounded-full p-1 text-white/50 hover:bg-white/10 hover:text-white">
              <X className="size-3.5" />
            </button>
          </div>
        ) : state.phase === 'result' ? (
          <div className="px-3.5 pt-2.5 pb-3">
            <div className="flex items-center gap-2">
              <Sparkles className="size-3.5 shrink-0 text-[#d97757]" />
              <div className="min-w-0 flex-1 truncate text-[12px] font-medium text-white/80">
                {MODE_LABEL[state.mode]}
                {where}
              </div>
              <button type="button" aria-label="Close" title="Close (Esc)" onClick={() => act('close')} className="rounded-full p-1 text-white/50 hover:bg-white/10 hover:text-white">
                <X className="size-3.5" />
              </button>
            </div>
            {state.transcript && <div className="mt-1 line-clamp-2 text-[11.5px] text-white/50">“{state.transcript}”</div>}
            <div className="mt-2 max-h-[240px] overflow-y-auto pr-1 text-[13px] leading-relaxed whitespace-pre-wrap select-text" data-testid="voice-answer">
              {state.answer || <span className="text-white/55">{state.status ?? (state.answering ? 'Thinking…' : 'Done')}</span>}
            </div>
            {state.answering && state.answer && state.status && <div className="mt-1 text-[11px] text-white/50">{state.status}</div>}
            {state.error && <div className="mt-1.5 text-[12px] text-[#ffb4a8]">{state.error}</div>}
            {state.approval && (
              <div className="mt-2.5 rounded-xl bg-white/5 p-2.5">
                <div className="flex items-start gap-2">
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-[#d97757]" />
                  <div className="min-w-0">
                    <div className="text-[12.5px] leading-snug font-medium">{state.approval.title}</div>
                    {state.approval.detail && <div className="mt-0.5 line-clamp-3 text-[11.5px] leading-snug text-white/60">{state.approval.detail}</div>}
                  </div>
                </div>
                <div className="mt-2 flex items-center gap-1.5">
                  <PillButton tone="primary" disabled={busy} onClick={() => decide('allow')}>
                    Allow
                  </PillButton>
                  {state.approval.canAllowAll && (
                    <PillButton disabled={busy} onClick={() => decide('allow-all')}>
                      Allow until done
                    </PillButton>
                  )}
                  <PillButton disabled={busy} onClick={() => decide('deny')}>
                    Deny
                  </PillButton>
                </div>
              </div>
            )}
            <div className="mt-2.5 flex items-center gap-1.5">
              {!state.answering && (state.insertText || state.answer) && (
                <PillButton tone="primary" disabled={busy} onClick={() => act('insert')} title="Put it where you were typing">
                  <CornerDownLeft className="size-3.5" /> Insert
                </PillButton>
              )}
              {!state.answering && (state.insertText || state.answer) && (
                <PillButton onClick={() => act('copy')}>
                  <Copy className="size-3.5" /> {state.status === 'Copied' ? 'Copied' : 'Copy'}
                </PillButton>
              )}
              {state.conversationId && (
                <PillButton onClick={() => act('open')}>
                  <ExternalLink className="size-3.5" /> Open in Cellar
                </PillButton>
              )}
              <span className="flex-1" />
              {state.answering && (
                <PillButton tone="danger" onClick={() => act('stop')}>
                  <Square className="size-3" /> Stop
                </PillButton>
              )}
            </div>
          </div>
        ) : (
          <div className="h-0 w-0" />
        )}
      </div>
    </div>
  );
}
