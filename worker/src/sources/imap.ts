import type { Env, Mailbox, ParsedMail } from '../types';
import { assert, AppError } from '../errors';
import { commonParseMail } from '../common';
import { archive, loadArchiveContext } from '../mail/archive';
import { microsoftTokenMeta, readCredentials, invalidateMicrosoftToken } from './credentials';
import { connectOutlook, ImapClient, type ImapConnector } from './imap-client';

const UID_WINDOW = 100, MAX_UID_WINDOWS_PER_FOLDER = 20;
interface ImapFolderCursor {
  imap_folder?: string;
  imap_validity?: number;
  imap_synced_top_uid?: number;
  imap_gap_top_uid?: number;
  imap_gap_uid?: number;
  imap_max_uid?: number;
  complete?: boolean;
}
function mergeImapGap(
  eTop: number | undefined,
  eLow: number | undefined,
  aTop: number | undefined,
  aLow: number | undefined
): { imap_gap_top_uid?: number; imap_gap_uid?: number } {
  const hasE = eTop !== undefined && eLow !== undefined;
  const hasA = aTop !== undefined && aLow !== undefined;
  if (!hasE && !hasA) return {};
  if (!hasE) return { imap_gap_top_uid: aTop, imap_gap_uid: aLow };
  if (!hasA) return { imap_gap_top_uid: eTop, imap_gap_uid: eLow };
  if (aLow <= eTop + 1 && eLow <= aTop + 1) {
    return {
      imap_gap_top_uid: Math.max(eTop, aTop),
      imap_gap_uid: Math.min(eLow, aLow)
    };
  }
  return aTop >= eTop
    ? { imap_gap_top_uid: aTop, imap_gap_uid: aLow }
    : { imap_gap_top_uid: eTop, imap_gap_uid: eLow };
}
// Interval-aware merge for concurrent IMAP refreshes: never take a convex hull
// over disjoint UID ranges, which would silently mark missing UIDs complete.
export function mergeImapCursor(
  prev: ImapFolderCursor & Record<string, unknown>,
  cur: ImapFolderCursor & Record<string, unknown>
): ImapFolderCursor & Record<string, unknown> {
  if (prev.imap_validity !== cur.imap_validity || (prev.imap_folder && cur.imap_folder && prev.imap_folder !== cur.imap_folder)) {
    return cur;
  }
  const pTop = prev.imap_synced_top_uid, cTop = cur.imap_synced_top_uid;
  let base: ImapFolderCursor & Record<string, unknown>;
  let extraGapTop: number | undefined;
  let extraGapLow: number | undefined;
  if (pTop === undefined && cTop === undefined) {
    const maxUid = prev.imap_max_uid !== undefined && cur.imap_max_uid !== undefined
      ? Math.min(prev.imap_max_uid, cur.imap_max_uid)
      : (cur.imap_max_uid ?? prev.imap_max_uid);
    base = { ...prev, ...cur, ...(maxUid !== undefined ? { imap_max_uid: maxUid } : {}), complete: Boolean(prev.complete || cur.complete) };
  } else if (pTop === undefined || cTop === undefined) {
    const withTop = cTop !== undefined ? cur : prev;
    const legacy = cTop !== undefined ? prev : cur;
    const overlapsLegacy = Boolean(withTop.complete) || withTop.imap_max_uid === undefined || (legacy.imap_max_uid !== undefined && withTop.imap_max_uid <= legacy.imap_max_uid + 1);
    const maxUid = withTop.imap_max_uid !== undefined && legacy.imap_max_uid !== undefined
      ? Math.min(withTop.imap_max_uid, legacy.imap_max_uid)
      : (withTop.imap_max_uid ?? legacy.imap_max_uid);
    base = {
      ...prev,
      ...cur,
      imap_synced_top_uid: withTop.imap_synced_top_uid,
      ...(maxUid !== undefined ? { imap_max_uid: maxUid } : {}),
      complete: Boolean(withTop.complete || (legacy.complete && overlapsLegacy))
    };
  } else {
    const curIsHigh = cTop >= pTop;
    const H = curIsHigh ? cur : prev;
    const L = curIsHigh ? prev : cur;
    const connected = Boolean(H.complete) || (H.imap_max_uid !== undefined && H.imap_max_uid <= L.imap_synced_top_uid! + 1);
    if (connected) {
      const done = Boolean(H.complete || L.complete);
      const maxUid = H.imap_max_uid !== undefined && L.imap_max_uid !== undefined
        ? Math.min(H.imap_max_uid, L.imap_max_uid)
        : (H.imap_max_uid ?? L.imap_max_uid);
      base = {
        ...prev,
        ...cur,
        imap_synced_top_uid: H.imap_synced_top_uid,
        ...(maxUid !== undefined ? { imap_max_uid: maxUid } : { imap_max_uid: undefined }),
        complete: done
      };
    } else {
      base = {
        ...prev,
        ...cur,
        imap_synced_top_uid: L.imap_synced_top_uid,
        imap_max_uid: L.imap_max_uid,
        complete: Boolean(L.complete)
      };
      extraGapTop = H.imap_synced_top_uid;
      extraGapLow = H.imap_max_uid ?? H.imap_synced_top_uid;
    }
  }
  const mergedTop = base.imap_synced_top_uid;
  const keepIfAbove = (top: number | undefined, low: number | undefined) =>
    top === undefined || low === undefined || (mergedTop !== undefined && top <= mergedTop)
      ? { top: undefined, low: undefined }
      : { top, low };
  const pg = keepIfAbove(prev.imap_gap_top_uid, prev.imap_gap_uid);
  const cg = keepIfAbove(cur.imap_gap_top_uid, cur.imap_gap_uid);
  let gap = mergeImapGap(pg.top, pg.low, cg.top, cg.low);
  if (extraGapTop !== undefined && extraGapLow !== undefined) {
    gap = mergeImapGap(gap.imap_gap_top_uid, gap.imap_gap_uid, extraGapTop, extraGapLow);
  }
  base.imap_gap_top_uid = gap.imap_gap_top_uid;
  base.imap_gap_uid = gap.imap_gap_uid;
  return base;
}
interface MailboxConfig { backfill?: Record<string, ImapFolderCursor & Record<string, unknown>>; [k: string]: unknown }
function readMailboxConfig(raw: string | undefined): MailboxConfig {
  try { const parsed = JSON.parse(raw || '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; }
  catch { return {}; }
}
async function existingIdsChunk(env: Env, mailboxId: string, identities: string[]): Promise<Set<string>> {
  if (!identities.length) return new Set();
  const rows = await env.DB.prepare('SELECT upstream_id FROM vv_messages WHERE mailbox_id=? AND upstream_id IN (SELECT value FROM json_each(?))')
    .bind(mailboxId, JSON.stringify(identities)).all<{ upstream_id: string }>();
  return new Set(rows.results.map(row => row.upstream_id));
}

export async function refreshImap(env: Env, mailbox: Mailbox, since?: number, deadline = Date.now() + 30_000, connector: ImapConnector = connectOutlook, testOnly = false) {
  assert(mailbox.source === 'imap' && mailbox.credential_id, 'invalid_source', '邮箱不是有效 IMAP 来源');
  let client: ImapClient | undefined, token: string | undefined, authenticated = false;
  let archived = 0, fetched = 0, folders = 0, incomplete = false;
  const config = readMailboxConfig(mailbox.config);
  const backfill: Record<string, ImapFolderCursor & Record<string, unknown>> = { ...(config.backfill || {}) };
  let configDirty = false;
  try {
    const credentials = await readCredentials(env, mailbox.credential_id);
    for (let attempt = 0; ; attempt++) {
      const auth = await microsoftTokenMeta(env, mailbox.credential_id, 'imap', deadline);
      token = auth.token;
      client = new ImapClient(connector(), deadline);
      try {
        await client.greet();
        await client.authenticate(credentials.email, token);
        break;
      } catch (e) {
        if (e instanceof AppError && e.code === 'imap_authorization' && auth.cached && attempt === 0 && Date.now() < deadline) {
          await client.close(); client = undefined;
          await invalidateMicrosoftToken(env, mailbox.credential_id, 'imap', token);
          continue;
        }
        throw e;
      }
    }
    authenticated = true;
    const archiveCtx = testOnly ? undefined : await loadArchiveContext(env);
    await env.DB.prepare("UPDATE vv_mailboxes SET auth_status='ready' WHERE id=? AND deleted_at IS NULL AND auth_status<>'ready'").bind(mailbox.id).run();
    const folderList = await client.folders();
    const perFolderCap = Math.max(1, Math.floor(200 / Math.max(1, folderList.length)));
    for (const folder of folderList) {
      if (Date.now() >= deadline) { incomplete = true; break; }
      const validity = await client.examine(folder.name); folders++;
      if (testOnly) continue;
      // Walk newest UIDs first and check existence window by window. On manual
      // refreshes (since === undefined), keep a per-folder UID cursor so large
      // mailboxes (>2000 messages) converge instead of looping incomplete.
      const ids = [...(await client.search(since))].sort((a, b) => Number(b) - Number(a));
      const cursor: ImapFolderCursor & Record<string, unknown> = { ...(backfill[folder.label] || {}) };
      if (since === undefined && (cursor.imap_validity !== validity || (cursor.imap_folder && cursor.imap_folder !== folder.name))) {
        cursor.imap_folder = folder.name;
        cursor.imap_validity = validity;
        cursor.imap_synced_top_uid = undefined;
        cursor.imap_gap_top_uid = undefined;
        cursor.imap_gap_uid = undefined;
        cursor.imap_max_uid = undefined;
        cursor.complete = false;
        configDirty = true;
      } else if (since === undefined && !cursor.imap_folder) {
        cursor.imap_folder = folder.name;
        configDirty = true;
      }
      if (since === undefined && ids.length === 0) {
        if (!cursor.complete || cursor.imap_gap_uid !== undefined || cursor.imap_gap_top_uid !== undefined) {
          cursor.complete = true;
          cursor.imap_gap_uid = undefined;
          cursor.imap_gap_top_uid = undefined;
          configDirty = true;
        }
        backfill[folder.label] = cursor;
        continue;
      }
      const topUid = ids[0];
      let folderFetched = 0, windows = 0, folderIncomplete = false;
      let offset = 0;
      let jumpedBackfill = false, jumpedGap = false;
      let lastCheckedUid: number | undefined;
      let seenTopUid: number | undefined;
      let bridgedTop = since === undefined && cursor.imap_synced_top_uid === undefined && cursor.imap_gap_uid === undefined;
      let bridgedGapTop = since === undefined && cursor.imap_gap_top_uid === undefined;
      while (offset < ids.length) {
        if (windows >= MAX_UID_WINDOWS_PER_FOLDER) { folderIncomplete = true; incomplete = true; break; }
        windows++;
        const slice = ids.slice(offset, offset + UID_WINDOW);
        offset += slice.length;
        const identities = slice.map(id => JSON.stringify([folder.name, validity, id]));
        const seen = await existingIdsChunk(env, mailbox.id, identities);
        let windowMissing = 0;
        for (let i = 0; i < slice.length; i++) {
          const currentUid = slice[i];
          if (seen.has(identities[i])) {
            lastCheckedUid = currentUid;
            if (seenTopUid === undefined) seenTopUid = currentUid;
            if (since === undefined) {
              if (!bridgedGapTop && cursor.imap_gap_top_uid !== undefined && currentUid <= cursor.imap_gap_top_uid) {
                bridgedGapTop = true;
              }
              if (!bridgedTop && cursor.imap_synced_top_uid !== undefined && currentUid <= cursor.imap_synced_top_uid) {
                bridgedTop = true;
                if (cursor.imap_gap_top_uid !== undefined || cursor.imap_gap_uid !== undefined) {
                  cursor.imap_gap_top_uid = undefined;
                  cursor.imap_gap_uid = undefined;
                  configDirty = true;
                }
              }
            }
            continue;
          }
          windowMissing++;
          if (Date.now() >= deadline || fetched >= 200 || folderFetched >= perFolderCap) { folderIncomplete = true; incomplete = true; break; }
          const message = await client.fetch(currentUid); fetched++; folderFetched++;
          if (message) {
            // Always archive fetched mail — even if receivedAt < since — because
            // IMAP SEARCH SINCE is day-granular. Archiving records upstream_id so
            // later /code polls skip these messages instead of re-downloading them
            // for 48 hours; freshness checks still exclude expired mail.
            let parsed: ParsedMail, parseStatus = 'ok';
            try { parsed = await commonParseMail(message.raw); }
            catch { parseStatus = 'failed'; parsed = { sender: '', senderAddress: '', subject: '解析失败', text: '', html: '', headers: [], attachments: [] }; }
            await archive(env, mailbox, { upstreamId: identities[i], receivedAt: message.receivedAt, raw: message.raw, parsed, parseStatus, folder: folder.label }, archiveCtx);
            archived++;
          }
          lastCheckedUid = currentUid;
          if (seenTopUid === undefined) seenTopUid = currentUid;
        }
        if (folderIncomplete) break;
        if (since === undefined && bridgedTop && cursor.complete && !cursor.imap_gap_uid) break;
        if (since === undefined && windowMissing === 0) {
          if (!bridgedTop && bridgedGapTop && !jumpedGap && cursor.imap_gap_uid !== undefined) {
            const resumeGap = ids.findIndex(uidVal => uidVal < cursor.imap_gap_uid!);
            if (resumeGap === -1) {
              bridgedTop = true;
              if (cursor.imap_gap_top_uid !== undefined || cursor.imap_gap_uid !== undefined) {
                cursor.imap_gap_top_uid = undefined;
                cursor.imap_gap_uid = undefined;
                configDirty = true;
              }
              break;
            }
            if (resumeGap > offset) {
              offset = resumeGap;
              jumpedGap = true;
              if (cursor.imap_synced_top_uid !== undefined && ids[offset] <= cursor.imap_synced_top_uid) {
                bridgedTop = true;
                if (cursor.imap_gap_top_uid !== undefined || cursor.imap_gap_uid !== undefined) {
                  cursor.imap_gap_top_uid = undefined;
                  cursor.imap_gap_uid = undefined;
                  configDirty = true;
                }
              }
              continue;
            }
          }
          if (!jumpedBackfill && bridgedTop) {
            if (cursor.complete) break;
            if (cursor.imap_max_uid !== undefined) {
              const resumeAt = ids.findIndex(uidVal => uidVal < cursor.imap_max_uid!);
              if (resumeAt === -1) { cursor.complete = true; configDirty = true; break; }
              if (resumeAt > offset) { offset = resumeAt; jumpedBackfill = true; }
            }
          }
        }
      }
      if (since === undefined) {
        if (folderIncomplete) {
          if (bridgedTop) {
            if (lastCheckedUid !== undefined && seenTopUid !== undefined) {
              if (cursor.imap_synced_top_uid === undefined || seenTopUid > cursor.imap_synced_top_uid) {
                cursor.imap_synced_top_uid = seenTopUid;
                configDirty = true;
              }
              if (cursor.imap_gap_top_uid !== undefined) { cursor.imap_gap_top_uid = undefined; configDirty = true; }
              if (cursor.imap_gap_uid !== undefined) { cursor.imap_gap_uid = undefined; configDirty = true; }
              if (cursor.imap_max_uid === undefined || lastCheckedUid < cursor.imap_max_uid) {
                cursor.imap_max_uid = lastCheckedUid;
                configDirty = true;
              }
            }
          } else if (lastCheckedUid !== undefined && seenTopUid !== undefined) {
            if (bridgedGapTop) {
              if (cursor.imap_gap_top_uid === undefined || seenTopUid > cursor.imap_gap_top_uid) {
                cursor.imap_gap_top_uid = seenTopUid;
                configDirty = true;
              }
              if (cursor.imap_gap_uid === undefined || lastCheckedUid < cursor.imap_gap_uid) {
                cursor.imap_gap_uid = lastCheckedUid;
                configDirty = true;
              }
            } else {
              cursor.imap_gap_top_uid = seenTopUid;
              cursor.imap_gap_uid = lastCheckedUid;
              configDirty = true;
            }
          }
        } else {
          const finalTop = seenTopUid ?? topUid;
          if (cursor.imap_synced_top_uid === undefined || finalTop > cursor.imap_synced_top_uid) {
            cursor.imap_synced_top_uid = finalTop;
            configDirty = true;
          }
          if (cursor.imap_gap_top_uid !== undefined) { cursor.imap_gap_top_uid = undefined; configDirty = true; }
          if (cursor.imap_gap_uid !== undefined) { cursor.imap_gap_uid = undefined; configDirty = true; }
          if (!cursor.complete) { cursor.complete = true; configDirty = true; }
        }
        backfill[folder.label] = cursor;
      }
    }
    if (deadline - Date.now() > 500) await client.command('LOGOUT').catch(() => {});
    const finalStatus = incomplete ? 'incomplete' : 'ready', finalReadStatus = testOnly ? 'connection_verified' : finalStatus;
    let effectiveIncomplete = incomplete;
    if (testOnly) {
      const nextStatus = mailbox.status === 'ready' || mailbox.status === 'incomplete' ? mailbox.status : 'connection_verified';
      const nextReadStatus = mailbox.read_status === 'ready' || mailbox.read_status === 'incomplete' ? mailbox.read_status : 'connection_verified';
      await env.DB.prepare('UPDATE vv_mailboxes SET status=?,read_status=?,retry_after=NULL WHERE id=? AND deleted_at IS NULL AND (status<>? OR read_status<>? OR retry_after IS NOT NULL)')
        .bind(nextStatus, nextReadStatus, mailbox.id, nextStatus, nextReadStatus).run();
    } else if (configDirty) {
      let baseRaw = mailbox.config || '{}';
      for (let casAttempt = 0; casAttempt < 3; casAttempt++) {
        const baseCfg = readMailboxConfig(baseRaw);
        const mergedBackfill = { ...(baseCfg.backfill || {}) };
        for (const [label, cur] of Object.entries(backfill)) {
          const prev = mergedBackfill[label];
          mergedBackfill[label] = prev ? mergeImapCursor(prev, cur) : cur;
        }
        const allFoldersDone = folderList.every(f => Boolean(mergedBackfill[f.label]?.complete && mergedBackfill[f.label]?.imap_gap_uid === undefined));
        const mergedStatus = (!incomplete && allFoldersDone) ? 'ready' : 'incomplete';
        effectiveIncomplete = mergedStatus === 'incomplete';
        const nextConfigJson = JSON.stringify({ ...baseCfg, backfill: mergedBackfill });
        const updated = await env.DB.prepare('UPDATE vv_mailboxes SET status=?,read_status=?,retry_after=NULL,config=? WHERE id=? AND deleted_at IS NULL AND config=?')
          .bind(mergedStatus, mergedStatus, nextConfigJson, mailbox.id, baseRaw).run();
        if (updated.meta.changes === 1) break;
        const latest = await env.DB.prepare('SELECT config FROM vv_mailboxes WHERE id=? AND deleted_at IS NULL').bind(mailbox.id).first<{ config: string }>();
        if (!latest) break;
        baseRaw = latest.config || '{}';
      }
    } else if (since !== undefined && !incomplete) {
      const savedBackfill = readMailboxConfig(mailbox.config || '{}').backfill || {};
      const keepIncomplete = mailbox.status === 'incomplete' || mailbox.read_status === 'incomplete'
        || Object.values(savedBackfill).some(c => Boolean(c && (!c.complete || c.imap_gap_uid !== undefined)));
      if (keepIncomplete) {
        await env.DB.prepare("UPDATE vv_mailboxes SET status='incomplete',read_status='incomplete',retry_after=NULL WHERE id=? AND deleted_at IS NULL AND (status<>'incomplete' OR read_status<>'incomplete' OR retry_after IS NOT NULL)")
          .bind(mailbox.id).run();
      } else {
        await env.DB.prepare("UPDATE vv_mailboxes SET status=CASE WHEN status='incomplete' THEN 'incomplete' ELSE 'ready' END,read_status=CASE WHEN read_status='incomplete' THEN 'incomplete' ELSE 'ready' END,retry_after=NULL WHERE id=? AND deleted_at IS NULL AND (status NOT IN ('ready','incomplete') OR read_status NOT IN ('ready','incomplete') OR retry_after IS NOT NULL)")
          .bind(mailbox.id).run();
      }
    } else {
      await env.DB.prepare('UPDATE vv_mailboxes SET status=?,read_status=?,retry_after=NULL WHERE id=? AND deleted_at IS NULL AND (status<>? OR read_status<>? OR retry_after IS NOT NULL)')
        .bind(finalStatus, finalReadStatus, mailbox.id, finalStatus, finalReadStatus).run();
    }
    return { status: effectiveIncomplete ? 'incomplete' as const : 'ok' as const, archived, fetched, folders, ...(testOnly ? { verification: 'tls_xoauth2_folders' } : {}) };
  } catch (cause) {
    const error = cause instanceof AppError ? cause : new AppError('imap_network', 'IMAP TLS 连接或读取失败', 502);
    if (error.code === 'imap_authorization' && token) await invalidateMicrosoftToken(env, mailbox.credential_id, 'imap', token);
    if (error.code !== 'mailbox_disabled') {
      const field = authenticated ? 'read_status' : 'auth_status';
      await env.DB.prepare(`UPDATE vv_mailboxes SET status=?,${field}=? WHERE id=? AND deleted_at IS NULL AND (status<>? OR ${field}<>?)`).bind(error.code, error.code, mailbox.id, error.code, error.code).run();
    }
    throw error;
  } finally { await client?.close(); }
}
