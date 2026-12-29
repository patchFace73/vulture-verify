import type { Env } from '../types';

// Mailbox ids travel as one JSON parameter: the number of statements and bound
// values stays constant however many mailboxes are deleted together (D1 caps
// queries per invocation and parameters per query).
const IN_IDS = 'IN (SELECT value FROM json_each(?))';
function messageDeletionStatements(env: Env, mailboxIds: string[], now: number, deletedAtGuard?: number) {
  const ids = JSON.stringify(mailboxIds);
  const scopeSql = deletedAtGuard !== undefined
    ? `mailbox_id IN (SELECT id FROM vv_mailboxes WHERE id ${IN_IDS} AND deleted_at=?)`
    : `mailbox_id ${IN_IDS}`;
  const scopeParams = deletedAtGuard !== undefined ? [ids, deletedAtGuard] : [ids];
  return [
    // Non-undoable bulk deletion (clear history / delete mailbox with history)
    // scrubs plaintext immediately — including rows still inside the undo grace
    // window — so restoreMessageIds can never resurrect a row whose extractions
    // and R2 objects are already scheduled for removal.
    env.DB.prepare(`UPDATE vv_messages SET deleted_at=COALESCE(deleted_at,?),text_body=NULL,html_body=NULL,summary='',subject='',sender='',sender_address=''
      WHERE ${scopeSql} AND (deleted_at IS NULL OR text_body IS NOT NULL OR html_body IS NOT NULL OR summary<>'' OR subject<>'' OR sender<>'' OR sender_address<>'')`).bind(now, ...scopeParams),
    env.DB.prepare(`DELETE FROM vv_extractions WHERE message_id IN (SELECT id FROM vv_messages WHERE ${scopeSql})`).bind(...scopeParams),
    env.DB.prepare(`INSERT INTO vv_cleanup_jobs(key,next_attempt) SELECT key,? FROM vv_objects
      WHERE message_id IN (SELECT id FROM vv_messages WHERE ${scopeSql})
      ON CONFLICT(key) DO UPDATE SET next_attempt=MIN(vv_cleanup_jobs.next_attempt,excluded.next_attempt)`).bind(now, ...scopeParams)
  ];
}
export async function deleteMessages(env: Env, mailboxId: string) {
  await env.DB.batch(messageDeletionStatements(env, [mailboxId], Date.now()));
}
// Owner-chosen deletion of specific local copies. The row stays as an identity
// tombstone so re-sync or re-delivery never revives it; objects get retryable
// cleanup jobs in the same batch. Upstream mail is never touched.
// `grace`: the UI / API path. The row is only hidden; plaintext scrubbing and
// extraction removal wait for the hourly run and object cleanup is scheduled
// after DELETE_GRACE_MS, so restoreMessageIds can undo it within that window.
// Without `grace` (settings → 删除旧邮件) everything is scrubbed at once.
export const DELETE_GRACE_MS = 60_000;
export async function deleteMessageIds(env: Env, mailboxId: string, ids: string[], { grace = false } = {}) {
  if (!ids.length) return 0;
  const now = Date.now(), list = ids.map(() => '?').join(',');
  const [tombstoned] = await env.DB.batch(grace ? [
    env.DB.prepare(`UPDATE vv_messages SET deleted_at=? WHERE mailbox_id=? AND deleted_at IS NULL AND id IN (${list})`).bind(now, mailboxId, ...ids),
    env.DB.prepare(`INSERT OR IGNORE INTO vv_cleanup_jobs(key,next_attempt) SELECT key,? FROM vv_objects
      WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id=? AND deleted_at=? AND id IN (${list}))`).bind(now + DELETE_GRACE_MS, mailboxId, now, ...ids)
  ] : [
    env.DB.prepare(`UPDATE vv_messages SET deleted_at=COALESCE(deleted_at,?),text_body=NULL,html_body=NULL,summary='',subject='',sender='',sender_address=''
      WHERE mailbox_id=? AND id IN (${list}) AND (deleted_at IS NULL OR text_body IS NOT NULL OR html_body IS NOT NULL OR summary<>'' OR subject<>'' OR sender<>'' OR sender_address<>'')`).bind(now, mailboxId, ...ids),
    env.DB.prepare(`DELETE FROM vv_extractions WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id=? AND id IN (${list}))`).bind(mailboxId, ...ids),
    env.DB.prepare(`INSERT INTO vv_cleanup_jobs(key,next_attempt) SELECT key,? FROM vv_objects
      WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id=? AND id IN (${list}))
      ON CONFLICT(key) DO UPDATE SET next_attempt=MIN(vv_cleanup_jobs.next_attempt,excluded.next_attempt)`).bind(now, mailboxId, ...ids)
  ]);
  return tombstoned.meta.changes;
}
// Undo of a grace deletion: only tombstones still inside the window and still
// holding their content come back (scrubbed rows never do), and their not-yet-due
// object cleanup jobs are withdrawn in the same batch.
export async function restoreMessageIds(env: Env, mailboxId: string, ids: string[]) {
  if (!ids.length) return 0;
  const now = Date.now(), list = ids.map(() => '?').join(',');
  const [restored] = await env.DB.batch([
    env.DB.prepare(`UPDATE vv_messages SET deleted_at=NULL WHERE mailbox_id=? AND deleted_at>? AND id IN (${list})
      AND NOT (text_body IS NULL AND html_body IS NULL AND summary='' AND subject='' AND sender='' AND sender_address='')`).bind(mailboxId, now - DELETE_GRACE_MS, ...ids),
    // Withdraw any pending object cleanup jobs for messages that are now live
    // again, without a `next_attempt > now` gap that could leave a due job behind.
    env.DB.prepare(`DELETE FROM vv_cleanup_jobs WHERE key IN (SELECT key FROM vv_objects
      WHERE message_id IN (SELECT id FROM vv_messages WHERE mailbox_id=? AND deleted_at IS NULL AND id IN (${list})))`).bind(mailboxId, ...ids)
  ]);
  return restored.meta.changes;
}
export type HistoryChoice = 'keep' | 'delete';
export function mailboxDeletionStatements(env: Env, mailboxIds: string[], credIds: string[], history: HistoryChoice, now: number) {
  const ids = JSON.stringify(mailboxIds);
  return [
    // Null credential_id first to satisfy vv_mailboxes.credential_id FK before
    // erasing the credential rows in the same atomic batch.
    env.DB.prepare(`UPDATE vv_mailboxes SET enabled=0,deleted_at=?,credential_id=NULL${history === 'delete' ? ',extraction_retention_seconds=NULL' : ''} WHERE id ${IN_IDS} AND deleted_at IS NULL`).bind(now, ids),
    ...(credIds.length
      ? [env.DB.prepare(`DELETE FROM vv_credentials WHERE id ${IN_IDS} AND NOT EXISTS(SELECT 1 FROM vv_mailboxes WHERE credential_id=vv_credentials.id)`).bind(JSON.stringify(credIds))]
      : []),
    env.DB.prepare(`DELETE FROM vv_sender_filters WHERE mailbox_id ${IN_IDS}`).bind(ids),
    env.DB.prepare(`DELETE FROM vv_refresh_slots WHERE mailbox_id ${IN_IDS}`).bind(ids),
    // Guard message deletion on deleted_at=now so a concurrent delete('delete')
    // against a mailbox already removed with history='keep' never wipes its mail.
    ...(history === 'delete' ? messageDeletionStatements(env, mailboxIds, now, now) : [])
  ];
}
export async function credentialIdsFor(env: Env, mailboxIds: string[]): Promise<string[]> {
  const rows = await env.DB.prepare(`SELECT DISTINCT credential_id FROM vv_mailboxes WHERE id ${IN_IDS} AND deleted_at IS NULL AND credential_id IS NOT NULL`)
    .bind(JSON.stringify(mailboxIds)).all<{ credential_id: string }>();
  return rows.results.map(r => r.credential_id);
}
// The connection must remain retryable if hiding history or scheduling its
// objects fails. D1 and the Node adapter commit this entire batch atomically.
export async function deleteMailbox(env: Env, mailboxId: string, history: HistoryChoice) {
  const credIds = await credentialIdsFor(env, [mailboxId]);
  await env.DB.batch(mailboxDeletionStatements(env, [mailboxId], credIds, history, Date.now()));
}
// Bulk form: all mailboxes, their history and one log row each succeed or fail
// together. The log insert runs first, while the mailboxes still count as live,
// so an id deleted meanwhile by another request is neither logged nor counted.
export async function deleteMailboxes(env: Env, mailboxIds: string[], history: HistoryChoice, actor: string) {
  const now = Date.now();
  const credIds = await credentialIdsFor(env, mailboxIds);
  const [logged] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO vv_audit_events(id,actor,action,resource,result,created_at)
      SELECT lower(hex(randomblob(16))),?,'mailbox.delete',id||':'||?,'ok',? FROM vv_mailboxes WHERE id ${IN_IDS} AND deleted_at IS NULL`)
      .bind(actor, history, now, JSON.stringify(mailboxIds)),
    ...mailboxDeletionStatements(env, mailboxIds, credIds, history, now)
  ]);
  return logged.meta.changes;
}
export async function cleanup(env: Env, now = Date.now()) {
  const rows = await env.DB.prepare("SELECT key,value FROM vv_settings WHERE key NOT LIKE 'login_%' AND key NOT LIKE 'cleanup_%'").all<{ key: string; value: string }>();
  const settings = Object.fromEntries(rows.results.map(r => [r.key, JSON.parse(r.value)]));
  const extractionSeconds = Number(settings.extraction_retention_seconds ?? 86400);
  const days = settings.mail_retention_days ?? null;
  const linked = settings.delete_extracted_mail ? 1 : 0;
  const auditDays = settings.audit_retention_days ?? null;
  // Include soft-deleted mailboxes only while they still hold extractions (so
  // history='keep' custom short retention still fires on time), and clear the
  // override once drained so idle cleanup reads stay constant.
  const customMinRow = await env.DB.prepare(`SELECT MIN(val) AS custom_min FROM (
    SELECT MIN(extraction_retention_seconds) AS val FROM vv_mailboxes WHERE deleted_at IS NULL AND extraction_retention_seconds IS NOT NULL
    UNION ALL
    SELECT MIN(b.extraction_retention_seconds) AS val FROM vv_mailboxes b
      WHERE b.deleted_at IS NOT NULL AND b.extraction_retention_seconds IS NOT NULL
      AND EXISTS(SELECT 1 FROM vv_messages m JOIN vv_extractions e ON e.message_id=m.id WHERE m.mailbox_id=b.id)
  )`).first<{ custom_min: number | null }>();
  const minRetention = Math.min(extractionSeconds, customMinRow?.custom_min ?? extractionSeconds);
  // Select expired message IDs explicitly before writing (UNION deduplicates so
  // dual-matching rows cannot take 2 slots; LIMIT 51 distinguishes exact 50 from more)
  // so retention tombstones never collide with a user grace-deletion in the same ms.
  const expiredRows = await env.DB.prepare(`SELECT id FROM (
    SELECT m.id FROM vv_mailboxes b CROSS JOIN vv_messages m WHERE m.mailbox_id=b.id AND m.deleted_at IS NULL
      AND b.retention_mode='days' AND m.created_at<=?-b.retention_days*86400000
    UNION SELECT m.id FROM vv_mailboxes b CROSS JOIN vv_messages m WHERE m.mailbox_id=b.id AND m.deleted_at IS NULL
      AND b.retention_mode='inherit' AND ? IS NOT NULL AND m.created_at<=?-?*86400000
    UNION SELECT m.id FROM vv_extractions e CROSS JOIN vv_messages m CROSS JOIN vv_mailboxes b
      WHERE e.created_at<=?-?*1000 AND m.id=e.message_id AND b.id=m.mailbox_id AND m.deleted_at IS NULL AND COALESCE(b.delete_extracted_mail,?)=1
      AND e.status IN ('ok','ambiguous') AND e.created_at<=?-COALESCE(b.extraction_retention_seconds,?)*1000
    ) LIMIT 51`).bind(now, days, now, days, now, minRetention, linked, now, extractionSeconds).all<{ id: string }>();
  const hasMoreExpired = expiredRows.results.length > 50;
  const expiredIds = expiredRows.results.slice(0, 50).map(r => r.id);
  const expiredJson = expiredIds.length ? JSON.stringify(expiredIds) : '';
  const batchStatements: D1PreparedStatement[] = [];
  if (expiredIds.length) {
    batchStatements.push(
      env.DB.prepare(`UPDATE vv_messages SET deleted_at=?,text_body=NULL,html_body=NULL,summary='',subject='',sender='',sender_address=''
        WHERE deleted_at IS NULL AND id ${IN_IDS}`).bind(now, expiredJson),
      env.DB.prepare(`INSERT OR IGNORE INTO vv_cleanup_jobs(key,next_attempt)
        SELECT o.key,? FROM vv_objects o WHERE o.message_id IN (SELECT id FROM vv_messages WHERE deleted_at=? AND id ${IN_IDS})`).bind(now, now, expiredJson),
      env.DB.prepare(`DELETE FROM vv_extractions WHERE message_id IN (SELECT id FROM vv_messages WHERE deleted_at=? AND id ${IN_IDS})`).bind(now, expiredJson)
    );
  }
  const idxExt = batchStatements.length;
  batchStatements.push(
    // Tombstones inside the undo grace window keep their extraction until the next run.
    env.DB.prepare(`DELETE FROM vv_extractions WHERE message_id IN (
      SELECT m.id FROM vv_messages m INDEXED BY vv_messages_unscrubbed
        WHERE m.deleted_at IS NOT NULL AND m.deleted_at<=?
          AND (m.text_body IS NOT NULL OR m.html_body IS NOT NULL OR m.summary<>'' OR m.subject<>'' OR m.sender<>'' OR m.sender_address<>'')
      UNION ALL SELECT e.message_id FROM vv_extractions e CROSS JOIN vv_messages m CROSS JOIN vv_mailboxes b
        WHERE e.created_at<=?-?*1000 AND m.id=e.message_id AND b.id=m.mailbox_id
          AND e.created_at<=?-COALESCE(b.extraction_retention_seconds,?)*1000
          AND NOT (m.deleted_at IS NULL AND COALESCE(b.delete_extracted_mail,?)=1 AND e.status IN ('ok','ambiguous')))`)
      .bind(now - DELETE_GRACE_MS, now, minRetention, now, extractionSeconds, linked)
  );
  const idxScrub = batchStatements.length;
  batchStatements.push(
    // Scrub plaintext from expired grace-window deletions in the SAME atomic batch
    // before reading vv_cleanup_jobs or deleting R2 objects, so a concurrent
    // restoreMessageIds at the 60s boundary cannot resurrect a wiped message.
    env.DB.prepare(`UPDATE vv_messages INDEXED BY vv_messages_unscrubbed SET text_body=NULL,html_body=NULL,summary='',subject='',sender='',sender_address=''
      WHERE deleted_at IS NOT NULL AND deleted_at<=? AND (text_body IS NOT NULL OR html_body IS NOT NULL
        OR summary<>'' OR subject<>'' OR sender<>'' OR sender_address<>'')`).bind(now - DELETE_GRACE_MS),
    // Clear custom retention overrides on soft-deleted mailboxes once their extractions drain.
    env.DB.prepare(`UPDATE vv_mailboxes SET extraction_retention_seconds=NULL
      WHERE deleted_at IS NOT NULL AND extraction_retention_seconds IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM vv_messages m JOIN vv_extractions e ON e.message_id=m.id WHERE m.mailbox_id=vv_mailboxes.id)`)
  );
  const idxSessions = batchStatements.length;
  batchStatements.push(
    env.DB.prepare('DELETE FROM vv_sessions WHERE expires_at<=?').bind(now),
    env.DB.prepare('DELETE FROM vv_rate_limits WHERE window<?').bind(now - 3_600_000),
    // Prune stale receipts (7 days if archived, 30 days hard cap for orphaned receipts),
    // orphaned cleanup jobs on live messages, dead external mailbox message tombstones,
    // unreferenced external soft-deleted mailbox rows (>30d), orphaned credentials,
    // HOTP history, ingest receipts, and expired domain tombstones.
    env.DB.prepare('DELETE FROM vv_receipts WHERE (first_seen_at<=? AND EXISTS(SELECT 1 FROM vv_messages m WHERE m.mailbox_id=vv_receipts.mailbox_id AND m.upstream_id=vv_receipts.upstream_id)) OR first_seen_at<=?').bind(now - 7 * 86400_000, now - 30 * 86400_000),
    env.DB.prepare('DELETE FROM vv_cleanup_jobs WHERE EXISTS(SELECT 1 FROM vv_objects o JOIN vv_messages m ON m.id=o.message_id WHERE o.key=vv_cleanup_jobs.key AND m.deleted_at IS NULL)'),
    env.DB.prepare('DELETE FROM vv_refresh_slots WHERE EXISTS(SELECT 1 FROM vv_mailboxes b WHERE b.id=vv_refresh_slots.mailbox_id AND b.deleted_at IS NOT NULL)')
  );
  const idxExtMsgTomb = batchStatements.length;
  batchStatements.push(
    // Require m.deleted_at past the undo grace window AND scrubbed plaintext so
    // deleting the last mail in a >30d history=keep external mailbox stays undoable.
    env.DB.prepare(`DELETE FROM vv_messages WHERE id IN (
      SELECT m.id FROM vv_mailboxes b INDEXED BY vv_mailboxes_deleted_external
      JOIN vv_messages m ON m.mailbox_id=b.id
      WHERE b.deleted_at IS NOT NULL AND b.source<>'domain' AND b.deleted_at<=?
        AND m.deleted_at IS NOT NULL AND m.deleted_at<=?
        AND m.text_body IS NULL AND m.html_body IS NULL AND m.summary='' AND m.subject='' AND m.sender='' AND m.sender_address=''
        AND NOT EXISTS(SELECT 1 FROM vv_messages live WHERE live.mailbox_id=b.id AND live.deleted_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM vv_objects o WHERE o.message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM vv_extractions e WHERE e.message_id=m.id)
      LIMIT 200)`).bind(now - 30 * 86400_000, now - DELETE_GRACE_MS)
  );
  const idxMailboxTomb = batchStatements.length;
  batchStatements.push(
    env.DB.prepare(`DELETE FROM vv_mailboxes WHERE id IN (
      SELECT b.id FROM vv_mailboxes b INDEXED BY vv_mailboxes_deleted_external
      WHERE b.deleted_at IS NOT NULL AND b.source<>'domain' AND b.deleted_at<=?
        AND NOT EXISTS(SELECT 1 FROM vv_messages m WHERE m.mailbox_id=b.id)
        AND NOT EXISTS(SELECT 1 FROM vv_receipts r WHERE r.mailbox_id=b.id)
        AND NOT EXISTS(SELECT 1 FROM vv_otp_entries o WHERE o.mailbox_id=b.id)
        AND NOT EXISTS(SELECT 1 FROM vv_sender_filters f WHERE f.mailbox_id=b.id)
        AND NOT EXISTS(SELECT 1 FROM vv_refresh_slots s WHERE s.mailbox_id=b.id)
      LIMIT 100)`).bind(now - 30 * 86400_000),
    env.DB.prepare('DELETE FROM vv_credentials WHERE NOT EXISTS(SELECT 1 FROM vv_mailboxes WHERE credential_id=vv_credentials.id)'),
    env.DB.prepare('DELETE FROM vv_otp_issuances WHERE created_at<=?').bind(now - 30 * 86400_000),
    env.DB.prepare('DELETE FROM vv_ingest_deliveries WHERE received_at<=?').bind(now - 30 * 86400_000)
  );
  const idxDomainTomb = batchStatements.length;
  batchStatements.push(
    env.DB.prepare(`DELETE FROM vv_messages WHERE id IN (SELECT id FROM vv_messages INDEXED BY vv_messages_domain_tombstone
      WHERE source='domain' AND deleted_at IS NOT NULL AND deleted_at<=?
      AND NOT EXISTS(SELECT 1 FROM vv_objects o WHERE o.message_id=vv_messages.id)
      AND NOT EXISTS(SELECT 1 FROM vv_extractions e WHERE e.message_id=vv_messages.id) LIMIT 200)`).bind(now - 7 * 86400_000)
  );
  const idxAudit = batchStatements.length;
  batchStatements.push(
    // Log retention, bounded per run like every other cleanup step.
    env.DB.prepare(`DELETE FROM vv_audit_events WHERE id IN (SELECT id FROM vv_audit_events INDEXED BY vv_audit_events_time
      WHERE ? IS NOT NULL AND created_at<=?-?*86400000 LIMIT 500)`).bind(auditDays, now, auditDays)
  );
  const batchResults = await env.DB.batch(batchStatements);
  const expiredChanged = expiredIds.length ? batchResults[0].meta.changes : 0;
  const extChanged = batchResults[idxExt].meta.changes;
  const scrubbedChanged = batchResults[idxScrub].meta.changes;
  const sessionsChanged = batchResults[idxSessions].meta.changes;
  const extMsgTombstonesChanged = batchResults[idxExtMsgTomb].meta.changes;
  const mailboxTombstonesChanged = batchResults[idxMailboxTomb].meta.changes;
  const domainTombstonesChanged = batchResults[idxDomainTomb].meta.changes;
  const auditChanged = batchResults[idxAudit].meta.changes;
  const jobs = await env.DB.prepare(`SELECT key,attempts FROM vv_cleanup_jobs WHERE next_attempt<=?
    AND NOT EXISTS(SELECT 1 FROM vv_objects o JOIN vv_messages m ON m.id=o.message_id WHERE o.key=vv_cleanup_jobs.key AND m.deleted_at IS NULL)
    ORDER BY next_attempt LIMIT 100`).bind(now).all<{ key: string; attempts: number }>();
  let removed = 0, failed = 0;
  if (jobs.results.length) {
    const allKeys = jobs.results.map(job => job.key);
    let batchDeleted = false;
    try {
      await env.BUCKET.delete(allKeys);
      const keysJson = JSON.stringify(allKeys);
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM vv_objects WHERE key ${IN_IDS}
          AND NOT EXISTS(SELECT 1 FROM vv_messages m WHERE m.id=vv_objects.message_id AND m.deleted_at IS NULL)`).bind(keysJson),
        env.DB.prepare(`DELETE FROM vv_cleanup_jobs WHERE key ${IN_IDS}`).bind(keysJson)
      ]);
      removed += allKeys.length;
      batchDeleted = true;
    } catch {
      batchDeleted = false;
    }
    if (!batchDeleted) {
      for (const job of jobs.results) {
        try {
          await env.BUCKET.delete(job.key);
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM vv_objects WHERE key=?
              AND NOT EXISTS(SELECT 1 FROM vv_messages m WHERE m.id=vv_objects.message_id AND m.deleted_at IS NULL)`).bind(job.key),
            env.DB.prepare('DELETE FROM vv_cleanup_jobs WHERE key=?').bind(job.key)
          ]);
          removed++;
        } catch {
          failed++;
          await env.DB.prepare('UPDATE vv_cleanup_jobs SET attempts=attempts+1,next_attempt=?,last_error=? WHERE key=?')
            .bind(now + Math.min(86400_000, 60_000 * 2 ** Math.min(job.attempts, 10)), 'object_delete_failed', job.key).run();
        }
      }
    }
  }
  const processed = expiredChanged + extChanged + sessionsChanged + extMsgTombstonesChanged + mailboxTombstonesChanged + domainTombstonesChanged + auditChanged + removed + scrubbedChanged;
  const hitLimit = hasMoreExpired || extMsgTombstonesChanged === 200 || mailboxTombstonesChanged === 100 || domainTombstonesChanged === 200 || auditChanged === 500 || jobs.results.length === 100;
  let remaining = failed;
  if (hitLimit) {
    const dueJobs = await env.DB.prepare('SELECT count(*) AS n FROM vv_cleanup_jobs WHERE next_attempt<=?').bind(now).first<{ n: number }>();
    remaining = Math.max(remaining, dueJobs?.n ?? 0, 1);
  }
  // Shown on the maintenance settings page; one small upsert per run.
  await env.DB.prepare("INSERT INTO vv_settings(key,value) VALUES('cleanup_last_run',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(JSON.stringify({ at: now, removed, failed, processed })).run();
  return { removed, failed, processed, remaining };
}
