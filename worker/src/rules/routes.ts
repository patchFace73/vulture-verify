import { Hono, type Context } from 'hono';
import type { App } from '../types';
import { assert, readJsonObject } from '../errors';
import { audit, requireOwner, requireScope } from '../auth/access';
import { messageBody } from '../mail/archive';
import { authorizedMessage } from '../mail/messages';
import { RULE_LIMIT, configuredRules, extractRules, ruleInput, type Rule, type RuleSample } from './engine';
export const ruleRoutes = new Hono<App>();
const COLUMNS = 'id,name,sender,sender_match,subject,pattern,kind,priority,enabled,capture_group,flags,fold_width';
const values = (rule: Rule) => [rule.id, rule.name, rule.sender, rule.sender_match, rule.subject, rule.pattern, rule.kind, rule.priority, rule.enabled, rule.capture_group, rule.flags, rule.fold_width];
// One list: preset templates (seeded by migration 0017) and owner rules are peers.
ruleRoutes.get('/rules', async c => {
  requireOwner(c.get('principal'));
  const { all } = await configuredRules(c.env);
  return c.json({ items: all.slice(0, RULE_LIMIT), limit: RULE_LIMIT, syntax: 'RE2', matching_limit: 262144 });
});
ruleRoutes.post('/rules', async c => {
  const p = c.get('principal'); requireOwner(p);
  const rule = ruleInput(await readJsonObject(c.req), `rule_${crypto.randomUUID()}`);
  const result = await c.env.DB.prepare(`INSERT INTO vv_rules(${COLUMNS},created_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM vv_rules)<?`).bind(...values(rule), Date.now(), RULE_LIMIT).run();
  assert(result.meta.changes, 'rule_limit', `最多保存 ${RULE_LIMIT} 条规则，请删除不再使用的规则`, 409);
  await audit(c.env, p, 'rule.create', rule.id); return c.json(rule, 201);
});
ruleRoutes.patch('/rules/:id', async c => {
  const p = c.get('principal'); requireOwner(p);
  const id = c.req.param('id');
  const old = await c.env.DB.prepare('SELECT * FROM vv_rules WHERE id=?').bind(id).first<Rule>();
  assert(old, 'not_found', '规则不存在', 404);
  const rule = ruleInput({ ...old, ...(await readJsonObject(c.req)) }, id);
  await c.env.DB.prepare('UPDATE vv_rules SET name=?,sender=?,sender_match=?,subject=?,pattern=?,kind=?,priority=?,enabled=?,capture_group=?,flags=?,fold_width=? WHERE id=?')
    .bind(...values(rule).slice(1), id).run();
  await audit(c.env, p, 'rule.update', id); return c.json(rule);
});
ruleRoutes.delete('/rules/:id', async c => {
  const p = c.get('principal'); requireOwner(p);
  const id = c.req.param('id');
  const deleted = await c.env.DB.prepare('DELETE FROM vv_rules WHERE id=?').bind(id).run();
  if (deleted.meta.changes) await audit(c.env, p, 'rule.delete', id);
  return c.json({ status: 'ok' });
});
async function messageFor(c: Context<App>, id: string) {
  const m = await authorizedMessage(c, id);
  const body = await messageBody(c.env, m);
  return { message: m, sample: { sender: m.sender_address, subject: m.subject, text: body.text, html: body.html } };
}
ruleRoutes.post('/rules/test', async c => {
  requireOwner(c.get('principal'));
  const body = await readJsonObject<{ message_id?: unknown; sender?: unknown; subject?: unknown; text?: unknown; html?: unknown; rule?: Record<string, unknown> }>(c.req);
  let sample: RuleSample;
  if (body.message_id !== undefined) {
    assert(typeof body.message_id === 'string', 'invalid_sample', '邮件 ID 无效'); sample = (await messageFor(c, body.message_id)).sample;
  } else {
    const rawSample = { sender: body.sender ?? '', subject: body.subject ?? '', text: body.text ?? '', html: body.html ?? '' };
    assert(Object.values(rawSample).every(v => typeof v === 'string'), 'invalid_sample', '样本类型或大小无效');
    sample = rawSample as RuleSample;
    assert(sample.sender.length <= 320 && sample.subject.length <= 2048 && sample.text.length + sample.html.length <= 2_000_000, 'invalid_sample', '样本类型或大小无效');
  }
  const rules = [...(await configuredRules(c.env)).enabled];
  if (body.rule !== undefined) {
    // A draft of an existing rule replaces it in place; a new draft is added
    // enabled so testing works even at RULE_LIMIT or while toggled off.
    const id = typeof body.rule?.id === 'string' && body.rule.id ? body.rule.id : 'draft';
    const draft = { ...ruleInput(body.rule, id), enabled: 1 }, old = rules.findIndex(r => r.id === id);
    if (old !== -1) rules.splice(old, 1, draft); else rules.push(draft);
  }
  return c.json({ ...extractRules(sample, rules, body.rule !== undefined ? RULE_LIMIT + 1 : RULE_LIMIT), saved: false, scoring: '规则优先级评分，不是正确概率' });
});
ruleRoutes.post('/messages/:id/reextract', async c => {
  const p = c.get('principal'); requireScope(p, 'mail:manage');
  const { message, sample } = await messageFor(c, c.req.param('id'));
  const result = extractRules(sample, (await configuredRules(c.env)).enabled);
  const changed = await c.env.DB.prepare(`UPDATE vv_extractions SET status=?,code=?,link=?,type=?,confidence=?,rule=?,candidates=?
    WHERE message_id=? AND EXISTS(SELECT 1 FROM vv_messages WHERE id=? AND deleted_at IS NULL) RETURNING created_at`)
    .bind(result.status, result.code, result.link, result.type, result.confidence, result.rule, JSON.stringify(result.candidates), message.id, message.id).first();
  assert(changed, 'extraction_retired', '提取记录已被清理或邮件已删除；可在规则测试页查看，不重新创建记录', 409);
  await audit(c.env, p, 'mail.reextract', message.id);
  return c.json({ ...result, received_at: message.received_at, expires_at: message.expires_at, extraction_created_at: changed.created_at });
});
