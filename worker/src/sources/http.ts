import { AppError, assert } from '../errors';

export async function withinDeadline<T>(work: Promise<T>, deadline: number, cancel?: () => void): Promise<T> {
  void work.catch(() => {});
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    cancel?.();
    throw new AppError('upstream_timeout', '上游请求超时', 504);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { cancel?.(); reject(new AppError('upstream_timeout', '上游请求超时', 504)); }, remaining);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
export function retryAfter(value: string | null, now = Date.now(), maxMs = 3_600_000) {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return now + 60_000;
  const maxAt = now + maxMs;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return Math.min(maxAt, now + Math.max(1, seconds) * 1000);
  const time = Date.parse(trimmed);
  return Number.isFinite(time) ? Math.min(maxAt, Math.max(now + 1000, time)) : now + 60_000;
}
export async function readBounded(response: Response, maxBytes: number, deadline: number): Promise<Uint8Array> {
  assert(response.body, 'upstream_empty_response', '上游响应没有正文', 502);
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0, complete = false;
  try {
    while (true) {
      const part = await withinDeadline(reader.read(), deadline, () => { void reader.cancel().catch(() => {}); });
      if (part.done) { complete = true; break; }
      size += part.value.byteLength;
      assert(size <= maxBytes, 'upstream_too_large', '上游响应超过大小上限', 502);
      parts.push(part.value);
    }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { result.set(part, offset); offset += part.length; }
    return result;
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function boundedJson<T>(response: Response, maxBytes: number, deadline: number): Promise<T> {
  const bytes = await readBounded(response, maxBytes, deadline);
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new AppError('upstream_invalid_response', '上游 JSON 响应无效', 502); }
}
