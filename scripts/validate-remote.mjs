// Uses private local bootstrap and test.txt; never logs addresses, content, keys,
// server exception text or token payloads. Persist only counts/status evidence.
import { readFile, writeFile } from 'node:fs/promises';
const privateConfig = JSON.parse(await readFile('artifacts/private/cloudflare-bootstrap.json', 'utf8'));
const text = await readFile('test.txt', 'utf8');
const evidence = { at: new Date().toISOString(), origin: privateConfig.origin, checks: [] };
async function request(path, body, auth = true) {
  const started = Date.now();
  try {
    const response = await fetch(privateConfig.origin + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(auth ? { Authorization: `Bearer ${privateConfig.validation_key}` } : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45000) });
    const data = await response.json();
    evidence.checks.push({ operation: path.replace(/mb_[\w-]+/g, ':mailbox'), http: response.status, status: data.status ?? null, error: data.error?.code ?? null, archived: data.archived, fetched: data.fetched, folders: data.folders, duration_ms: Date.now() - started });
    return { response, data };
  } catch { evidence.checks.push({ operation: path.replace(/mb_[\w-]+/g, ':mailbox'), error: 'validation_network', duration_ms: Date.now() - started }); return {}; }
}
await request('/health', undefined, false);
await request('/api/v1/mailboxes', undefined, false);
for (const source of ['outlook', 'imap']) {
  const imported = await request(`/api/v1/${source}/import`, { text, confirm: true, duplicates: 'skip' });
  const id = imported.data?.items?.find(item => item.mailbox_id)?.mailbox_id;
  if (!id) continue;
  if (source === 'imap') await request(`/api/v1/imap/accounts/${id}/test`, {});
  await request(`/api/v1/mailboxes/${id}/refresh`, {});
  // Counts only. Do not retain message data in the evidence file.
  const list = await request(`/api/v1/mailboxes/${id}/messages`);
  if (list.data?.items) {
    evidence.checks.at(-1).message_count = list.data.items.length;
    evidence.checks.at(-1).valid_time_count = list.data.items.filter(m => Number.isFinite(m.received_at)).length;
  }
  await request(`/api/v1/mailboxes/${id}/code`);
}
await writeFile('artifacts/tests/real-protocol-validation.json', JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify(evidence, null, 2));
