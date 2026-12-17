import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { expect, test, vi } from 'vitest';

test('missing slicer returns a safe 503, cleans uploads and releases job slots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'missing-engine-'));
  try {
    vi.stubEnv('BLUEPRINT_TEMP_DIR', dir);
    vi.stubEnv('BLUEPRINT_BAMBU_STUDIO_PATH', join(dir, 'missing'));
    const { default: router } = await import('./slicer.routes');
    const app = express().use(router);
    vi.stubEnv('PATH', dir);
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await request(app)
        .post('/slice')
        .attach('file', Buffer.from('solid cube'), 'cube.stl');
      expect(response.status).toBe(503);
      expect(response.body.error).toBe('Slicing engine unavailable');
      expect(response.text).not.toContain(dir);
    }
    expect(await readdir(join(dir, 'uploads'))).toEqual([]);
    expect(await readdir(join(dir, 'jobs'))).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
