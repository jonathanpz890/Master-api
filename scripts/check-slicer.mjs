import console from 'node:console';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlicerService } from '../dist/services/print3d-hub/services/slicer.service.js';

// Each face lists its outward normal and four corners in winding order.
const facets = [];
for (const [normal, a, b, c, d] of [
  ['0 0 -1', 0, 2, 3, 1],
  ['0 0 1', 4, 5, 7, 6],
  ['0 -1 0', 0, 1, 5, 4],
  ['0 1 0', 2, 6, 7, 3],
  ['-1 0 0', 0, 4, 6, 2],
  ['1 0 0', 1, 3, 7, 5],
]) {
  for (const triangle of [
    [a, b, c],
    [a, c, d],
  ]) {
    facets.push('facet normal ' + normal, '  outer loop');
    for (const vertex of triangle) {
      const xyz = [0, 1, 2].map((axis) => ((vertex >> axis) & 1) * 10);
      facets.push('    vertex ' + xyz.join(' '));
    }
    facets.push('  endloop', 'endfacet');
  }
}
const cube = ['solid cube', ...facets, 'endsolid cube', ''].join('\n');
const dir = await mkdtemp(join(tmpdir(), 'blueprint-check-'));
try {
  process.env.BLUEPRINT_TEMP_DIR = dir;
  const path = join(dir, 'cube.stl');
  await writeFile(path, cube);
  const { weightg, timeSeconds } = await new SlicerService().sliceModel(path, 'PLA', 20, 0.2);
  assert(Number.isFinite(weightg) && weightg > 0);
  assert(Number.isFinite(timeSeconds) && timeSeconds > 0);
  console.log('Blueprint slicing passed', { weightg, timeSeconds });
} finally {
  await rm(dir, { recursive: true, force: true });
}
