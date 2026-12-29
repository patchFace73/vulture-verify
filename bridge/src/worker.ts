export interface BridgeEnv { DB: D1Database; BUCKET: R2Bucket; DOMAINS: string[]; INGEST_URL: string; INGEST_TOKEN: string }
type DeliveryState = 'staging' | 'ready' | 'delivered' | 'rejected' | 'dead';
interface Delivery {
  id: string; recipient: string; raw_hash: string; received_at: number; state: DeliveryState;
  attempts: number; next_attempt_at: number; lease_until: number; envelope_from?: string;
}
export interface DeliverOutcome {
  status: 'delivered' | 'rejected' | 'dead' | 'retry' | 'skipped';
  smtpReason?: string;
  errorCode?: string;
  bytes?: number;
}
const MAX_BYTES = 25 * 1024 * 1024;
const ORPHAN_STAGING_MS = 3_600_000;
function validDomain(domain: string) {
  if (!domain || domain.length > 253) return false;
  const labels = domain.toLowerCase().split('.');
  return labels.length >= 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}
function configuration(env: BridgeEnv) {
  const url = new URL(env.INGEST_URL);
  if (url.protocol !== 'https:' || url.pathname !== '/internal/ingest' || url.username || url.password || url.search || url.hash || !/^[a-f0-9]{64,128}$/i.test(env.INGEST_TOKEN)) throw new Error('Invalid bridge configuration');
  if (!Array.isArray(env.DOMAINS) || !env.DOMAINS.length || !env.DOMAINS.every(domain => typeof domain === 'string' && validDomain(domain))) throw new Error('Invalid bridge domains');
  return url.href;
}
async function hash(bytes: Uint8Array) {
  const input = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : bytes.slice().buffer;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', input)), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function readRaw(stream: ReadableStream<Uint8Array>, expectedSize = 0) {
  const reader = stream.getReader();
  const prealloc = expectedSize > 0 && expectedSize <= MAX_BYTES ? new Uint8Array(expectedSize) : null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      const chunk = item.value;
      if (size + chunk.length > MAX_BYTES) { await reader.cancel(); throw new Error('mail_too_large'); }
      if (prealloc && size + chunk.length <= prealloc.byteLength) prealloc.set(chunk, size);
      else chunks.push(chunk);
      size += chunk.length;
    }
  } finally { reader.releaseLock(); }
  if (!size) throw new Error('mail_empty');
  if (prealloc && chunks.length === 0) return size === prealloc.byteLength ? prealloc : prealloc.subarray(0, size);
  const bytes = new Uint8Array(size);
  let position = 0;
  if (prealloc && size > prealloc.byteLength) { bytes.set(prealloc, 0); position = prealloc.byteLength; }
  for (const chunk of chunks) { bytes.set(chunk, position); position += chunk.length; }
  return bytes;
}
const key = (id: string) => `deliveries/${id}.eml`;
export async function stage(env: BridgeEnv, recipient: string, raw: Uint8Array, receivedAt: number, envelopeFrom = '') {
  const from = envelopeFrom.trim().toLowerCase().slice(0, 320), now = Date.now();
  const rawHash = await hash(raw), id = await hash(new TextEncoder().encode(`${recipient}\n${rawHash}`));
  const stageToken = crypto.randomUUID(), leaseUntil = now + 60_000;
  await env.DB.prepare('INSERT OR IGNORE INTO bridge_deliveries(id,recipient,raw_hash,received_at,envelope_from,lease_token,lease_until) VALUES(?,?,?,?,?,?,?)')
    .bind(id, recipient, rawHash, receivedAt, from, stageToken, leaseUntil).run();
  // Acquire a single-writer staging lease BEFORE writing R2 so a concurrent
  // redelivery can never overwrite or leak an object racing a 422 delete or cleanup().
  const claimedStage = await env.DB.prepare(`UPDATE bridge_deliveries SET
    state='staging',
    received_at=CASE WHEN state IN ('rejected','dead') THEN ? ELSE received_at END,
    envelope_from=CASE WHEN state IN ('rejected','dead') THEN ? ELSE envelope_from END,
    attempts=CASE WHEN state IN ('rejected','dead') THEN 0 ELSE attempts END,
    next_attempt_at=CASE WHEN state IN ('rejected','dead') THEN 0 ELSE next_attempt_at END,
    error_code=CASE WHEN state IN ('rejected','dead') THEN NULL ELSE error_code END,
    needs_cleanup=CASE WHEN state IN ('rejected','dead') THEN 0 ELSE needs_cleanup END,
    lease_token=?,lease_until=?
    WHERE id=? AND (
      (state='staging' AND (lease_token=? OR lease_until<=?)) OR
      (state IN ('rejected','dead') AND lease_until<=?)
    ) RETURNING state`).bind(receivedAt, from, stageToken, leaseUntil, id, stageToken, now, now).first<{ state: DeliveryState }>();
  if (!claimedStage) {
    const receipt = await env.DB.prepare('SELECT state,lease_until FROM bridge_deliveries WHERE id=?').bind(id).first<{ state: DeliveryState; lease_until: number }>();
    if (receipt?.state === 'delivered') return { id, rawHash, alreadyDelivered: true, busy: false };
    if (receipt?.state === 'ready' && receipt.lease_until <= now) return { id, rawHash, alreadyDelivered: false, busy: false };
    return { id, rawHash, alreadyDelivered: false, busy: true };
  }
  try {
    await env.BUCKET.put(key(id), raw, { httpMetadata: { contentType: 'message/rfc822' } });
  } catch (error) {
    // Release the staging lease immediately so sweep() can resume without waiting 60s.
    await env.DB.prepare("UPDATE bridge_deliveries SET lease_token=NULL,lease_until=0 WHERE id=? AND state='staging' AND lease_token=?")
      .bind(id, stageToken).run().catch(() => {});
    throw error;
  }
  const staged = await env.DB.prepare(`UPDATE bridge_deliveries SET
    state='ready',lease_token=NULL,lease_until=0,next_attempt_at=0,error_code=NULL,needs_cleanup=1
    WHERE id=? AND state='staging' AND lease_token=?`).bind(id, stageToken).run();
  if (staged.meta.changes !== 1) {
    // Lost our 60s staging lease while BUCKET.put was in flight: mark terminal
    // rows for cleanup (or insert a cleanup tombstone if a 422 delete removed
    // the row) without blindly deleting an active owner's R2 object.
    await env.DB.prepare("UPDATE bridge_deliveries SET needs_cleanup=1 WHERE id=? AND state IN ('delivered','rejected','dead')").bind(id).run();
    await env.DB.prepare("INSERT OR IGNORE INTO bridge_deliveries(id,recipient,raw_hash,received_at,envelope_from,state,needs_cleanup) VALUES(?,?,?,?,?,'rejected',1)")
      .bind(id, recipient, rawHash, receivedAt, from).run();
    await cleanup(env, id);
    const current = await env.DB.prepare('SELECT state FROM bridge_deliveries WHERE id=?').bind(id).first<{ state: DeliveryState }>();
    if (current?.state === 'delivered') return { id, rawHash, alreadyDelivered: true, busy: false };
    return { id, rawHash, alreadyDelivered: false, busy: true };
  }
  return { id, rawHash, alreadyDelivered: false, busy: false };
}
async function cleanup(env: BridgeEnv, id: string, now = Date.now()) {
  const lease = crypto.randomUUID();
  const claimed = await env.DB.prepare(
    "UPDATE bridge_deliveries SET lease_token=?,lease_until=? WHERE id=? AND state IN ('delivered','rejected','dead') AND needs_cleanup=1 AND lease_until<=? RETURNING state"
  ).bind(lease, now + 60_000, id, now).first<{ state: DeliveryState }>();
  if (!claimed) return;
  try {
    // Delete R2 FIRST while holding the lease so a crash before D1 update never
    // strands an unreferenced R2 object, and stage() cannot race a delete.
    await env.BUCKET.delete(key(id));
    if (claimed.state === 'rejected') {
      await env.DB.prepare("DELETE FROM bridge_deliveries WHERE id=? AND state='rejected' AND lease_token=?").bind(id, lease).run();
    } else {
      await env.DB.prepare("UPDATE bridge_deliveries SET needs_cleanup=0,lease_token=NULL,lease_until=0 WHERE id=? AND lease_token=?").bind(id, lease).run();
    }
  } catch {
    await env.DB.prepare("UPDATE bridge_deliveries SET lease_token=NULL,lease_until=0,needs_cleanup=1 WHERE id=? AND lease_token=?").bind(id, lease).run();
  }
}
async function readBoundedText(response: Response, maxBytes = 16384): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  let text = '', size = 0;
  try {
    const decoder = new TextDecoder();
    while (true) {
      const item = await reader.read();
      if (item.done) { text += decoder.decode(); break; }
      size += item.value.length;
      if (size > maxBytes) throw new Error('large_receipt');
      text += decoder.decode(item.value, { stream: true });
    }
    return text;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function deliver(env: BridgeEnv, id: string, now = Date.now(), inlineRaw?: Uint8Array, inlineRawHash?: string): Promise<DeliverOutcome> {
  const endpoint = configuration(env), token = crypto.randomUUID();
  const claimed = await env.DB.prepare("UPDATE bridge_deliveries SET lease_token=?,lease_until=?,attempts=attempts+1 WHERE id=? AND state='ready' AND next_attempt_at<=? AND lease_until<=? RETURNING *")
    .bind(token, now + 90000, id, now, now).first<Delivery>();
  if (!claimed) return { status: 'skipped' };
  let errorCode = 'bridge_network', terminalCleanup = false, processedBytes = 0;
  try {
    let raw: Uint8Array;
    if (inlineRaw && (inlineRawHash ? inlineRawHash === claimed.raw_hash : await hash(inlineRaw) === claimed.raw_hash)) {
      raw = inlineRaw;
    } else {
      const object = await env.BUCKET.get(key(id));
      if (!object || object.size > MAX_BYTES) { errorCode = 'bridge_raw_missing'; throw new Error(errorCode); }
      raw = new Uint8Array(await object.arrayBuffer());
      if (await hash(raw) !== claimed.raw_hash) { errorCode = 'bridge_raw_corrupt'; throw new Error(errorCode); }
    }
    processedBytes = raw.byteLength;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${env.INGEST_TOKEN}`, 'Content-Type': 'message/rfc822',
      'X-Envelope-To': claimed.recipient, 'X-Delivery-Id': claimed.id, 'X-Received-At': String(claimed.received_at)
    };
    if (claimed.envelope_from) headers['X-Envelope-From'] = claimed.envelope_from;
    const response = await fetch(endpoint, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30000), headers, body: raw as unknown as BodyInit });
    let rejected: { code: string; reason: string } | null = null;
    try {
      if (response.status === 422) {
        const text = await readBoundedText(response).catch(() => '');
        let parsed: { status?: string; permanent?: boolean; code?: string; smtp_reason?: string } | null = null;
        try { parsed = JSON.parse(text); } catch { parsed = null; }
        if (parsed?.status === 'rejected' && parsed.permanent === true) {
          rejected = {
            code: typeof parsed.code === 'string' && /^[a-z0-9_]{1,64}$/i.test(parsed.code) ? parsed.code : 'rejected',
            reason: typeof parsed.smtp_reason === 'string' && /^[\x20-\x7e]{1,200}$/.test(parsed.smtp_reason) ? parsed.smtp_reason : 'Message rejected by recipient policy'
          };
        } else {
          errorCode = 'bridge_http_422';
          throw new Error(errorCode);
        }
      } else {
        errorCode = `bridge_http_${response.status}`;
        if (!response.ok) throw new Error(errorCode);
        // A bounded explicit receipt prevents a proxy's HTML 200 from losing mail.
        const text = await readBoundedText(response);
        if (!text) throw new Error('empty_receipt');
        errorCode = 'bridge_invalid_receipt';
        const receipt = JSON.parse(text) as { status?: string; message_id?: string; received_at?: string; deduplicated?: boolean };
        const parsedTime = Date.parse(receipt.received_at || '');
        const validTime = receipt.deduplicated === true
          ? Number.isFinite(parsedTime) && parsedTime > 0 && parsedTime <= Math.max(claimed.received_at, now + 120_000)
          : parsedTime === claimed.received_at;
        if (receipt.status !== 'ok' || typeof receipt.message_id !== 'string' || !receipt.message_id || !validTime) throw new Error(errorCode);
        errorCode = 'bridge_d1_confirm';
      }
    } finally { void response.body?.cancel().catch(() => {}); }

    if (rejected) {
      // Remove the rejected receipt row once R2 is clean so a later redelivery
      // re-evaluates policy cleanly. Fall back to state='rejected' if R2 delete fails.
      let r2Deleted = false;
      try { await env.BUCKET.delete(key(id)); r2Deleted = true; } catch { r2Deleted = false; }
      if (r2Deleted) {
        await env.DB.prepare('DELETE FROM bridge_deliveries WHERE id=? AND lease_token=?').bind(id, token).run();
      } else {
        await env.DB.prepare("UPDATE bridge_deliveries SET state='rejected',delivered_at=?,lease_token=NULL,lease_until=0,error_code=?,needs_cleanup=1 WHERE id=? AND lease_token=?")
          .bind(Date.now(), rejected.code, id, token).run();
      }
      return { status: 'rejected', smtpReason: rejected.reason, bytes: processedBytes };
    }
    const result = await env.DB.prepare("UPDATE bridge_deliveries SET state='delivered',delivered_at=?,lease_token=NULL,lease_until=0,error_code=NULL,needs_cleanup=1 WHERE id=? AND lease_token=?")
      .bind(Date.now(), id, token).run();
    terminalCleanup = result.meta.changes === 1;
    if (terminalCleanup) await cleanup(env, id, Date.now());
    return { status: 'delivered', bytes: processedBytes };
  } catch {
    const permanentDead = errorCode === 'bridge_raw_corrupt'
      || errorCode === 'bridge_http_409'
      || errorCode === 'bridge_http_413'
      || (errorCode === 'bridge_raw_missing' && now - claimed.received_at >= ORPHAN_STAGING_MS)
      || claimed.attempts >= 72;
    if (permanentDead) {
      await env.DB.prepare("UPDATE bridge_deliveries SET state='dead',lease_token=NULL,lease_until=0,error_code=?,needs_cleanup=1 WHERE id=? AND lease_token=?")
        .bind(errorCode, id, token).run();
      await cleanup(env, id, now);
      console.warn(JSON.stringify({ event: 'bridge_dead', delivery_id: id, error_code: errorCode, attempt: claimed.attempts }));
      return { status: 'dead', errorCode, bytes: processedBytes };
    }
    const delay = Math.min(3600000, 5000 * 2 ** Math.min(claimed.attempts - 1, 10));
    await env.DB.prepare('UPDATE bridge_deliveries SET next_attempt_at=?,lease_token=NULL,lease_until=0,error_code=? WHERE id=? AND lease_token=?')
      .bind(now + delay, errorCode, id, token).run();
    console.warn(JSON.stringify({ event: 'bridge_retry', delivery_id: id, error_code: errorCode, attempt: claimed.attempts }));
    return { status: 'retry', bytes: processedBytes };
  }
}
const SWEEP_BYTE_BUDGET = 32 * 1024 * 1024;
export async function sweep(env: BridgeEnv, now = Date.now()) {
  configuration(env);
  const done = await env.DB.prepare("SELECT id FROM bridge_deliveries WHERE state IN ('delivered','rejected','dead') AND needs_cleanup=1 AND lease_until<=? LIMIT 20").bind(now).all<{ id: string }>();
  for (const item of done.results) await cleanup(env, item.id, now);
  const staged = await env.DB.prepare("SELECT id,received_at FROM bridge_deliveries WHERE state='staging' AND next_attempt_at<=? AND lease_until<=? ORDER BY next_attempt_at,received_at LIMIT 10").bind(now, now).all<{ id: string; received_at: number }>();
  for (const item of staged.results) {
    if (await env.BUCKET.head(key(item.id))) {
      await env.DB.prepare("UPDATE bridge_deliveries SET state='ready',next_attempt_at=0,error_code=NULL,lease_token=NULL,lease_until=0,needs_cleanup=1 WHERE id=? AND state='staging' AND lease_until<=?").bind(item.id, now).run();
    } else if (now - item.received_at >= ORPHAN_STAGING_MS) {
      // Staging rows whose R2 put never succeeded and outlived the grace window
      // are marked dead so cron stops polling R2 indefinitely.
      await env.DB.prepare("UPDATE bridge_deliveries SET state='dead',error_code='bridge_orphan_staging',needs_cleanup=0 WHERE id=? AND state='staging' AND lease_until<=?").bind(item.id, now).run();
    } else {
      await env.DB.prepare("UPDATE bridge_deliveries SET next_attempt_at=?,error_code='bridge_raw_missing' WHERE id=? AND state='staging' AND lease_until<=?").bind(now + 60000, item.id, now).run();
    }
  }
  const pending = await env.DB.prepare("SELECT id FROM bridge_deliveries WHERE state='ready' AND next_attempt_at<=? AND lease_until<=? ORDER BY received_at LIMIT 10").bind(now, now).all<{ id: string }>();
  let bytesUsed = 0;
  for (const item of pending.results) {
    const meta = await env.BUCKET.head(key(item.id));
    if (meta && bytesUsed > 0 && bytesUsed + meta.size > SWEEP_BYTE_BUDGET) continue;
    const outcome = await deliver(env, item.id, now);
    bytesUsed += outcome.bytes ?? meta?.size ?? 0;
    if (bytesUsed >= SWEEP_BYTE_BUDGET) break;
  }
  // Prune cleaned delivered/dead receipts older than 30 days using partial indexes
  // bridge_prune_delivered and bridge_prune_dead so idle cron reads stay O(1).
  await env.DB.batch([
    env.DB.prepare("DELETE FROM bridge_deliveries WHERE id IN (SELECT id FROM bridge_deliveries INDEXED BY bridge_prune_delivered WHERE state='delivered' AND needs_cleanup=0 AND delivered_at<=? LIMIT 200)")
      .bind(now - 30 * 86400_000),
    env.DB.prepare("DELETE FROM bridge_deliveries WHERE id IN (SELECT id FROM bridge_deliveries INDEXED BY bridge_prune_dead WHERE state='dead' AND needs_cleanup=0 AND received_at<=? LIMIT 200)")
      .bind(now - 30 * 86400_000)
  ]);
  if (!staged.results.length && !pending.results.length && !done.results.length) return;
  const counts = await env.DB.prepare("SELECT state,COUNT(*) AS count,MIN(received_at) AS oldest_received_at FROM bridge_deliveries WHERE state IN ('staging','ready') GROUP BY state").all();
  console.info(JSON.stringify({ event: 'bridge_backlog', counts: counts.results }));
}
export async function email(message: ForwardableEmailMessage, env: BridgeEnv) {
  const receivedAt = Date.now(); configuration(env);
  const recipient = message.to.trim().toLowerCase(), parts = recipient.split('@');
  if (parts.length !== 2 || !parts[0] || recipient.length > 320 || !env.DOMAINS.map(domain => domain.toLowerCase()).includes(parts[1])) { message.setReject('Recipient domain is not configured'); return; }
  if (message.rawSize > MAX_BYTES) { message.setReject('Mail exceeds 25 MiB'); return; }
  let raw: Uint8Array;
  try { raw = await readRaw(message.raw, message.rawSize); }
  catch (error) { if (error instanceof Error && ['mail_too_large','mail_empty'].includes(error.message)) { message.setReject('Mail is empty or exceeds 25 MiB'); return; } throw error; }
  const envelopeFrom = (message.from || '').trim().toLowerCase();
  const { id, rawHash, alreadyDelivered, busy } = await stage(env, recipient, raw, receivedAt, envelopeFrom);
  if (alreadyDelivered) return;
  if (busy) throw new Error('bridge_delivery_busy');
  // Durable outbox is the acknowledgement boundary. Network failure schedules
  // cron recovery; storage failure or busy lease propagates so MTA retries (4xx).
  // Permanent 422 rejections from the target app propagate back to SMTP.
  const outcome = await deliver(env, id, Date.now(), raw, rawHash);
  if (outcome.status === 'rejected') message.setReject(outcome.smtpReason || 'Message rejected by recipient policy');
  else if (outcome.status === 'dead') {
    if (outcome.errorCode === 'bridge_http_413') message.setReject('Mail exceeds 25 MiB');
    else throw new Error(outcome.errorCode || 'bridge_dead');
  } else if (outcome.status === 'skipped') {
    const checkNow = Date.now();
    const current = await env.DB.prepare('SELECT state,attempts,lease_until,next_attempt_at FROM bridge_deliveries WHERE id=?')
      .bind(id).first<{ state: DeliveryState; attempts: number; lease_until: number; next_attempt_at: number }>();
    const queuedForRetry = current?.state === 'ready' && current.attempts > 0 && current.lease_until <= checkNow && current.next_attempt_at > checkNow;
    if (current?.state !== 'delivered' && !queuedForRetry) throw new Error('bridge_delivery_busy');
  }
}
export default {
  email,
  async scheduled(_event: ScheduledController, env: BridgeEnv) { await sweep(env); },
  fetch() { return new Response('Not found', { status: 404 }); }
};
