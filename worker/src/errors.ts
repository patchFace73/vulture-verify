import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
export class AppError extends HTTPException {
  constructor(public code: string, message: string, status: ContentfulStatusCode = 400, public retryAfter?: number) {
    super(status, { message });
  }
}
export function assert(condition: unknown, code: string, message: string, status: ContentfulStatusCode = 400, retryAfter?: number): asserts condition {
  if (!condition) throw new AppError(code, message, status, retryAfter);
}

export async function readJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(
  req: { json: () => Promise<unknown> },
  code = 'invalid_input',
  message = '请求体必须是 JSON 对象'
): Promise<T> {
  const body = await req.json();
  assert(body !== null && typeof body === 'object' && !Array.isArray(body), code, message);
  return body as T;
}

export async function readOptionalJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(
  req: { text: () => Promise<string> },
  code = 'invalid_input',
  message = '请求体必须是 JSON 对象'
): Promise<T> {
  const raw = await req.text();
  if (!raw.trim()) return {} as T;
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new AppError('invalid_json', 'JSON 格式无效', 400); }
  assert(body !== null && typeof body === 'object' && !Array.isArray(body), code, message);
  return body as T;
}

// Provider exception text can contain SQL or credentials. Classify only this
// documented quota condition; never return the original message or cause.
export function isD1DailyQuotaError(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 4 && error instanceof Error && !seen.has(error); depth++) {
    seen.add(error);
    if (/(?:^|D1_ERROR: )Your account has exceeded D1's free tier daily row (?:read|write) limit\./.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}
