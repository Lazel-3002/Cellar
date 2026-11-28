import { useCallback, useEffect, useRef, useState } from 'react';
import { StreamingRecorder } from './recorder';

export { encodeWav, findSilenceBoundary } from '@shared/audio';

export type DictationState = 'idle' | 'recording' | 'transcribing';

/**
 * The composer's mic button: record, show a live preview while talking, and hand the full-quality
 * transcript to `onText` on stop (see `StreamingRecorder` for how the streaming works).
 */
export function useDictation(onText: (text: string) => void, onError: (message: string) => void, options: { streaming?: boolean } = {}) {
  const [state, setState] = useState<DictationState>('idle');
  const [level, setLevel] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [partial, setPartial] = useState('');
  const recorder = useRef<StreamingRecorder | null>(null);
  const streaming = options.streaming !== false;

  useEffect(() => () => recorder.current?.cancel(), []);

  const start = useCallback(async () => {
    if (state !== 'idle') return;
    const rec = new StreamingRecorder({ streaming, onLevel: setLevel, onElapsed: setElapsed, onPartial: setPartial });
    recorder.current = rec;
    try {
      await rec.start();
      setElapsed(0);
      setPartial('');
      setState('recording');
    } catch (err) {
      recorder.current = null;
      onError(err instanceof Error ? err.message : String(err));
      setState('idle');
    }
  }, [state, onError, streaming]);

  const stop = useCallback(async () => {
    const rec = recorder.current;
    if (!rec?.recording) return;
    setState('transcribing');
    setPartial('');
    try {
      const text = await rec.stop();
      if (text === null) return;
      if (text) onText(text);
      else onError('No speech was recognized.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      if (recorder.current === rec) recorder.current = null;
      setState('idle');
    }
  }, [onText, onError]);

  const cancel = useCallback(() => {
    recorder.current?.cancel();
    recorder.current = null;
    setPartial('');
    setState('idle');
  }, []);

  return { state, level, elapsed, partial, start, stop, cancel };
}
