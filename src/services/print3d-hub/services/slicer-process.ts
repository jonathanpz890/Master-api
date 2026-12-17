import { spawn } from 'node:child_process';

// xvfb-run launches both Xvfb and Bambu. Killing just the wrapper leaves them running.
export function runSlicer(
  executable: string,
  args: string[],
  signal?: AbortSignal,
  timeoutMs = 120_000,
) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('SLICER_CANCELLED'));
    const grouped = process.platform !== 'win32';
    const child = spawn(executable, args, { detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    let failure: string | undefined;
    let invalid = false;
    let oversized = false;
    let tail = '';
    const inspect = (chunk: Buffer) => {
      const text = tail + chunk.toString();
      invalid ||= /Loading of a model file failed|empty file/.test(text);
      oversized ||= /Nothing to be sliced|no object is fully inside|printable_height/.test(text);
      tail = text.slice(-64);
    };
    child.stdout.on('data', inspect);
    child.stderr.on('data', inspect);
    const stop = (reason: string) => {
      if (failure || !child.pid) return;
      failure = reason;
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // The process group may already have exited.
        child.kill('SIGKILL');
      }
    };
    const cancel = () => stop('SLICER_CANCELLED');
    const timer = setTimeout(() => stop('SLICER_TIMEOUT'), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('error', () => {
      failure ??= 'SLICER_UNAVAILABLE';
    });
    child.once('close', (code, killedBy) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (failure) return reject(new Error(failure));
      if (code === 0) return resolve();
      if (code === 126 || code === 127) return reject(new Error('SLICER_UNAVAILABLE'));
      if (oversized) return reject(new Error('MODEL_TOO_LARGE'));
      if (invalid) return reject(new Error('INVALID_STL_FILE'));
      reject(new Error('Slicer exited: ' + (killedBy ?? code)));
    });
  });
}
