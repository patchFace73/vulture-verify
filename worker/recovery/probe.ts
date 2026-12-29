// Isolated synthetic recovery exercise only. Never bind this Worker to a real
// domain or deploy it with production data. It exposes no ordinary app routes.
import type { Env, Principal, MessageRow } from '../src/types';
import { constantTimeEqual, decrypt, encrypt, hashPassword, sha256 } from '../src/auth/crypto';
import { app } from '../src/worker';
import { receiveDomain } from '../src/mail/domain';
import { messageBody } from '../src/mail/archive';
import { localCode } from '../src/mail/query';
import { createEntry, advanceHotp, totpCode } from '../src/otp/service';

interface ProbeEnv extends Env { PROBE_TOKEN: string; PROBE_ROLE: 'source' | 'restore' }
const owner: Principal = { kind: 'owner', id: 'owner', scopes: ['mail:read','mail:manage','otp:read','otp:manage','otp:advance'], mailboxIds: null };
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const raw = 'From: sender@example.test\r\nTo: recovery@example.test\r\nSubject: Recovery fixture\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=vv\r\n\r\n--vv\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nYour code is 654321\r\n' + 'Retained complete body. '.repeat(5000) + '\r\n--vv\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="test.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAQIDBA==\r\n--vv--';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type':'application/json', 'Cache-Control':'no-store' } });
function check(value: unknown, reason: string): asserts value { if (!value) throw new Error(reason); }
const state = async (env: ProbeEnv) => (await env.DB.prepare("SELECT value FROM vv_settings WHERE key='recovery_probe_state'").first<{value:string}>())?.value;

async function seed(env: ProbeEnv) {
  check(env.PROBE_ROLE === 'source', 'wrong_role');
  const started = await env.DB.prepare("INSERT OR IGNORE INTO vv_settings(key,value) VALUES('recovery_probe_state','seeding')").run();
  check(started.meta.changes === 1, 'already_seeded');
  const now = Date.now(), received = now - 1000;
  await env.DB.prepare('INSERT INTO vv_owner(id,password_hash,created_at) VALUES(1,?,?)').bind(await hashPassword('synthetic-recovery-only-password'), now).run();
  await env.DB.prepare('INSERT INTO vv_credentials(id,encrypted,created_at) VALUES(?,?,?)')
    .bind('recovery-credential', await encrypt('synthetic-refresh-token', env.MASTER_KEY, 'credential:recovery-credential'), now).run();
  const totp = await createEntry(env, owner, { name:'Recovery TOTP', kind:'totp', secret, digits:8, period:30 });
  const hotp = await createEntry(env, owner, { name:'Recovery HOTP', kind:'hotp', secret }, { allowDuplicate: true });
  check((await totpCode(env, owner, totp.id, 59000)).code === '94287082', 'totp_seed');
  const first = await advanceHotp(env, owner, hotp.id, 'recovery-first-0001');
  check(first.code === '755224' && first.counter === 0, 'hotp_seed');
  const archived = await receiveDomain(env, 'recovery@example.test', new TextEncoder().encode(raw), received);
  const objects = await env.DB.prepare('SELECT count(*) AS n FROM vv_objects WHERE message_id=?').bind(archived.id).first<{n:number}>();
  check(objects?.n === 3, 'objects_seed');
  const expected = { message_id: archived.id, mailbox_id: archived.mailbox_id, received_at: archived.received_at, expires_at: archived.expires_at, totp_id: totp.id, hotp_id: hotp.id };
  await env.DB.prepare("INSERT INTO vv_settings(key,value) VALUES('recovery_probe_expected',?)").bind(JSON.stringify(expected)).run();
  await env.DB.prepare("UPDATE vv_settings SET value='sealed' WHERE key='recovery_probe_state'").run();
  return {status:'ok',mail_count:1,object_count:objects.n,encrypted_credentials:1,otp_entries:2};
}

async function verify(env: ProbeEnv) {
  check(env.PROBE_ROLE === 'restore' && await state(env) === 'sealed', 'not_restored');
  const entry = await env.DB.prepare("SELECT value FROM vv_settings WHERE key='recovery_probe_expected'").first<{value:string}>();
  check(entry, 'missing_expected');
  const expected = JSON.parse(entry.value) as { message_id:string; mailbox_id:string; received_at:number; expires_at:number; totp_id:string; hotp_id:string };
  const credential = await env.DB.prepare("SELECT encrypted FROM vv_credentials WHERE id='recovery-credential'").first<{encrypted:string}>();
  check(credential && await decrypt(credential.encrypted, env.MASTER_KEY, 'credential:recovery-credential') === 'synthetic-refresh-token', 'credential');
  const row = await env.DB.prepare('SELECT * FROM vv_messages WHERE id=?').bind(expected.message_id).first<MessageRow>();
  check(row && row.received_at === expected.received_at && row.expires_at === expected.expires_at && !!row.raw_key && !!row.body_key, 'receipt');
  check((await (await env.BUCKET.get(row.raw_key))?.text()) === raw, 'raw');
  check((await messageBody(env, row)).text.includes('Retained complete body. '.repeat(5000)), 'large_body');
  const attachment = await env.DB.prepare("SELECT key FROM vv_objects WHERE message_id=? AND kind='attachment'").bind(row.id).first<{key:string}>();
  check(attachment, 'attachment_ref');
  const attachmentBytes = await (await env.BUCKET.get(attachment.key))?.arrayBuffer();
  check(attachmentBytes && String([...new Uint8Array(attachmentBytes)]) === '1,2,3,4', 'attachment');
  check((await totpCode(env, owner, expected.totp_id, 59000)).code === '94287082', 'totp');
  const replay = await advanceHotp(env, owner, expected.hotp_id, 'recovery-first-0001');
  check(replay.replayed && replay.counter === 0 && replay.code === '755224', 'hotp_replay');
  const next = await advanceHotp(env, owner, expected.hotp_id, 'recovery-next-0002');
  check(next.counter === 1 && next.code === '287082', 'hotp_next');
  check((await localCode(env, expected.mailbox_id, {}, () => expected.received_at + 30_000)).code === '654321', 'mail_code');
  check((await localCode(env, expected.mailbox_id, {}, () => expected.expires_at)).code === null, 'expiry_boundary');
  let wrongKeyRejected=false;
  try { await decrypt(credential.encrypted, (env.MASTER_KEY[0]==='0'?'1':'0')+env.MASTER_KEY.slice(1),'credential:recovery-credential'); }
  catch { wrongKeyRejected=true; }
  check(wrongKeyRejected,'wrong_master_key');
  const token=crypto.randomUUID(), keyId='recovery-http-'+crypto.randomUUID();
  await env.DB.prepare("INSERT INTO vv_api_keys(id,name,hash,scopes,expires_at,created_at) VALUES(?,'Recovery probe',?,'[\"mail:read\"]',?,?)")
    .bind(keyId,await sha256(token),Date.now()+60000,Date.now()).run();
  try {
    const request=(path:string)=>app.request(env.APP_ORIGIN+path,{headers:{Authorization:'Bearer '+token}},env);
    const detail=await request('/api/v1/messages/'+row.id);
    const data=await detail.json() as {text:string;attachments:{id:string}[]};
    check(detail.status===200 && data.text.includes('Retained complete body. '.repeat(5000)) && data.attachments.length===1,'http_detail');
    const mime=await request('/api/v1/messages/'+row.id+'/raw');
    check(mime.status===200 && await mime.text()===raw,'http_raw');
    const attached=await request('/api/v1/messages/'+row.id+'/attachments/'+encodeURIComponent(data.attachments[0].id));
    check(attached.status===200 && String([...new Uint8Array(await attached.arrayBuffer())])==='1,2,3,4','http_attachment');
    const code=await request('/api/v1/mailboxes/'+expected.mailbox_id+'/code');
    const codeData=await code.json() as {code:string|null;server_time:string};
    check(code.status===200 && codeData.code===(Date.parse(codeData.server_time)<expected.expires_at?'654321':null),'http_freshness');
  } finally { await env.DB.prepare('DELETE FROM vv_api_keys WHERE id=?').bind(keyId).run(); }
  return {status:'ok',checks:['credential','raw_mime','large_body','attachment','totp_rfc','hotp_replay','hotp_next','received_at','expires_at','mail_code_at_receipt_plus_30s','expiry_boundary','wrong_master_key','http_detail','http_raw','http_attachment','http_freshness']};
}

export default {
  async fetch(request: Request, env: ProbeEnv) {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/health' && request.method === 'GET') return json({status:env.PROBE_ROLE === 'restore' || await state(env) === 'sealed' ? 'maintenance' : 'unsealed'});
      if (!env.PROBE_TOKEN || !constantTimeEqual(request.headers.get('Authorization') || '', `Bearer ${env.PROBE_TOKEN}`)) return json({status:'error',error:'unauthorized'},401);
      if (url.pathname === '/_maintenance/storage-state' && request.method === 'GET' && env.PROBE_ROLE === 'restore') {
        const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*'").all();
        const objects = await env.BUCKET.list({limit:1});
        return json({status:'ok',empty:tables.results.length === 0 && objects.objects.length === 0 && !objects.truncated});
      }
      if (url.pathname === '/seed' && request.method === 'POST') return json(await seed(env));
      if (url.pathname === '/verify' && request.method === 'POST') return json(await verify(env));
      return json({status:'error',error:'not_found'},404);
    } catch (error) {
      return json({status:'error',error:error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'probe_failed'},500);
    }
  }
};
