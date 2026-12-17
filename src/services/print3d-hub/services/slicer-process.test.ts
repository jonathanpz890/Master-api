import { expect, test } from 'vitest';
import { runSlicer } from './slicer-process';

test('bounds hung slices and cancels abandoned work', async () => {
  const hang = ['-e', 'setInterval(()=>{},1000)'];
  await expect(runSlicer(process.execPath, hang, undefined, 100)).rejects.toThrow('SLICER_TIMEOUT');
  const controller = new AbortController();
  const running = runSlicer(process.execPath, hang, controller.signal);
  controller.abort();
  await expect(running).rejects.toThrow('SLICER_CANCELLED');
  await expect(runSlicer(process.execPath, hang, controller.signal)).rejects.toThrow(
    'SLICER_CANCELLED',
  );
});
test('drains verbose output and retains model validation errors', async () => {
  await expect(
    runSlicer(process.execPath, ['-e', "console.log('x'.repeat(2000000))"]),
  ).resolves.toBeUndefined();
  await expect(
    runSlicer(process.execPath, ['-e', "console.error('empty file');process.exitCode=1"]),
  ).rejects.toThrow('INVALID_STL_FILE');
});
