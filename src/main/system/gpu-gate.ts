/**
 * Image jobs need nearly all of the graphics memory. While one holds the gate, chat models that would
 * load onto the GPU wait for it to open instead of loading next to stable-diffusion.cpp (which ends in
 * an out-of-memory error or a crawl on an 8 GB card). Models that run wholly on the CPU never wait.
 */
class GpuGate {
  private holder: string | null = null;
  private waiters: Array<() => void> = [];

  get busy(): boolean {
    return this.holder !== null;
  }

  /** Takes the gate for `who`; returns the function that opens it again, which says whether anything was waiting. */
  hold(who: string): () => boolean {
    this.holder = who;
    let released = false;
    return () => {
      if (released) return false;
      released = true;
      this.holder = null;
      const waiting = this.waiters.splice(0);
      for (const wake of waiting) wake();
      return waiting.length > 0;
    };
  }

  /** Resolves when nothing holds the gate; rejects when `signal` aborts first. */
  async whenFree(onWait?: (message: string) => void, signal?: AbortSignal): Promise<void> {
    if (!this.busy) return;
    onWait?.(`Waiting for ${this.holder} to finish…`);
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.waiters = this.waiters.filter((w) => w !== wake);
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Stopped.'));
      };
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(wake);
    });
    onWait?.('');
    // Another holder may have taken it between the wake-up and now.
    if (this.busy) return this.whenFree(onWait, signal);
  }
}

export const gpuGate = new GpuGate();

/** Whether a load config keeps the model off the GPU entirely. */
export const cpuOnly = (gpuLayers: 'auto' | 'all' | number | undefined) => gpuLayers === 0;
