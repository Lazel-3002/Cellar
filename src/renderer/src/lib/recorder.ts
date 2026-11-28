import { encodeWav, findSilenceBoundary, SPEECH_SAMPLE_RATE as SAMPLE_RATE } from '@shared/audio';
import { invoke } from './ipc';

/** Decode a recording and resample it to 16 kHz mono. */
async function toSpeechSamples(blob: Blob): Promise<Float32Array> {
  const context = new AudioContext();
  try {
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    const length = Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE));
    const offline = new OfflineAudioContext(1, length, SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  } finally {
    void context.close();
  }
}

/** How often the tail of the recording is re-transcribed for the live preview. */
const PARTIAL_INTERVAL_MS = 1200;
/** Once the uncommitted tail is longer than this, look for a pause to commit at. */
const COMMIT_AFTER_MS = 8000;
/** Below this there is nothing to transcribe yet. */
const MIN_TAIL_MS = 400;

const join = (a: string, b: string) => (a && b ? `${a} ${b}` : a || b);

export interface RecorderOptions {
  /** Re-transcribe while recording for a live preview (and commit settled text at pauses). */
  streaming: boolean;
  /** A microphone's deviceId; the system default when empty or unplugged. */
  deviceId?: string;
  /** 0–1, about ten times a second. */
  onLevel?: (level: number) => void;
  onElapsed?: (seconds: number) => void;
  onPartial?: (text: string) => void;
}

/** A friendly sentence for a failed getUserMedia. */
export function micErrorMessage(err: unknown): string {
  if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) return 'Cellar is not allowed to use the microphone. Check Windows Settings → Privacy → Microphone.';
  if (err instanceof DOMException && err.name === 'NotFoundError') return 'No microphone was found. Plug one in, or pick another in Settings → Voice.';
  return err instanceof Error ? err.message : String(err);
}

/**
 * Records from the microphone and transcribes with whisper.cpp in the main process.
 *
 * Transcription is streaming: every ~1.2s the part of the clip that has not been committed yet is
 * re-transcribed with greedy decoding for a live preview, and once that tail grows past ~8s the text
 * up to the last natural pause is transcribed at full quality and *committed* — frozen, never
 * decoded again. So the work per tick stays bounded no matter how long someone talks, instead of
 * re-decoding the whole recording each time.
 *
 * Stopping transcribes only what is still uncommitted, at full quality, and appends it. A short
 * recording never commits anything, so it is transcribed whole in one pass.
 */
export class StreamingRecorder {
  private media: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  /** Text already transcribed at full quality, and how much audio it covers. */
  private committed = { text: '', samples: 0 };
  private teardown: (() => void) | null = null;
  private cancelled = false;
  private finished: Promise<string | null> | null = null;
  private settle: { resolve: (text: string | null) => void; reject: (err: Error) => void } | null = null;

  constructor(private readonly options: RecorderOptions) {}

  get recording(): boolean {
    return this.media?.state === 'recording';
  }

  /** Opens the microphone and starts recording; throws a sentence when it cannot. */
  async start(): Promise<void> {
    const constraints = { channelCount: 1, echoCancellation: true, noiseSuppression: true };
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: this.options.deviceId ? { ...constraints, deviceId: { exact: this.options.deviceId } } : constraints });
    } catch (err) {
      // The chosen microphone is unplugged: the default one is better than none.
      if (!this.options.deviceId || !(err instanceof DOMException) || (err.name !== 'OverconstrainedError' && err.name !== 'NotFoundError')) throw new Error(micErrorMessage(err));
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
      } catch (fallback) {
        throw new Error(micErrorMessage(fallback));
      }
    }
    const media = new MediaRecorder(stream, MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? { mimeType: 'audio/webm;codecs=opus' } : undefined);
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    audio.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const started = Date.now();
    const meter = setInterval(() => {
      analyser.getByteTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
      this.options.onLevel?.(Math.min(1, peak / 64));
      this.options.onElapsed?.(Math.floor((Date.now() - started) / 1000));
    }, 100);

    let working = false;
    const tick = async () => {
      if (working || this.chunks.length === 0 || !this.options.streaming) return;
      working = true;
      try {
        const samples = await toSpeechSamples(new Blob(this.chunks.slice(), { type: media.mimeType }));
        if (this.media !== media || this.cancelled) return;
        const tail = samples.subarray(this.committed.samples);
        if (tail.length < (SAMPLE_RATE * MIN_TAIL_MS) / 1000) return;

        // Long enough to have a settled part: freeze everything up to the last pause.
        if (tail.length > (SAMPLE_RATE * COMMIT_AFTER_MS) / 1000) {
          const boundary = findSilenceBoundary(tail);
          if (boundary) {
            const settled = await invoke('voice:transcribe', encodeWav(tail.slice(0, boundary)));
            if (this.media !== media || this.cancelled) return;
            this.committed = { text: join(this.committed.text, settled.text), samples: this.committed.samples + boundary };
            this.options.onPartial?.(this.committed.text);
            return;
          }
        }
        const { text } = await invoke('voice:transcribe', encodeWav(tail.slice()), undefined, true);
        if (this.media === media && !this.cancelled) this.options.onPartial?.(join(this.committed.text, text));
      } catch {
        // A failed tick just skips; stopping still transcribes what is left at full quality.
      } finally {
        working = false;
      }
    };
    const preview = setInterval(() => void tick(), PARTIAL_INTERVAL_MS);

    this.teardown = () => {
      clearInterval(meter);
      clearInterval(preview);
      stream.getTracks().forEach((t) => t.stop());
      void audio.close();
      this.teardown = null;
      this.options.onLevel?.(0);
    };
    this.cancelled = false;
    this.chunks = [];
    this.committed = { text: '', samples: 0 };
    this.finished = new Promise<string | null>((resolve, reject) => {
      this.settle = { resolve, reject };
    });
    // A cancelled recording never resolves for anyone; keep that from surfacing as an unhandled rejection.
    this.finished.catch(() => undefined);
    media.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    media.onstop = async () => {
      this.teardown?.();
      const settle = this.settle;
      this.settle = null;
      if (this.cancelled || this.chunks.length === 0) {
        settle?.resolve(null);
        return;
      }
      try {
        const samples = await toSpeechSamples(new Blob(this.chunks, { type: media.mimeType }));
        const tail = samples.subarray(this.committed.samples);
        const { text } = tail.length ? await invoke('voice:transcribe', encodeWav(tail.slice())) : { text: '' };
        settle?.resolve(join(this.committed.text, text));
      } catch (err) {
        settle?.reject(err instanceof Error ? err : new Error(String(err)));
      } finally {
        this.committed = { text: '', samples: 0 };
      }
    };
    this.media = media;
    media.start(250);
  }

  /** Stops and returns everything said, transcribed at full quality: '' when nothing was recognized, null when nothing was recorded. */
  stop(): Promise<string | null> {
    if (this.media?.state === 'recording') this.media.stop();
    return this.finished ?? Promise.resolve(null);
  }

  /** Stops without transcribing. */
  cancel(): void {
    this.cancelled = true;
    if (this.media?.state === 'recording') this.media.stop();
    else this.teardown?.();
  }
}
