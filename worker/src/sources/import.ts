export interface AccountInput { line: number; email: string; password: string; clientId: string; refreshToken: string }
export interface ImportFailure { line: number; error: string }
export function parseAccounts(text: string): { accounts: AccountInput[]; failures: ImportFailure[] } {
  const accounts: AccountInput[] = [], failures: ImportFailure[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim(), number = index + 1;
    if (!line || line.startsWith('#')) continue;
    const fields = line.split('----');
    if (fields.length !== 4) { failures.push({ line: number, error: '需要四字段：邮箱----密码----client_id----refresh_token' }); continue; }
    const [email, password, clientId, refreshToken] = fields;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) { failures.push({ line: number, error: '邮箱格式无效' }); continue; }
    if (!password || !clientId || !refreshToken) { failures.push({ line: number, error: '四字段均不能为空' }); continue; }
    if (!/^[a-zA-Z\d-]{8,128}$/.test(clientId)) { failures.push({ line: number, error: 'client_id 格式无效' }); continue; }
    if (refreshToken.length > 16384 || password.length > 1024) { failures.push({ line: number, error: '凭据字段超出允许长度' }); continue; }
    accounts.push({ line: number, email: email.toLowerCase(), password, clientId, refreshToken });
  }
  return { accounts, failures };
}
export function previewAccounts(text: string) {
  const parsed = parseAccounts(text);
  return { items: parsed.accounts.map(a => ({ line: a.line, email: a.email, client_id: a.clientId, password: '••••••••', refresh_token: '••••••••', status: 'format_valid' })), errors: parsed.failures };
}
