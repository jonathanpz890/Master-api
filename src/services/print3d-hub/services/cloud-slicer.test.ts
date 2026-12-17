import { existsSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createWorker } from '../slicer-worker';
import { sliceForQuote, streamSlice } from './cloud-slicer';

it('streams a large model, keeps pricing inputs local and rejects invalid results', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-test-'));
  const file = join(dir, 'source.stl');
  writeFileSync(file, '');
  truncateSync(file, 40 * 1024 * 1024);
  let copy = '';
  const sliceModel = vi.fn(async (path: string, material: string) => {
    copy = path;
    expect(statSync(path).size).toBe(statSync(file).size);
    if (material === 'TPU') throw new Error('MODEL_TOO_LARGE');
    return {
      weightg: material === 'PLA' ? 0 : 69,
      timeSeconds: 20148,
      material: 'PLA',
      infillDensity: 99,
      layerHeight: 0.12,
      fileKey: 'untrusted',
    };
  });
  const worker = createWorker({ sliceModel });
  try {
    await new Promise<void>((resolve) => worker.listen(0, '127.0.0.1', resolve));
    const addr = worker.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing port');
    const send = (material: string) =>
      streamSlice(
        'http://127.0.0.1:' + addr.port,
        'Bearer test',
        file,
        material,
        20,
        0.2,
        AbortSignal.timeout(5000),
      );
    await expect(send('PETG')).resolves.toEqual({
      weightg: 69,
      timeSeconds: 20148,
      material: 'PETG',
      infillDensity: 20,
      layerHeight: 0.2,
    });
    await vi.waitFor(() => expect(existsSync(copy)).toBe(false));
    truncateSync(file, 100);
    await expect(send('TPU')).rejects.toThrow('MODEL_TOO_LARGE');
    await vi.waitFor(() => expect(existsSync(copy)).toBe(false));
    await expect(send('PLA')).rejects.toThrow('Invalid result');
    expect(existsSync(file)).toBe(true);
  } finally {
    worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('fails closed for invalid worker configuration', async () => {
  vi.stubEnv('BLUEPRINT_SLICER_URL', 'https://untrusted.example');
  vi.stubEnv('BLUEPRINT_SLICER_CREDENTIALS_BASE64', 'invalid');
  try {
    await expect(
      sliceForQuote('unused', 'PLA', 20, 0.2, new AbortController().signal),
    ).rejects.toThrow('SLICER_UNAVAILABLE');
  } finally {
    vi.unstubAllEnvs();
  }
});
