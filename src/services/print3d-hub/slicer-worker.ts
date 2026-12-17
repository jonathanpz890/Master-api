import { createServer } from 'node:http2';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlicerService } from './services/slicer.service';
import { isMaterial } from './services/pricing.service';

// Private h2c listener. Cloud Run terminates TLS and enforces IAM before forwarding.
export function createWorker(slicer: Pick<SlicerService, 'sliceModel'> = new SlicerService()) {
  let busy = false;
  return createServer(async (req, res) => {
    const send = (status: number, body: object) => {
      if (!res.destroyed)
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/slice') return send(404, {});
    const material = req.headers['x-material'];
    const infill = Number(req.headers['x-infill']);
    const height = Number(req.headers['x-layer-height']);
    const size = Number(req.headers['content-length']);
    if (
      typeof material !== 'string' ||
      !isMaterial(material) ||
      !Number.isInteger(infill) ||
      infill < 10 ||
      infill > 100 ||
      ![0.12, 0.2, 0.28].includes(height) ||
      req.headers['content-type'] !== 'application/octet-stream' ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 100 * 1024 * 1024
    )
      return send(400, {});
    if (busy) return send(429, {});
    busy = true;
    const cancellation = new AbortController();
    res.once('close', () => cancellation.abort());
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), 'blueprint-'));
      const file = join(dir, 'model.stl');
      const handle = await open(file, 'wx', 0o600);
      let bytes = 0;
      try {
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > size) throw new Error('INVALID_STL_FILE');
          await handle.writeFile(chunk);
        }
      } finally {
        await handle.close();
      }
      if (bytes !== size) throw new Error('INVALID_STL_FILE');
      cancellation.signal.throwIfAborted();
      const { weightg, timeSeconds } = await slicer.sliceModel(
        file,
        material,
        infill,
        height,
        cancellation.signal,
      );
      send(200, { weightg, timeSeconds });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (['MODEL_TOO_LARGE', 'INVALID_STL_FILE'].includes(code)) send(400, { error: code });
      else send(code === 'SLICER_TIMEOUT' ? 504 : code === 'SLICER_BUSY' ? 429 : 503, {});
    } finally {
      if (dir)
        await rm(dir, { recursive: true, force: true }).catch(() =>
          console.error('Worker cleanup failed'),
        );
      busy = false;
    }
  });
}

if (require.main === module) createWorker().listen(Number(process.env.PORT || 8080), '0.0.0.0');
