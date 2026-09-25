import { describe, expect, it } from 'vitest';
import { cpuOnly, gpuGate } from '../../src/main/system/gpu-gate';

describe('GPU gate', () => {
  it('lets requests through at once while nothing holds it', async () => {
    const messages: string[] = [];
    await gpuGate.whenFree((m) => messages.push(m));
    expect(messages).toEqual([]);
  });

  it('holds waiters until released, says who holds it, and reports that someone waited', async () => {
    const release = gpuGate.hold('Image');
    const messages: string[] = [];
    let through = false;
    const waiting = gpuGate.whenFree((m) => messages.push(m)).then(() => (through = true));
    await Promise.resolve();
    expect(through).toBe(false);
    expect(messages).toEqual(['Waiting for Image to finish…']);
    expect(release()).toBe(true);
    await waiting;
    expect(through).toBe(true);
    expect(messages.at(-1)).toBe('');
    expect(gpuGate.busy).toBe(false);
  });

  it('reports no waiters, and releasing twice does nothing', () => {
    const release = gpuGate.hold('Image');
    expect(release()).toBe(false);
    expect(release()).toBe(false);
    expect(gpuGate.busy).toBe(false);
  });

  it('stops waiting when the request is stopped', async () => {
    const release = gpuGate.hold('Image');
    const controller = new AbortController();
    const waiting = gpuGate.whenFree(undefined, controller.signal);
    controller.abort(new Error('Stopped by user'));
    await expect(waiting).rejects.toThrow('Stopped by user');
    // The stopped request no longer counts as waiting.
    expect(release()).toBe(false);
  });

  it('only a load with no GPU layers skips the gate', () => {
    expect(cpuOnly(0)).toBe(true);
    expect(cpuOnly('auto')).toBe(false);
    expect(cpuOnly('all')).toBe(false);
    expect(cpuOnly(12)).toBe(false);
    expect(cpuOnly(undefined)).toBe(false);
  });
});
