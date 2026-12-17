import { p1sSettings } from './p1s-settings';
import { afterEach, beforeEach, it, vi, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sliceForQuote } from './cloud-slicer';
let dir: string;
const call = vi.fn();
const quote = (infill = 20) =>
  sliceForQuote(join(dir, 'private.stl'), 'PETG', infill, 0.2, new AbortController().signal);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'quote-'));
  writeFileSync(join(dir, 'private.stl'), dir);
  vi.stubEnv('BLUEPRINT_CLOUDSLICER_TOKEN', 'test');
  vi.stubEnv('BLUEPRINT_CLOUDSLICER_PRINTER_ID', 'p');
  vi.stubEnv('BLUEPRINT_CLOUDSLICER_PETG_ID', 'f');
  vi.stubEnv('BLUEPRINT_SLICER_URL', '');
  vi.stubGlobal('fetch', call.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
function queue(data: unknown) {
  for (const x of [{ file_id: 'file-1' }, { quote_id: 'q' }, data, {}])
    call.mockResolvedValueOnce(Response.json(x));
}
it('polls a private model, ignores external prices, deletes and reuses only matching results', async () => {
  const success = {
    configurations: {
      printer_id: 'p',
      filament_id: 'f',
      slicer_model: 'bambu_studio',
      print_config: { ...p1sSettings(0.2, 'PETG'), infill: { fill_density: '20%' } },
    },
    quote_id: 'q',
    status: 'success',
    pricing: { filament_weight: 69, price: 99 },
    time: { estimated_time_seconds: 20000 },
  };
  queue(success);
  const q = await quote();
  expect(q).toEqual({
    weightg: 69,
    timeSeconds: 20000,
    material: 'PETG',
    infillDensity: 20,
    layerHeight: 0.2,
  });
  expect(call.mock.calls[0][1].body.get('file').name).toBe('model.stl');
  expect(JSON.parse(call.mock.calls[1][1].body)).toMatchObject({
    printer_id: 'p',
    filament_id: 'f',
    print_settings: {
      infill: { fill_density: '20%' },
      layers_and_perimeters: { layer_height: { layer_height: 0.2 } },
    },
  });
  expect(call.mock.calls[3][1].method).toBe('DELETE');
  expect(await quote()).toEqual(q);
  expect(call).toHaveBeenCalledTimes(4);
  success.configurations.print_config.infill.fill_density = '30%';
  queue(success);
  await quote(30);
  expect(call).toHaveBeenCalledTimes(8);
  success.configurations.print_config.infill.fill_density = '40%';
  success.configurations.print_config.speed.infill = 270;
  queue(success);
  await expect(quote(40)).rejects.toThrow('SLICER_UNAVAILABLE');
});
it.each([
  { quote_id: 'other', status: 'success' },
  { quote_id: 'q', status: 'failed' },
  {
    quote_id: 'q',
    status: 'success',
    pricing: { filament_weight: -1 },
    time: { estimated_time_seconds: 1 },
  },
])('rejects invalid responses and still deletes files', async (data) => {
  queue(data);
  await expect(quote()).rejects.toThrow('SLICER_UNAVAILABLE');
  expect(call.mock.calls[3][1].method).toBe('DELETE');
});
it('does not upload for unconfigured materials', async () => {
  vi.stubEnv('BLUEPRINT_CLOUDSLICER_PETG_ID', '');
  await expect(quote()).rejects.toThrow('SLICER_UNAVAILABLE');
  expect(call).not.toHaveBeenCalled();
});

it.each([0.12, 0.2, 0.28])('caps nominal extrusion speeds at layer height %s', (height) => {
  for (const material of ['PETG', 'PLA', 'TPU']) {
    const profile = p1sSettings(height, material);
    expect(profile.acceleration.travel).toBe(9000);
    for (const [name, value] of Object.entries(profile.speed)) {
      if (name.startsWith('travel') || typeof value !== 'number') continue;
      expect(value * 0.5 * Math.max(height, 0.2)).toBeLessThanOrEqual(
        material === 'TPU' ? 3.2 : 12,
      );
    }
  }
});
