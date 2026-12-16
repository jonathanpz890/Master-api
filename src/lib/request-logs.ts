import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';

type Level = 'debug' | 'info' | 'warn' | 'error';
interface Entry {
  time: number;
  level: Level;
  message: string;
  details: Record<string, unknown>;
}
export interface Trace {
  traceId: string;
  entries: Entry[];
  dropped: number;
  code?: string;
}
export const requestLogs = new AsyncLocalStorage<Trace>();
export const newTrace = (): Trace => ({
  traceId: randomUUID(),
  entries: [],
  dropped: 0,
});

// Never forward arbitrary logger metadata, headers, URL parameters or payloads to the UI.
const safeFields = [
  'code',
  'errorType',
  'statusCode',
  'providerStatus',
  'durationMs',
  'responseLength',
  'issueCount',
  'service',
  'state',
  'method',
  'material',
  'infill',
  'layerHeight',
];
function clean(value: string) {
  return value
    .slice(0, 3000)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, '[REDACTED]')
    .replace(/\b(?:set-cookie|cookie|authorization|x-api-key)\s*[:=].*/gi, '[REDACTED]')
    .replace(/, (Title|Creativity):.*/gi, ', $1: [REDACTED]')
    .replace(/\b[a-f\d]{24}\b/gi, '[ID]')
    .replace(/(?:mongodb(?:\+srv)?|https?|redis|postgres(?:ql)?):\/\/[^\s]+/gi, '[URL]')
    .replace(
      /(?:Bearer|Basic)\s+\S+|(?:password|secret|token|api[_-]?key|authorization|cookie|credential)["']?\s*[:=]\s*.+/gi,
      '[REDACTED]',
    )
    .replace(/[\w.+-]+@[\w.-]+|[\w-]{32,}|eyJ[\w.-]+/g, '[REDACTED]')
    .replace(/(["'`]).*?\1/g, '[REDACTED]')
    .slice(0, 450);
}
function diagnostics(raw: unknown) {
  const result: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object') return result;
  const data = raw as Record<string, unknown>;
  for (const key of safeFields) {
    const v = data[key];
    if (typeof v === 'string') result[key] = clean(v).slice(0, 100);
    else if (typeof v === 'number') result[key] = v;
  }
  if (Array.isArray(data.issuePaths))
    result.fields = data.issuePaths.slice(0, 10).map((k) => clean(String(k)).slice(0, 60));
  const error = raw instanceof Error ? raw : data.error;
  if (error instanceof Error) {
    result.errorType = clean(error.name);
    const code = (error as NodeJS.ErrnoException).code;
    if (code) result.errorCode = clean(String(code));
    result.reason = clean(error.message.split('\n')[0] ?? '');
    result.stack = error.stack
      ?.split('\n')
      .filter((s) => /^\s+at /.test(s))
      .slice(0, 8)
      .map((s) => clean(s.trim().replace(process.cwd() + '/', '')).slice(0, 200))
      .join('\n');
  } else if (typeof error === 'string') result.reason = clean(error);
  if (
    !(raw instanceof Error) &&
    typeof data.message === 'string' &&
    data.code !== 'DICTIONARY_ENTRY_NOT_FOUND'
  )
    result.reason = clean(data.message);
  return result;
}
function capture(level: Level, message: string, metadata?: unknown) {
  const trace = requestLogs.getStore();
  if (!trace) return;
  try {
    const entry = {
      level,
      time: Date.now(),
      message: clean(message),
      details: diagnostics(metadata),
    };
    if (trace.entries.length >= 40) {
      // Keep the initial event and prefer diagnostic failures over verbose progress.
      const index = trace.entries.findIndex((item, i) => i > 0 && item.level !== 'error');
      trace.entries.splice(index < 0 ? 1 : index, 1);
      trace.dropped++;
    }
    trace.entries.push(entry);
  } catch {
    /* Logging must never interrupt an application request. */
  }
}
// The services use both CommonJS and ESM. A named channel crosses loader boundaries.
channel('atrium.request.log').subscribe((raw) => {
  const { level, message, metadata } = raw as {
    level: Level;
    message: string;
    metadata?: unknown;
  };
  capture(level, message, metadata);
});
export function captureResponse(status: number, body: unknown) {
  const trace = requestLogs.getStore();
  if (!trace || status < 400 || !body || typeof body !== 'object') return;
  const payload = body as {
    code?: unknown;
    error?: { code?: unknown } | string;
    message?: unknown;
  };
  const code =
    payload.code ?? (typeof payload.error === 'object' ? payload.error?.code : undefined);
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) trace.code = code;
  const reason = typeof payload.error === 'string' ? payload.error : payload.message;
  if (trace.code || typeof reason === 'string') {
    capture(status >= 500 ? 'error' : 'warn', 'Application returned HTTP ' + status, {
      code: trace.code,
      ...(!trace.code && typeof reason === 'string' ? { message: reason } : {}),
    });
  }
}
