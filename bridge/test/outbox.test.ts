import { describe, it, expect, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { stage, deliver, sweep, email, type BridgeEnv } from '../src/worker';
const bridge = env as unknown as BridgeEnv;
const raw = new TextEncoder().encode('From: sender@example.test\r\nSubject: code\r\n\r\nYour code is 654321');
const received = 1700000000000;
const receipt = () => Response.json({ status: 'ok', message_id: 'msg_fixture', received_at: new Date(received).toISOString() });
const row = (id: string) => env.DB.prepare('SELECT * FROM bridge_deliveries WHERE id=?').bind(id).first<any>();
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('Durable email bridge on workerd D1/R2', () => {
  it('accepts durable mail offline, retries with the original envelope/ID/time, and cleans raw after explicit receipt', async () => {
    const reject = vi.fn(), fetcher = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetcher);
    await email({ to: 'USER@example.test', rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge);
    expect(reject).not.toHaveBeenCalled();
    const rows = await env.DB.prepare('SELECT * FROM bridge_deliveries').all<any>(), delivery = rows.results[0];
    expect(delivery.state).toBe('ready'); expect(delivery.attempts).toBe(1);
    expect(await env.BUCKET.head(`deliveries/${delivery.id}.eml`)).not.toBeNull();
    // Repeated delivery cannot change the recorded first timestamp.
    await stage(bridge, 'user@example.test', raw, Date.now() + 50000);
    fetcher.mockImplementation(async (_url, options) => {
      expect(options.redirect).toBe('manual'); expect(options.headers['X-Delivery-Id']).toBe(delivery.id);
      expect(options.headers['X-Received-At']).toBe(String(delivery.received_at));
      expect(options.headers['X-Envelope-To']).toBe('user@example.test');
      expect(new Uint8Array(options.body)).toEqual(raw);
      return Response.json({ status: 'ok', message_id: 'msg_fixture', received_at: new Date(delivery.received_at).toISOString() });
    });
    await sweep(bridge, delivery.next_attempt_at + 1);
    expect((await row(delivery.id)).state).toBe('delivered');
    expect(await env.BUCKET.head(`deliveries/${delivery.id}.eml`)).toBeNull();
    await stage(bridge, 'user@example.test', raw, Date.now() + 90000); await deliver(bridge, delivery.id);
    expect(fetcher).toHaveBeenCalledTimes(2); expect((await row(delivery.id)).received_at).toBe(delivery.received_at);
  });
  it('isolates the same MIME by envelope recipient', async () => {
    const { id: one } = await stage(bridge, 'one@example.test', raw, received), { id: two } = await stage(bridge, 'two@example.test', raw, received);
    expect(one).not.toBe(two); expect((await row(one)).recipient).toBe('one@example.test');
  });
  it('claims one lease under concurrent cron/email events and resumes expired leases', async () => {
    const { id } = await stage(bridge, 'user@example.test', raw, received);
    let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
    const fetcher = vi.fn(async () => { await gate; return receipt(); }); vi.stubGlobal('fetch', fetcher);
    const first = deliver(bridge, id); await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await Promise.all([deliver(bridge, id), deliver(bridge, id)]); expect(fetcher).toHaveBeenCalledTimes(1); release(); await first;
    const { id: next } = await stage(bridge, 'other@example.test', raw, received);
    await env.DB.prepare('UPDATE bridge_deliveries SET lease_token=?,lease_until=? WHERE id=?').bind('crashed', Date.now() + 10000, next).run();
    await deliver(bridge, next); expect(fetcher).toHaveBeenCalledTimes(1);
    await deliver(bridge, next, Date.now() + 10001); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('retains failed HTTP/redirect/false-success delivery for recovery without raw or credentials in logs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const response of [new Response('upstream secret', { status: 401 }), new Response('', { status: 302, headers: { Location: 'https://attacker.tld' } }), new Response('HTML success'), Response.json({ status: 'ok', message_id: 'fake', received_at: new Date(received + 1).toISOString() })]) {
      const { id } = await stage(bridge, crypto.randomUUID() + '@example.test', raw, received);
      vi.stubGlobal('fetch', vi.fn(async () => response)); await deliver(bridge, id);
      expect((await row(id)).state).toBe('ready'); expect(await env.BUCKET.head(`deliveries/${id}.eml`)).not.toBeNull();
    }
    const logs = JSON.stringify(warn.mock.calls); expect(logs).not.toContain('upstream secret'); expect(logs).not.toContain('654321'); expect(logs).not.toContain('example.test'); expect(logs).not.toContain(bridge.INGEST_TOKEN);
  });
  it('storage failure never acknowledges mail; a stored staging record resumes after ready-update failure', async () => {
    const fetcher = vi.fn(async () => receipt()); vi.stubGlobal('fetch', fetcher);
    const broken = { ...bridge, BUCKET: { put: vi.fn(async () => { throw new Error('storage unavailable'); }) } as any };
    await expect(stage(broken, 'user@example.test', raw, received)).rejects.toThrow('storage unavailable'); expect(fetcher).not.toHaveBeenCalled();
    const staged = (await env.DB.prepare('SELECT * FROM bridge_deliveries').all<any>()).results[0]; expect(staged.state).toBe('staging');
    await env.BUCKET.put(`deliveries/${staged.id}.eml`, raw); await sweep(bridge);
    expect((await row(staged.id)).state).toBe('delivered');
  });
  it('replays the original timestamp if the node acknowledgement succeeds but D1 confirmation fails', async () => {
    const { id } = await stage(bridge, 'user@example.test', raw, received), fetcher = vi.fn(async () => receipt()); vi.stubGlobal('fetch', fetcher);
    const wrapped = { ...bridge, DB: { prepare(sql: string) { if (sql.includes("SET state='delivered'")) return { bind() { return { run: async () => { throw new Error('confirmation failed'); } }; } }; return env.DB.prepare(sql); } } as D1Database };
    await deliver(wrapped, id); expect((await row(id)).state).toBe('ready');
    await deliver(bridge, id, (await row(id)).next_attempt_at); expect(fetcher).toHaveBeenCalledTimes(2);
    for (const call of fetcher.mock.calls as any[]) expect(call[1].headers['X-Received-At']).toBe(String(received));
    expect((await row(id)).state).toBe('delivered');
  });
  it('retries object cleanup independently from delivery', async () => {
    const { id } = await stage(bridge, 'user@example.test', raw, received), fetcher = vi.fn(async () => receipt()); vi.stubGlobal('fetch', fetcher);
    const broken = { ...bridge, BUCKET: { get: (key: string) => env.BUCKET.get(key), delete: async () => { throw new Error('delete failed'); } } as any };
    await deliver(broken, id); expect((await row(id)).state).toBe('delivered'); expect((await row(id)).needs_cleanup).toBe(1);
    await sweep(bridge); expect(await env.BUCKET.head(`deliveries/${id}.eml`)).toBeNull(); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects bad domains/oversize mail before storage and refuses insecure endpoints', async () => {
    const reject = vi.fn();
    await email({ to: 'user@other.test', rawSize: 1, setReject: reject } as any, bridge);
    await email({ to: 'user@example.test', rawSize: 26 * 1024 * 1024, setReject: reject } as any, bridge);
    expect(reject).toHaveBeenCalledTimes(2); expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM bridge_deliveries').first<any>())!.n).toBe(0);
    await expect(sweep({ ...bridge, INGEST_URL: 'http://node.tld/internal/ingest' })).rejects.toThrow('Invalid bridge configuration');
  });
  it('propagates permanent 422 rejection to SMTP setReject, clears receipt for redelivery, and revives dead orphan rows on redelivery', async () => {
    const reject = vi.fn();
    let shouldReject = true;
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      expect(options.headers['X-Envelope-From']).toBe('spam@blocked.example');
      if (shouldReject) {
        return Response.json({ status: 'rejected', permanent: true, code: 'sender_rejected', smtp_reason: 'Sender rejected by mailbox policy' }, { status: 422 });
      }
      return Response.json({ status: 'ok', message_id: 'msg_allowed', received_at: new Date(Number(options.headers['X-Received-At'])).toISOString() });
    }));
    await email({ from: 'spam@blocked.example', to: 'user@example.test', rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge);
    expect(reject).toHaveBeenCalledTimes(1);
    expect(reject).toHaveBeenCalledWith('Sender rejected by mailbox policy');
    // Receipt row is deleted once R2 is cleaned so subsequent redeliveries never silently return 250 OK.
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM bridge_deliveries').first<any>())!.n).toBe(0);
    // Redelivering identical raw while policy still rejects must call setReject again.
    await email({ from: 'spam@blocked.example', to: 'user@example.test', rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge);
    expect(reject).toHaveBeenCalledTimes(2);
    // Once policy allows, redelivering identical raw delivers cleanly.
    shouldReject = false;
    await email({ from: 'spam@blocked.example', to: 'user@example.test', rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge);
    expect(reject).toHaveBeenCalledTimes(2);
    const saved = (await env.DB.prepare('SELECT * FROM bridge_deliveries').all<any>()).results[0];
    expect(saved.state).toBe('delivered');
    expect(await env.BUCKET.head(`deliveries/${saved.id}.eml`)).toBeNull();
    // Orphan staging row older than 1 hour without R2 object transitions to dead,
    // and redelivering identical raw revives and delivers it.
    await env.DB.prepare("INSERT INTO bridge_deliveries(id,recipient,raw_hash,received_at,state) VALUES('orphan-id','user@example.test','deadbeef',?,'staging')").bind(Date.now() - 4_000_000).run();
    await sweep(bridge);
    expect((await row('orphan-id')).state).toBe('dead');
    const deadRecipient = 'revive@example.test';
    const rawHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)), b => b.toString(16).padStart(2, '0')).join('');
    const deadId = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${deadRecipient}\n${rawHash}`))), b => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare("INSERT INTO bridge_deliveries(id,recipient,raw_hash,received_at,state,error_code) VALUES(?,?,?,?,'dead','bridge_orphan_staging')").bind(deadId, deadRecipient, rawHash, Date.now() - 5_000_000).run();
    await email({ from: 'spam@blocked.example', to: deadRecipient, rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge);
    expect((await row(deadId)).state).toBe('delivered');
  });
  it('EXPLAIN QUERY PLAN 使用部分索引清理 delivered/dead；deduplicated:true 历史时间收敛；永久错误转入 dead', async () => {
    const oldTs = Date.now() - 31 * 86_400_000;
    const planDel = await env.DB.prepare("EXPLAIN QUERY PLAN SELECT id FROM bridge_deliveries INDEXED BY bridge_prune_delivered WHERE state='delivered' AND needs_cleanup=0 AND delivered_at<=? LIMIT 200").bind(oldTs).all<{ detail: string }>();
    const planDead = await env.DB.prepare("EXPLAIN QUERY PLAN SELECT id FROM bridge_deliveries INDEXED BY bridge_prune_dead WHERE state='dead' AND needs_cleanup=0 AND received_at<=? LIMIT 200").bind(oldTs).all<{ detail: string }>();
    expect(planDel.results.map(r => r.detail).join(' ')).toContain('bridge_prune_delivered');
    expect(planDead.results.map(r => r.detail).join(' ')).toContain('bridge_prune_dead');
    // deduplicated: true allows converging when Node returns an earlier immutable received_at.
    const { id: dedupId } = await stage(bridge, 'dedup@example.test', raw, received + 5000);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'ok', deduplicated: true, message_id: 'msg_dedup', received_at: new Date(received).toISOString() })));
    await deliver(bridge, dedupId);
    expect((await row(dedupId)).state).toBe('delivered');
    expect(await env.BUCKET.head(`deliveries/${dedupId}.eml`)).toBeNull();
    // Permanent HTTP 409/413 moves delivery to dead and cleans R2 raw instead of looping forever.
    const { id: permId } = await stage(bridge, 'perm@example.test', raw, received);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code: 'conflict' } }, { status: 409 })));
    await deliver(bridge, permId);
    expect((await row(permId)).state).toBe('dead');
    expect(await env.BUCKET.head(`deliveries/${permId}.eml`)).toBeNull();
    // Concurrent stage() during cleanup does not silently lose newly stored R2 raw.
    const { id: raceId } = await stage(bridge, 'race@example.test', raw, received);
    await env.DB.prepare("UPDATE bridge_deliveries SET state='rejected',needs_cleanup=1,lease_token='other',lease_until=? WHERE id=?").bind(Date.now() + 60_000, raceId).run();
    await sweep(bridge);
    expect(await env.BUCKET.head(`deliveries/${raceId}.eml`)).not.toBeNull();
  });
  it('单写者租约：cleanup 持锁重投与 permanentDead 不静默返回 250 OK；sweep 超预算大邮件跳过不阻塞小邮件', async () => {
    const reject = vi.fn();
    // 1) Busy cleanup lease rejects synchronous email() with retryable error (4xx), never false 250 OK.
    const { id: busyId } = await stage(bridge, 'busy@example.test', raw, received);
    await env.DB.prepare("UPDATE bridge_deliveries SET state='rejected',needs_cleanup=1,lease_token='cleaner',lease_until=? WHERE id=?").bind(Date.now() + 60_000, busyId).run();
    await expect(email({ to: 'busy@example.test', rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge)).rejects.toThrow('bridge_delivery_busy');
    // 2) Permanent 409 in deliver() throws in synchronous email() instead of false 250 OK.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code: 'conflict' } }, { status: 409 })));
    await expect(email({ to: 'dead-sync@example.test', rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge)).rejects.toThrow('bridge_http_409');
    // 3) Oversize message past remaining sweep budget is skipped (`continue`) so a following small mail still delivers.
    const big = new Uint8Array(20 * 1024 * 1024); big[0] = 65;
    const { id: big1 } = await stage(bridge, 'big1@example.test', big, received);
    const { id: big2 } = await stage(bridge, 'big2@example.test', new Uint8Array(big).fill(66, 0, 1), received + 1);
    const { id: small } = await stage(bridge, 'small@example.test', raw, received + 2);
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => Response.json({ status: 'ok', message_id: 'msg_ok', received_at: new Date(Number(options.headers['X-Received-At'])).toISOString() })));
    await sweep(bridge, received + 10);
    expect((await row(big1)).state).toBe('delivered');
    expect((await row(big2)).state).toBe('ready');
    expect((await row(small)).state).toBe('delivered');
  });
  it('sweep 不覆盖活跃 stage() 租约；staging->ready 清零 next_attempt_at；退避期重复投递正常确认', async () => {
    const reject = vi.fn();
    // 1) Active staging lease is untouched by sweep() even past ORPHAN_STAGING_MS.
    const { id: actId } = await stage(bridge, 'active-stage@example.test', raw, received);
    await env.DB.prepare("UPDATE bridge_deliveries SET state='staging',next_attempt_at=0,lease_token='writer',lease_until=? WHERE id=?")
      .bind(Date.now() + 60_000, actId).run();
    await env.BUCKET.delete(`deliveries/${actId}.eml`);
    await sweep(bridge, received + 2 * 3600_000);
    expect((await row(actId)).state).toBe('staging');

    // 2) Staging row with future next_attempt_at recovers immediately on redelivery.
    await env.DB.prepare("UPDATE bridge_deliveries SET state='staging',next_attempt_at=?,lease_token=NULL,lease_until=0 WHERE id=?")
      .bind(Date.now() + 60_000, actId).run();
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => Response.json({ status: 'ok', message_id: 'msg_rec', received_at: new Date(Number(options.headers['X-Received-At'])).toISOString() })));
    await email({ to: 'active-stage@example.test', rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge);
    expect((await row(actId)).state).toBe('delivered');

    // 3) Duplicate SMTP delivery while already queued for retry backoff succeeds without throwing busy.
    const { id: retryId } = await stage(bridge, 'retry-dup@example.test', raw, received);
    await env.DB.prepare("UPDATE bridge_deliveries SET state='ready',attempts=1,next_attempt_at=?,lease_token=NULL,lease_until=0 WHERE id=?")
      .bind(Date.now() + 60_000, retryId).run();
    await expect(email({ to: 'retry-dup@example.test', rawSize: raw.length, raw: new Response(raw).body!, setReject: reject } as any, bridge)).resolves.toBeUndefined();
  });
  it('stage() 写入 R2 期间丢失租约（被 422 删除或已 delivered）会清理孤儿对象；Punycode xn-- 域名通过校验', async () => {
    const punyEnv = { ...bridge, DOMAINS: ['xn--bcher-kva.example'] };
    const puny = await stage(punyEnv, 'u@xn--bcher-kva.example', raw, received);
    expect(puny.id).toBeTruthy();

    // Case A: row deleted concurrently during BUCKET.put -> orphan object cleaned up and rejected row deleted.
    const realPut = bridge.BUCKET.put.bind(bridge.BUCKET);
    let mode: 'delete' | 'delivered' = 'delete';
    const racingBucket = new Proxy(bridge.BUCKET, {
      get(target, prop) {
        if (prop === 'put') {
          return async (...args: Parameters<R2Bucket['put']>) => {
            const res = await realPut(...args);
            const id = String(args[0]).replace(/^deliveries\/|\.eml$/g, '');
            if (mode === 'delete') await env.DB.prepare('DELETE FROM bridge_deliveries WHERE id=?').bind(id).run();
            else await env.DB.prepare("UPDATE bridge_deliveries SET state='delivered',needs_cleanup=0,lease_token=NULL,lease_until=0 WHERE id=?").bind(id).run();
            return res;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const resDel = await stage({ ...bridge, BUCKET: racingBucket }, 'lost-del@example.test', raw, received);
    expect(await env.BUCKET.head(`deliveries/${resDel.id}.eml`)).toBeNull();

    // Case B: row already transitioned to delivered during BUCKET.put -> orphan object cleaned up, delivered state preserved.
    mode = 'delivered';
    const resDone = await stage({ ...bridge, BUCKET: racingBucket }, 'lost-done@example.test', raw, received);
    expect((await row(resDone.id)).state).toBe('delivered');
    expect(await env.BUCKET.head(`deliveries/${resDone.id}.eml`)).toBeNull();
  });
});
