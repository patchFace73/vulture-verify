import type { Env } from '../types';
import { assert } from '../errors';
import { verifyPassword } from './crypto';
import { verifySecondFactor } from './second-factor';

// Re-verification asks for exactly one thing: the login authenticator code (or
// a recovery code) when it is enabled, otherwise the password. Login itself
// still needs both. Used by /auth/reauth and by API-key credential exports.
export interface OwnerFactor { password?: unknown; totp?: unknown; recovery_code?: unknown }
export async function verifyOwnerFactor(env: Env, body: OwnerFactor, failure = 'invalid_credentials') {
  const owner = await env.DB.prepare('SELECT password_hash,login_totp FROM vv_owner WHERE id=1').first<{ password_hash: string; login_totp: string | null }>();
  assert(owner, 'setup_required', '请通过部署工具初始化所有者', 503);
  if (owner.login_totp) {
    const isReauth = failure === 'reauth_required';
    await verifySecondFactor(
      env,
      owner.login_totp,
      typeof body.totp === 'string' ? body.totp : undefined,
      typeof body.recovery_code === 'string' && body.recovery_code ? body.recovery_code : undefined,
      isReauth ? 403 : 401,
      isReauth ? 'reauth_required' : undefined
    );
    return 'totp' as const;
  }
  assert(typeof body.password === 'string' && body.password.length > 0 && body.password.length <= 1024 && await verifyPassword(body.password, owner.password_hash),
    failure, failure === 'reauth_required' ? '需要所有者重新验证' : '密码错误', failure === 'reauth_required' ? 403 : 401);
  return 'password' as const;
}
