import { p1sSettings } from './p1s-settings';
import { openAsBlob, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import type { SlicingResult } from './slicer.service';

const base = 'https://api.cloudslicer3d.com/v1';
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const positive = z.number().positive();
const result = z.object({
  time: z.object({ estimated_time_seconds: positive }),
  pricing: z.object({ filament_weight: positive }),
  model_scale_factor: z.literal(1).nullish(),
});
const cache = new Map<string, { until: number; value: SlicingResult }>();
let cooldown = 0;

export async function providerQuote(
  file: string,
  material: string,
  infillDensity: number,
  layerHeight: number,
  signal: AbortSignal,
): Promise<SlicingResult | undefined> {
  const token = process.env.BLUEPRINT_CLOUDSLICER_TOKEN;
  const printer_id = process.env.BLUEPRINT_CLOUDSLICER_PRINTER_ID;
  const filament_id = process.env['BLUEPRINT_CLOUDSLICER_' + material + '_ID'];
  if (!token || !printer_id || !filament_id) return;
  const profile = p1sSettings(layerHeight, material);
  const hash = createHash('sha256').update(
    JSON.stringify([printer_id, filament_id, material, infillDensity, layerHeight]),
  );
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  const key = hash.digest('hex');
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return { ...hit.value };
  if (Date.now() < cooldown) return;
  const headers = { Authorization: 'Bearer ' + token };
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(base + path, {
      ...init,
      headers: { ...headers, ...init.headers },
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 402, 403, 429].includes(response.status)) cooldown = Date.now() + 60000;
      throw new Error('Provider unavailable');
    }
    return response.json();
  };
  const form = new FormData();
  form.append('file', await openAsBlob(file, { type: 'application/octet-stream' }), 'model.stl');
  const { file_id } = z
    .object({ file_id: id })
    .parse(await request('/file', { method: 'POST', body: form }));
  try {
    const { quote_id } = z.object({ quote_id: id }).parse(
      await request('/quote/fdm/' + file_id, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          printer_id,
          filament_id,
          slicer_model: 'bambu_studio',
          print_settings: {
            auto_orient: false,
            model_units: 'mm',
            infill: { fill_density: infillDensity + '%' },
            ...profile,
          },
        }),
      }),
    );
    for (let delay = 400; ; delay = Math.min(2000, delay * 1.5)) {
      const data = await request('/quote/' + quote_id);
      if (data.quote_id !== quote_id) throw new Error('Unexpected quote');
      if (data.status === 'success') {
        const config = data.configurations;
        const applied = config?.print_config;
        if (
          config?.printer_id !== printer_id ||
          config?.filament_id !== filament_id ||
          config?.slicer_model !== 'bambu_studio' ||
          applied?.infill?.fill_density !== infillDensity + '%' ||
          applied?.layers_and_perimeters?.layer_height?.layer_height !== layerHeight ||
          (['speed', 'acceleration', 'overhang', 'extrusion_width'] as const).some((group) =>
            Object.entries(profile[group]).some(
              ([name, value]) => applied?.[group]?.[name] !== value,
            ),
          )
        )
          throw new Error('Unexpected print settings');
        const { time, pricing } = result.parse(data);
        const value = {
          weightg: pricing.filament_weight,
          timeSeconds: time.estimated_time_seconds,
          material,
          infillDensity,
          layerHeight,
        };
        if (cache.size >= 256) cache.delete(cache.keys().next().value!);
        cache.set(key, { until: Date.now() + 3600000, value });
        return { ...value };
      }
      if (!['pending', 'processing', 'running', 'queued', 'in_progress'].includes(data.status))
        throw new Error('Failed quote');
      await pause(delay, undefined, { signal });
    }
  } finally {
    try {
      const response = await fetch(base + '/file/' + file_id, {
        method: 'DELETE',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      await response.body?.cancel();
      if (!response.ok && response.status !== 404) throw new Error();
    } catch {
      console.warn('Cloud Slicer file cleanup could not be confirmed');
    }
  }
}
