import type { Context } from 'hono';
import type { App, Env, MessageRow } from '../types';
import { assert } from '../errors';
import { requireMailbox, requireScope } from '../auth/access';

// The one place that loads a live message for an HTTP caller: requires
// mail:read, hides deleted mail, and applies the caller's mailbox scope with a
// 404 so out-of-scope ids are indistinguishable from missing ones.
export async function liveMessage(env: Env, id: string) {
  return env.DB.prepare('SELECT * FROM vv_messages WHERE id=? AND deleted_at IS NULL').bind(id).first<MessageRow>();
}
export async function authorizedMessage(c: Context<App>, id: string) {
  requireScope(c.get('principal'), 'mail:read');
  const message = await liveMessage(c.env, id);
  assert(message, 'not_found', '邮件不存在', 404);
  requireMailbox(c.get('principal'), message.mailbox_id);
  return message;
}
