import type { Env, Mailbox } from '../types';
import { assert, AppError } from '../errors';
import { microsoftTokenMeta, invalidateMicrosoftToken } from './credentials';
import { archive, loadArchiveContext } from '../mail/archive';
import { boundedJson, retryAfter } from './http';

export interface RefreshResult { status: 'ok' | 'incomplete'; archived: number; pages: number }
interface GraphMessage {
  id: string; subject?: string; receivedDateTime: string; hasAttachments?: boolean;
  from?: { emailAddress?: { name?: string; address?: string } };
  body?: { contentType?: string; content?: string };
}
interface FolderCursor {
  complete?: boolean;
  graph_before?: string;
  graph_synced_top?: string;
  graph_gap_top?: string;
  graph_gap_before?: string;
  graph_next_link?: string;
}
function isoMs(raw?: string): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}
function mergeGap(
  existingTop: string | undefined,
  existingBefore: string | undefined,
  addTop: string | undefined,
  addBefore: string | undefined
): { graph_gap_top?: string; graph_gap_before?: string } {
  const eTop = isoMs(existingTop), eBef = isoMs(existingBefore);
  const aTop = isoMs(addTop), aBef = isoMs(addBefore);
  const hasE = eTop !== null && eBef !== null;
  const hasA = aTop !== null && aBef !== null;
  if (!hasE && !hasA) return {};
  if (!hasE) return { graph_gap_top: addTop, graph_gap_before: addBefore };
  if (!hasA) return { graph_gap_top: existingTop, graph_gap_before: existingBefore };
  // Overlap or touch: union. Disjoint: keep the newer upper gap so the next refresh bridges from top down.
  if (aBef <= eTop && eBef <= aTop) {
    return {
      graph_gap_top: aTop >= eTop ? addTop : existingTop,
      graph_gap_before: aBef <= eBef ? addBefore : existingBefore
    };
  }
  return aTop >= eTop
    ? { graph_gap_top: addTop, graph_gap_before: addBefore }
    : { graph_gap_top: existingTop, graph_gap_before: existingBefore };
}
// Interval-aware merge for concurrent Graph refreshes: never take a convex hull
// over disjoint synced segments, which would silently mark the unsynced middle
// hole as complete: true and skip those messages forever.
export function mergeGraphCursor(
  prev: FolderCursor & Record<string, unknown>,
  cur: FolderCursor & Record<string, unknown>
): FolderCursor & Record<string, unknown> {
  const prevTop = isoMs(prev.graph_synced_top), curTop = isoMs(cur.graph_synced_top);
  let base: FolderCursor & Record<string, unknown>;
  let extraGapTop: string | undefined;
  let extraGapBefore: string | undefined;
  if (prevTop === null && curTop === null) {
    const pBef = isoMs(prev.graph_before), cBef = isoMs(cur.graph_before);
    const pickCurBefore = cBef !== null && (pBef === null || cBef <= pBef);
    const beforeIso = pickCurBefore ? cur.graph_before : prev.graph_before;
    const done = Boolean(prev.complete || cur.complete);
    const nextLink = done ? undefined : (pickCurBefore ? (cur.graph_next_link ?? prev.graph_next_link) : (prev.graph_next_link ?? cur.graph_next_link));
    base = {
      ...prev,
      ...cur,
      ...(beforeIso ? { graph_before: beforeIso } : {}),
      graph_next_link: nextLink,
      complete: done
    };
  } else if (prevTop === null || curTop === null) {
    const withTop = curTop !== null ? cur : prev;
    const legacy = curTop !== null ? prev : cur;
    const wBef = isoMs(withTop.graph_before), lBef = isoMs(legacy.graph_before);
    const overlapsLegacy = Boolean(withTop.complete) || wBef === null || (lBef !== null && wBef <= lBef);
    const done = Boolean(withTop.complete || (legacy.complete && overlapsLegacy));
    const pickWithBefore = wBef !== null && (lBef === null || wBef <= lBef);
    const beforeIso = pickWithBefore ? withTop.graph_before : legacy.graph_before;
    const nextLink = done ? undefined : (pickWithBefore ? (withTop.graph_next_link ?? legacy.graph_next_link) : (legacy.graph_next_link ?? withTop.graph_next_link));
    base = {
      ...prev,
      ...cur,
      graph_synced_top: withTop.graph_synced_top,
      ...(beforeIso ? { graph_before: beforeIso } : {}),
      graph_next_link: nextLink,
      complete: done
    };
  } else {
    const curIsHigh = curTop >= prevTop;
    const H = curIsHigh ? cur : prev;
    const L = curIsHigh ? prev : cur;
    const hBef = isoMs(H.graph_before), lTop = isoMs(L.graph_synced_top)!, lBef = isoMs(L.graph_before);
    const connected = Boolean(H.complete) || (hBef !== null && hBef <= lTop);
    if (connected) {
      const done = Boolean(H.complete || L.complete);
      const pickHBefore = hBef !== null && (lBef === null || hBef <= lBef);
      const pickLBefore = lBef !== null && (hBef === null || lBef < hBef);
      const beforeIso = pickLBefore ? L.graph_before : pickHBefore ? H.graph_before : undefined;
      const equalBefore = hBef !== null && lBef !== null && hBef === lBef;
      const nextLink = done ? undefined : (equalBefore ? (cur.graph_next_link ?? prev.graph_next_link) : pickLBefore ? L.graph_next_link : H.graph_next_link);
      base = {
        ...prev,
        ...cur,
        graph_synced_top: H.graph_synced_top,
        ...(beforeIso ? { graph_before: beforeIso } : { graph_before: undefined }),
        graph_next_link: nextLink,
        complete: done
      };
    } else {
      // Disjoint intervals: keep lower interval L as primary and fold H into top gap.
      base = {
        ...prev,
        ...cur,
        graph_synced_top: L.graph_synced_top,
        graph_before: L.graph_before,
        graph_next_link: L.complete ? undefined : L.graph_next_link,
        complete: Boolean(L.complete)
      };
      extraGapTop = H.graph_synced_top;
      extraGapBefore = H.graph_before ?? H.graph_synced_top;
    }
  }
  const mergedTopMs = isoMs(base.graph_synced_top);
  const keepIfAbove = (top: string | undefined, before: string | undefined) => {
    const t = isoMs(top), b = isoMs(before);
    if (t === null || b === null) return { top: undefined, before: undefined };
    if (mergedTopMs !== null && t <= mergedTopMs) return { top: undefined, before: undefined };
    return { top, before };
  };
  const pg = keepIfAbove(prev.graph_gap_top, prev.graph_gap_before);
  const cg = keepIfAbove(cur.graph_gap_top, cur.graph_gap_before);
  let gap = mergeGap(pg.top, pg.before, cg.top, cg.before);
  if (extraGapTop && extraGapBefore) {
    gap = mergeGap(gap.graph_gap_top, gap.graph_gap_before, extraGapTop, extraGapBefore);
  }
  base.graph_gap_top = gap.graph_gap_top;
  base.graph_gap_before = gap.graph_gap_before;
  return base;
}
function isValidGraphLink(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.origin === 'https://graph.microsoft.com' && u.pathname.startsWith('/v1.0/me/') && !u.username && !u.password;
  } catch { return false; }
}
interface MailboxConfig { backfill?: Record<string, FolderCursor & Record<string, unknown>>; [k: string]: unknown }
const MAX_NEW_PER_REFRESH = 100;
function readMailboxConfig(raw: string | undefined): MailboxConfig {
  try { const parsed = JSON.parse(raw || '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; }
  catch { return {}; }
}
function buildGraphUrl(folder: string, filter?: string) {
  const url = new URL(`https://graph.microsoft.com/v1.0/me/mailFolders/${folder}/messages`);
  url.searchParams.set('$top', '50');
  url.searchParams.set('$orderby', 'receivedDateTime desc');
  url.searchParams.set('$select', 'id,subject,from,receivedDateTime,body,hasAttachments');
  if (filter) url.searchParams.set('$filter', filter);
  return url.href;
}
export async function refreshGraph(env: Env, mailbox: Mailbox, since?: number, deadline = Date.now() + 30_000): Promise<RefreshResult> {
  assert(mailbox.source === 'outlook_graph', 'invalid_source', '邮箱不是 Graph 来源');
  assert(mailbox.credential_id, 'credential_missing', 'Graph 凭据缺失', 409);
  assert(!mailbox.retry_after || mailbox.retry_after <= Date.now(), 'upstream_rate_limited', 'Graph 正在等待上游退避', 503);
  let archived = 0, pages = 0, incomplete = false;
  let authenticated = false, graphAuthorizationExpired = false;
  let upstreamRetryAt: number | undefined;
  const config = readMailboxConfig(mailbox.config);
  const backfill: Record<string, FolderCursor & Record<string, unknown>> = { ...(config.backfill || {}) };
  let configDirty = false;
  try {
    let auth = await microsoftTokenMeta(env, mailbox.credential_id, 'graph', deadline);
    let retriedAuth = false;
    authenticated = true;
    const archiveCtx = await loadArchiveContext(env);
    await env.DB.prepare("UPDATE vv_mailboxes SET auth_status='ready' WHERE id=? AND deleted_at IS NULL AND auth_status<>'ready'").bind(mailbox.id).run();
    for (const folder of ['inbox', 'junkemail']) {
      if (archived >= MAX_NEW_PER_REFRESH) { incomplete = true; break; }
      const cursor: FolderCursor & Record<string, unknown> = { ...(backfill[folder] || {}) };
      const initialFilter = since !== undefined
        ? `receivedDateTime ge ${new Date(since).toISOString()}`
        : undefined;
      let next: string | undefined = buildGraphUrl(folder, initialFilter);
      let inBackfillJump = false, jumpedGap = false;
      // Legacy cursors without graph_synced_top/graph_gap_before start bridged so
      // existing backfill cursors jump immediately on known pages.
      let bridgedTop = since === undefined && !cursor.graph_synced_top && !cursor.graph_gap_before;
      let bridgedGapTop = since === undefined && !cursor.graph_gap_top;
      let seenTopIso: string | undefined;
      let lastCheckedIso: string | undefined;
      let stopResumeIso: string | undefined;
      let usedSavedNextLink = false;
      let resumeNextLink: string | undefined;
      let lastPageFlatTie = false;
      // Independent 10-page budget per folder (20 total) so large inbox history
      // can never permanently starve junkemail.
      let folderPages = 0;
      let folderIncomplete = false;
      let stoppedMidPage = false;
      while (next) {
        if (folderPages >= 10 || pages >= 20 || Date.now() >= deadline || archived >= MAX_NEW_PER_REFRESH) { folderIncomplete = true; incomplete = true; break; }
        const pageUrl = new URL(next);
        assert(pageUrl.origin === 'https://graph.microsoft.com' && pageUrl.pathname.startsWith('/v1.0/me/') && !pageUrl.username && !pageUrl.password, 'upstream_invalid_page', 'Graph 分页地址无效', 502);
        let response: Response;
        try {
          response = await fetch(pageUrl.href, { redirect: 'manual', headers: { Authorization: `Bearer ${auth.token}`, Prefer: 'IdType="ImmutableId", outlook.body-content-type="html"' }, signal: AbortSignal.timeout(Math.max(1, Math.min(15_000, deadline - Date.now()))) });
        } catch { throw new AppError('upstream_network', 'Graph 网络请求失败', 502); }
        if (usedSavedNextLink && (response.status === 400 || response.status === 404)) {
          void response.body?.cancel().catch(() => {});
          usedSavedNextLink = false;
          cursor.graph_next_link = undefined;
          configDirty = true;
          next = cursor.graph_before ? buildGraphUrl(folder, `receivedDateTime le ${cursor.graph_before}`) : undefined;
          continue;
        }
        usedSavedNextLink = false;
        if (response.status === 429) {
          upstreamRetryAt = retryAfter(response.headers.get('Retry-After'));
          throw new AppError('upstream_rate_limited', 'Graph 上游限流，请遵守退避时间', 503);
        }
        if (response.status === 403) throw new AppError('permission_denied', 'Graph 未获邮件读取权限', 502);
        if (response.status === 401) {
          void response.body?.cancel().catch(() => {});
          await invalidateMicrosoftToken(env, mailbox.credential_id, 'graph', auth.token);
          // Only retry once when the rejected token came from cache; a brand-new
          // token immediately rejected with 401 indicates revoked/expired access.
          if (auth.cached && !retriedAuth && Date.now() < deadline) {
            retriedAuth = true;
            auth = await microsoftTokenMeta(env, mailbox.credential_id, 'graph', deadline);
            continue;
          }
          graphAuthorizationExpired = true;
          throw new AppError('authorization_expired', 'Graph 授权已失效', 502);
        }
        assert(response.ok, 'upstream_failure', 'Graph 取件失败', 502);
        const data: { value: GraphMessage[]; '@odata.nextLink'?: string } = await boundedJson(response, 25 * 1024 * 1024, deadline);
        assert(Array.isArray(data.value), 'upstream_invalid_response', 'Graph 响应缺少邮件列表', 502);
        pages++; folderPages++;
        // Batch-check existing upstream_ids per page so 1,000 already-archived
        // messages stay far below D1's per-invocation query cap.
        const pageIds = data.value.map(message => {
          assert(typeof message.id === 'string' && message.id, 'upstream_invalid_response', 'Graph 邮件缺少身份', 502);
          return message.id;
        });
        const existingMap = new Map<string, { id: string; mailbox_folder: string; deleted_at: number | null }>();
        if (pageIds.length) {
          const existingRows = (await env.DB.prepare('SELECT upstream_id,id,mailbox_folder,deleted_at FROM vv_messages WHERE mailbox_id=? AND upstream_id IN (SELECT value FROM json_each(?))')
            .bind(mailbox.id, JSON.stringify(pageIds)).all<{ upstream_id: string; id: string; mailbox_folder: string; deleted_at: number | null }>()).results;
          for (const row of existingRows) existingMap.set(row.upstream_id, row);
        }
        const folderMoves: D1PreparedStatement[] = [];
        let pageNew = 0;
        let newAfterBridge = false;
        let pageFirstIso: string | undefined;
        const pageLen = data.value.length;
        stoppedMidPage = false;
        for (const message of data.value) {
          const received = Date.parse(message.receivedDateTime);
          assert(Number.isFinite(received), 'upstream_invalid_time', 'Graph 邮件缺少有效收件时间', 502);
          assert(message.body && typeof message.body.content === 'string', 'upstream_incomplete_body', 'Graph 邮件没有完整正文', 502);
          assert(['text', 'html'].includes(message.body.contentType?.toLowerCase() || ''), 'upstream_invalid_response', 'Graph 正文类型无效', 502);
          const msgIso = new Date(received).toISOString();
          if (!pageFirstIso) pageFirstIso = msgIso;
          const existing = existingMap.get(message.id);
          if (existing) {
            if (!seenTopIso) seenTopIso = msgIso;
            if (!existing.deleted_at && existing.mailbox_folder !== folder) {
              folderMoves.push(env.DB.prepare('UPDATE vv_messages SET mailbox_folder=? WHERE id=? AND deleted_at IS NULL').bind(folder, existing.id));
            }
            lastCheckedIso = msgIso;
            if (since === undefined) {
              if (!bridgedGapTop && cursor.graph_gap_top && received <= Date.parse(cursor.graph_gap_top)) {
                bridgedGapTop = true;
              }
              if (!bridgedTop && cursor.graph_synced_top && received <= Date.parse(cursor.graph_synced_top)) {
                bridgedTop = true;
                if (cursor.graph_gap_top !== undefined || cursor.graph_gap_before !== undefined) {
                  cursor.graph_gap_top = undefined;
                  cursor.graph_gap_before = undefined;
                  configDirty = true;
                }
              }
            }
            continue;
          }
          if (Date.now() >= deadline || archived >= MAX_NEW_PER_REFRESH) {
            folderIncomplete = true; incomplete = true; stoppedMidPage = true; stopResumeIso = msgIso; break;
          }
          if (!seenTopIso) seenTopIso = msgIso;
          if (bridgedTop) newAfterBridge = true;
          const from = message.from?.emailAddress;
          const content = message.body.content;
          await archive(env, mailbox, { upstreamId: message.id, receivedAt: received, folder, hasRemoteAttachments: message.hasAttachments, parsed: {
            sender: from ? `${from.name || ''} <${from.address || ''}>`.trim() : '', senderAddress: from?.address?.toLowerCase() || '',
            subject: message.subject || '无主题', text: message.body.contentType?.toLowerCase() === 'text' ? content : '',
            html: message.body.contentType?.toLowerCase() === 'html' ? content : '', headers: [], attachments: []
          } }, archiveCtx);
          archived++; pageNew++;
          lastCheckedIso = msgIso;
        }
        if (folderMoves.length) await env.DB.batch(folderMoves);
        assert(data['@odata.nextLink'] === undefined || typeof data['@odata.nextLink'] === 'string', 'upstream_invalid_page', 'Graph 分页地址无效', 502);
        if (since !== undefined) {
          // Always follow nextLink within the bounded `ge since` window so a
          // prior mid-window interruption on page 2+ is never masked by pageNew === 0.
          next = data['@odata.nextLink'];
          continue;
        }
        if (stoppedMidPage) break;
        const prevBeforeIso = cursor.graph_before;
        const flatPageTie = pageLen === 50 && Boolean(pageFirstIso && lastCheckedIso && pageFirstIso === lastCheckedIso);
        lastPageFlatTie = flatPageTie;
        if (bridgedTop && lastCheckedIso && (!cursor.graph_before || Date.parse(lastCheckedIso) <= Date.parse(cursor.graph_before))) {
          cursor.graph_before = lastCheckedIso;
          configDirty = true;
        }
        const nextLink = data['@odata.nextLink'];
        resumeNextLink = isValidGraphLink(nextLink) ? nextLink : undefined;
        if (!nextLink) {
          bridgedTop = true;
          next = undefined;
          break;
        }
        if (bridgedTop && !newAfterBridge && cursor.complete && !cursor.graph_gap_before) {
          next = undefined;
          break;
        }
        // First jump past a previously scanned contiguous top-gap segment once
        // bridged from the newest mail; only converge/jump to historical backfill
        // once bridged past the previous synced_top watermark.
        if (pageNew === 0) {
          if (!bridgedTop && bridgedGapTop && !jumpedGap && cursor.graph_gap_before) {
            jumpedGap = true;
            resumeNextLink = undefined;
            next = buildGraphUrl(folder, `receivedDateTime le ${cursor.graph_gap_before}`);
            continue;
          }
          if (!inBackfillJump && bridgedTop && !cursor.graph_gap_before) {
            if (cursor.complete) { next = undefined; break; }
            if (isValidGraphLink(cursor.graph_next_link)) {
              inBackfillJump = true;
              usedSavedNextLink = true;
              resumeNextLink = undefined;
              next = cursor.graph_next_link;
              continue;
            }
            if (cursor.graph_before && lastCheckedIso && Date.parse(cursor.graph_before) < Date.parse(lastCheckedIso)) {
              inBackfillJump = true;
              resumeNextLink = undefined;
              next = buildGraphUrl(folder, `receivedDateTime le ${cursor.graph_before}`);
              continue;
            }
          }
        }
        if (bridgedTop && !flatPageTie && prevBeforeIso && lastCheckedIso && Date.parse(lastCheckedIso) < Date.parse(prevBeforeIso) && cursor.graph_next_link !== undefined) {
          cursor.graph_next_link = undefined;
          configDirty = true;
        }
        next = nextLink;
      }
      if (since === undefined) {
        if (folderIncomplete) {
          if (bridgedTop) {
            if (lastCheckedIso && seenTopIso) {
              if (!cursor.graph_synced_top || Date.parse(seenTopIso) > Date.parse(cursor.graph_synced_top)) {
                cursor.graph_synced_top = seenTopIso;
                configDirty = true;
              }
              if (cursor.graph_gap_top !== undefined) { cursor.graph_gap_top = undefined; configDirty = true; }
              if (cursor.graph_gap_before !== undefined) { cursor.graph_gap_before = undefined; configDirty = true; }
              const prevBeforeMs = isoMs(cursor.graph_before);
              const boundIso = stopResumeIso || lastCheckedIso;
              const boundMs = isoMs(boundIso);
              const strictlyAdvanced = boundMs !== null && (prevBeforeMs === null || boundMs < prevBeforeMs);
              if (boundIso && (prevBeforeMs === null || boundMs! < prevBeforeMs)) {
                cursor.graph_before = boundIso;
                configDirty = true;
              }
              if (stoppedMidPage) {
                if (cursor.graph_next_link !== undefined) {
                  cursor.graph_next_link = undefined;
                  configDirty = true;
                }
              } else if (resumeNextLink && (!strictlyAdvanced || lastPageFlatTie)) {
                if (cursor.graph_next_link !== resumeNextLink) {
                  cursor.graph_next_link = resumeNextLink;
                  configDirty = true;
                }
              } else if (strictlyAdvanced && !lastPageFlatTie && cursor.graph_next_link !== undefined) {
                cursor.graph_next_link = undefined;
                configDirty = true;
              }
            }
          } else {
            const gapIso = stopResumeIso || lastCheckedIso;
            if (seenTopIso && gapIso) {
              if (bridgedGapTop) {
                if (!cursor.graph_gap_top || Date.parse(seenTopIso) > Date.parse(cursor.graph_gap_top)) {
                  cursor.graph_gap_top = seenTopIso;
                  configDirty = true;
                }
                if (!cursor.graph_gap_before || Date.parse(gapIso) < Date.parse(cursor.graph_gap_before)) {
                  cursor.graph_gap_before = gapIso;
                  configDirty = true;
                }
              } else {
                cursor.graph_gap_top = seenTopIso;
                cursor.graph_gap_before = gapIso;
                configDirty = true;
              }
            }
          }
        } else if (!next) {
          if (seenTopIso && (!cursor.graph_synced_top || Date.parse(seenTopIso) > Date.parse(cursor.graph_synced_top))) {
            cursor.graph_synced_top = seenTopIso;
            configDirty = true;
          }
          if (cursor.graph_gap_top !== undefined) { cursor.graph_gap_top = undefined; configDirty = true; }
          if (cursor.graph_gap_before !== undefined) { cursor.graph_gap_before = undefined; configDirty = true; }
          if (cursor.graph_next_link !== undefined) { cursor.graph_next_link = undefined; configDirty = true; }
          if (!cursor.complete) { cursor.complete = true; configDirty = true; }
        }
        backfill[folder] = cursor;
      }
    }
    const finalStatus = incomplete ? 'incomplete' : 'ready';
    let effectiveIncomplete = incomplete;
    if (configDirty) {
      let baseRaw = mailbox.config || '{}';
      for (let casAttempt = 0; casAttempt < 3; casAttempt++) {
        const baseCfg = readMailboxConfig(baseRaw);
        const mergedBackfill = { ...(baseCfg.backfill || {}) };
        for (const [label, cur] of Object.entries(backfill)) {
          const prev = mergedBackfill[label];
          mergedBackfill[label] = prev ? mergeGraphCursor(prev, cur) : cur;
        }
        const allFoldersDone = ['inbox', 'junkemail'].every(f => Boolean(mergedBackfill[f]?.complete && !mergedBackfill[f]?.graph_gap_before));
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
        || Object.values(savedBackfill).some(c => Boolean(c && (!c.complete || c.graph_gap_before)));
      if (keepIncomplete) {
        await env.DB.prepare("UPDATE vv_mailboxes SET status='incomplete',read_status='incomplete',retry_after=NULL WHERE id=? AND deleted_at IS NULL AND (status<>'incomplete' OR read_status<>'incomplete' OR retry_after IS NOT NULL)")
          .bind(mailbox.id).run();
      } else {
        await env.DB.prepare("UPDATE vv_mailboxes SET status=CASE WHEN status='incomplete' THEN 'incomplete' ELSE 'ready' END,read_status=CASE WHEN read_status='incomplete' THEN 'incomplete' ELSE 'ready' END,retry_after=NULL WHERE id=? AND deleted_at IS NULL AND (status NOT IN ('ready','incomplete') OR read_status NOT IN ('ready','incomplete') OR retry_after IS NOT NULL)")
          .bind(mailbox.id).run();
      }
    } else {
      await env.DB.prepare('UPDATE vv_mailboxes SET status=?,read_status=?,retry_after=NULL WHERE id=? AND deleted_at IS NULL AND (status<>? OR read_status<>? OR retry_after IS NOT NULL)')
        .bind(finalStatus, finalStatus, mailbox.id, finalStatus, finalStatus).run();
    }
    return { status: effectiveIncomplete ? 'incomplete' : 'ok', archived, pages };
  } catch (error) {
    if (error instanceof AppError && error.code !== 'mailbox_disabled') {
      const field = authenticated ? 'read_status' : 'auth_status';
      if (upstreamRetryAt !== undefined) {
        await env.DB.prepare(`UPDATE vv_mailboxes SET status='upstream_rate_limited',${field}='upstream_rate_limited',retry_after=? WHERE id=? AND deleted_at IS NULL AND (status<>'upstream_rate_limited' OR ${field}<>'upstream_rate_limited' OR retry_after IS NULL OR retry_after<?)`)
          .bind(upstreamRetryAt, mailbox.id, upstreamRetryAt).run();
      } else if (graphAuthorizationExpired || error.code === 'authorization_expired') {
        await env.DB.prepare("UPDATE vv_mailboxes SET status='authorization_expired',auth_status='authorization_expired',read_status='authorization_expired' WHERE id=? AND deleted_at IS NULL AND (status<>'authorization_expired' OR auth_status<>'authorization_expired' OR read_status<>'authorization_expired')")
          .bind(mailbox.id).run();
      } else {
        await env.DB.prepare(`UPDATE vv_mailboxes SET status=?,${field}=? WHERE id=? AND deleted_at IS NULL AND (status<>? OR ${field}<>?)`).bind(error.code, error.code, mailbox.id, error.code, error.code).run();
      }
    }
    throw error;
  }
}
